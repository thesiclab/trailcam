import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { agentDoor, cancelRequests, trustedDoor } from "../../../../extensions/item17/cancel";
import type { Queue } from "../../../../extensions/item17/indicator";

const origin = "https://approval.example.org";
const first = {
	id: "q20261211093000-00000001",
	who: "job:publisher",
	operation: "POST /items/42",
	tier: "touch",
} as const;
const second = { ...first, id: "q20261211093100-00000002", who: "job:backup", operation: "rotate_archive" } as const;
const snapshot = (...reviews: Queue["reviews"]): Queue => ({
	at: Math.floor(Date.now() / 1000),
	window_until: null,
	reviews,
});
type Choice = string | { label: string; description?: string };
const label = (c: Choice) => (typeof c === "string" ? c : c.label);
const receipt = (id: string, already = false) => ({ v: 1, ok: true, request: id, state: "refused", already });

interface Pick {
	id?: string;
	named?: boolean;
	all?: boolean;
}

function harness(pick: (choices: Choice[]) => string | undefined, reply: (line: string) => unknown) {
	const notes: [string, string | undefined][] = [];
	const lines: string[] = [];
	const shown: Choice[][] = [];
	const options: unknown[] = [];
	const select = async (_title: string, choices: Choice[], opts?: unknown) => {
		shown.push(choices);
		options.push(opts);
		return pick(choices);
	};
	const notify = (message: string, type?: "info" | "warning" | "error") => void notes.push([message, type]);
	const door = async (line: string) => {
		lines.push(line);
		return reply(line);
	};
	return {
		notes,
		lines,
		shown,
		options,
		run: (queue: Queue | undefined, choice: Pick, withDoor = true, withOrigin = true) =>
			cancelRequests(
				select as never,
				notify,
				withDoor ? door : undefined,
				withOrigin ? origin : undefined,
				queue,
				choice,
				AbortSignal.timeout(2000),
			),
	};
}

test("the review's request is offered first; untrusted text stays out of labels; one confirmed id is sent once", async () => {
	const h = harness(
		c => label(c[0]!),
		line => receipt(line.split(" ")[1]!),
	);
	await h.run(snapshot(first, second), { id: second.id });
	expect(h.shown[0]).toEqual([
		{ label: `Cancel ${second.id}`, description: "job:backup · rotate_archive" },
		{ label: "Cancel the 2 shown", description: "Requests that arrive after this list are not included." },
		"Keep waiting",
	]);
	expect(h.options[0]).toMatchObject({ hostOnly: true });
	expect(h.lines).toEqual([`gate-cancel ${second.id}`]);
	expect(h.notes.at(-1)).toEqual([`Item 17: cancelled ${second.id}.`, "info"]);

	const keep = harness(
		c => label(c.at(-1)!),
		() => ({}),
	);
	await keep.run(snapshot(first, second), { id: second.id });
	expect(keep.lines).toEqual([]);
});

test("cancel all sends one cancel per request shown, never a live-queue verb", async () => {
	const h = harness(
		c => label(c[0]!),
		line => (line.endsWith(first.id) ? receipt(first.id) : receipt(second.id, true)),
	);
	await h.run(snapshot(first, second), { all: true });
	expect(h.shown[0]!.map(label)).toEqual(["Cancel the 2 shown", "Keep waiting"]);
	expect(h.lines).toEqual([`gate-cancel ${first.id}`, `gate-cancel ${second.id}`]);
	expect(h.notes.at(-1)?.[0]).toBe("Item 17: cancelled 1 of 2; 1 no longer waited or could not be cancelled.");
});

test("a named request that no longer waits is reported, never swapped for another", async () => {
	const h = harness(
		c => label(c[0]!),
		line => receipt(line.split(" ")[1]!),
	);
	await h.run(snapshot(second), { id: first.id, named: true });
	expect([h.shown, h.lines]).toEqual([[], []]);
	expect(h.notes.at(-1)?.[0]).toBe(`Item 17: ${first.id} no longer waits. Nothing cancelled.`);
});

test("refusals, malformed receipts and an unreachable door are reported without a retry", async () => {
	const cases: [unknown, string][] = [
		[
			{ error: "busy: an approval of this request is being delivered" },
			`Item 17: ${first.id} could not be cancelled`,
		],
		[receipt(second.id), "Item 17: cancel not confirmed."],
		[{ ...receipt(first.id), already: "true" }, "Item 17: cancel not confirmed."],
		[receipt(first.id, true), `Item 17: ${first.id} no longer waits.`],
		[new Error("ECONNREFUSED"), "Item 17: cancel not confirmed."],
	];
	for (const [answer, note] of cases) {
		const h = harness(
			c => label(c[0]!),
			() => {
				if (answer instanceof Error) throw answer;
				return answer;
			},
		);
		await h.run(snapshot(first), { id: first.id });
		expect(h.lines).toEqual([`gate-cancel ${first.id}`]);
		expect(h.notes.at(-1)?.[0]).toStartWith(note);
	}
	// stale state, nothing waiting, or no agent door: no selector and nothing sent
	for (const [queue, door, note] of [
		[{ ...snapshot(first), at: Math.floor(Date.now() / 1000) - 61 }, true, "approval state unavailable"],
		[snapshot(), true, "nothing waits"],
		[snapshot(first), false, `${origin}/`],
	] as const) {
		const h = harness(
			c => label(c[0]!),
			() => ({}),
		);
		await h.run(queue, {}, door);
		expect([h.shown, h.lines]).toEqual([[], []]);
		expect(h.notes.at(-1)?.[0]).toContain(note);
	}
	const withoutLink = harness(
		() => undefined,
		() => ({}),
	);
	await withoutLink.run(snapshot(first), {}, false, false);
	expect(withoutLink.notes.at(-1)?.[0]).toBe("Item 17: cancel from an enrolled device on the approval page.");
	expect([withoutLink.shown, withoutLink.lines]).toEqual([[], []]);
});

test("the door client sends one cancel line, reads one bounded line, and refuses a door the terminal's user controls", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "item17-door-"));
	const sock = path.join(dir, "agent.sock");
	const seen: string[] = [];
	let answer = (c: net.Socket) => c.end(`${JSON.stringify(receipt(first.id))}\n`);
	const server = net.createServer(c => {
		c.once("data", d => {
			seen.push(d.toString());
			answer(c);
		});
	});
	const listening = Promise.withResolvers<void>();
	server.listen(sock, listening.resolve);
	await listening.promise;
	const call = (line = `gate-cancel ${first.id}`, signal = AbortSignal.timeout(2000)) =>
		agentDoor(sock, line, signal, () => {});
	try {
		expect(await call()).toEqual(receipt(first.id));
		expect(seen).toEqual([`gate-cancel ${first.id}\n`]);
		// a reply split across writes is joined; one over 64 KiB is refused even when its newline arrives with it
		answer = c => {
			const text = JSON.stringify(receipt(first.id));
			c.write(text.slice(0, 10), () => c.end(`${text.slice(10)}\n`));
		};
		expect(await call()).toEqual(receipt(first.id));
		answer = c => c.end(`${JSON.stringify(receipt(first.id))}${" ".repeat(70 * 1024)}\n`);
		await expect(call()).rejects.toThrow();
		// a peer that never answers: the caller's abort ends the call
		const hung = new AbortController();
		answer = () => hung.abort();
		await expect(call(undefined, hung.signal)).rejects.toThrow();
		for (const line of ["gate-lock-up", "gate-cancel-all", `gate-cancel ${first.id}\ngate-lock-up`])
			await expect(call(line)).rejects.toThrow("Unsupported door verb");
		expect(seen.length).toBe(4);
		// the real trust check: this socket and its folder belong to the terminal's own user
		expect(() => trustedDoor(sock)).toThrow("Untrusted agent door path");
		await expect(agentDoor(sock, `gate-cancel ${first.id}`, AbortSignal.timeout(2000))).rejects.toThrow(
			"Untrusted agent door path",
		);
		expect(seen.length).toBe(4);
	} finally {
		server.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
