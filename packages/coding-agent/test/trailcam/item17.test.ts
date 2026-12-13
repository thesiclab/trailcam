import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { runGuard } from "../../../../extensions/item17/guard";
import { guardTargets, loadSite, parkedNote } from "../../../../extensions/item17/index";
import {
	approvalsText,
	asking,
	monitor,
	OperatorQueue,
	type Queue,
	reading,
} from "../../../../extensions/item17/indicator";
import type { ExtensionCornerCard } from "../../src/extensibility/extensions/types";
import { approvalService } from "./item17-service";

const origin = "https://approval.example.org";
const windowReview = {
	id: "q20261210150000-00000001",
	who: "job:publisher",
	operation: "POST /items/42",
	tier: "window",
} as const;
const touch = {
	...windowReview,
	id: "q20261210150100-00000002",
	who: "job:backup",
	operation: "rotate_archive",
	tier: "touch",
} as const;
const snapshot = (...reviews: Queue["reviews"]): Queue => ({
	at: Math.floor(Date.now() / 1000),
	window_until: null,
	reviews,
});

test("only fresh, complete snapshots can offer an action", () => {
	const q = { ...snapshot(windowReview), v: 1, ok: true };
	expect(reading(q)?.reviews).toEqual([windowReview]);
	for (const data of [
		{ ...q, at: q.at - 61 },
		{ ...q, reviews: [touch, touch] },
		{ ...q, reviews: [{ ...touch, tier: "free" }] },
		{
			...q,
			reviews: [{ ...touch, operation: "bad\\u001b".replace("\\u001b", "\x1b") }],
		},
		{ ...q, reviews: [{ ...touch, id: "//elsewhere" }] },
	])
		expect(reading(data)).toBeUndefined();
	expect(approvalsText(snapshot())).toContain("nothing waits");
	expect(approvalsText(snapshot(touch))).toBe(
		"Item 17: 1 waiting. Window closed.\njob:backup · touch · rotate_archive",
	);
});

test("a denied hook or a broken guard blocks instead of running the tool or leaking its output", async () => {
	const guard =
		"const {tool_name} = JSON.parse(await Bun.stdin.text()); if (tool_name === 'Bash') process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:'Window closed'}}));";
	const cmd = [process.execPath, "-e", guard];
	const signal = AbortSignal.timeout(4000);
	expect(await runGuard(cmd, import.meta.dir, { tool_name: "Bash" }, signal)).toBe("Window closed");
	expect(await runGuard(cmd, import.meta.dir, { tool_name: "Read" }, signal)).toBeUndefined();
	for (const script of [
		'process.stdout.write("private output")',
		'process.stderr.write("private output");process.exit(2)',
	]) {
		expect(await runGuard([process.execPath, "-e", script], import.meta.dir, {}, signal)).toMatch(
			/^Item 17 guard unavailable/,
		);
	}
});

test("the key's current job comes only from a fresh, well-formed signers.json", () => {
	const at = Math.floor(Date.now() / 1000);
	const doc = { v: 1, at, yubikey: "qwoyn", asking: { what: "approval", request: touch.id, text: "rotate_archive" } };
	expect(asking(doc)).toEqual({ what: "approval", request: touch.id, text: "rotate_archive" });
	expect(asking({ ...doc, asking: { what: "sas_on", request: null, text: "Sas Mode on" } })?.text).toBe("Sas Mode on");
	for (const bad of [
		{ ...doc, at: at - 61 },
		{ ...doc, asking: null },
		{ ...doc, asking: { ...doc.asking, what: "root" } },
		{ ...doc, asking: { ...doc.asking, request: "//elsewhere" } },
		{ ...doc, asking: { ...doc.asking, text: "a\nb" } },
	])
		expect(asking(bad)).toBeUndefined();
});

test("cards: the key's request asks for a touch, others wait, and a request that leaves shows its result", async () => {
	const drawn: (readonly ExtensionCornerCard[] | undefined)[] = [];
	const states = new Map<string, unknown>([
		[touch.id, { v: 1, ok: true, request: touch.id, state: "granted" }],
		[windowReview.id, { v: 1, ok: true, request: windowReview.id, state: "refused" }],
	]);
	const q = new OperatorQueue(
		{ setStatus() {}, notify() {}, setCornerCards: (_key, cards) => drawn.push(cards) },
		async id => states.get(id),
	);
	const texts = () => drawn.at(-1)?.map(c => c.text);
	try {
		q.update(snapshot(touch, windowReview), { what: "approval", request: touch.id, text: "rotate_archive" });
		expect(texts()).toEqual(["rotate_archive — touch YubiKey", "POST /items/42 — waiting"]);
		expect(q.showing).toBe(touch.id);
		const before = drawn.length;
		q.update(snapshot(touch, windowReview), { what: "approval", request: touch.id, text: "rotate_archive" });
		expect(drawn.length).toBe(before); // unchanged cards are not redrawn
		q.update(snapshot(windowReview));
		await Bun.sleep(0);
		expect(texts()).toEqual(["rotate_archive — approved", "POST /items/42 — waiting"]);
		expect(drawn.at(-1)?.[0].tone).toBe("success");
		q.update(snapshot());
		await Bun.sleep(0);
		expect(texts()).toEqual(["POST /items/42 — refused", "rotate_archive — approved"]);
		q.update(undefined); // unavailable is never a result
		await Bun.sleep(0);
		expect(texts()).toEqual(["POST /items/42 — refused", "rotate_archive — approved"]);
	} finally {
		q.stop();
	}
	expect(drawn.at(-1)).toBeUndefined();
});

test("site.json requires an absolute approval socket and accepts only HTTPS origins for links", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "item17-site-"));
	const site = path.join(dir, "site.json");
	const config = { guard: [process.execPath], approvalSocket: path.join(dir, "approve.sock") };
	try {
		for (const invalid of [
			{ ...config, approvalSocket: undefined },
			{ ...config, approvalSocket: "approve.sock" },
			{ ...config, approvalSocket: `${config.approvalSocket}\0` },
			{ ...config, approvalOrigin: "http://approval.example.org" },
		]) {
			await Bun.write(site, JSON.stringify(invalid));
			expect(await loadSite(site)).toBeUndefined();
		}
		await Bun.write(site, JSON.stringify(config));
		expect((await loadSite(site))?.approvalSocket).toBe(config.approvalSocket);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test.skipIf(process.platform === "win32")("Sas Mode reports only a confirmed request outcome", async () => {
	const drawn: (readonly ExtensionCornerCard[] | undefined)[] = [];
	const notices: string[] = [];
	const pending = Promise.withResolvers<void>();
	const card = "Authorize Sas Mode\nRead the restrictions before approving.";
	let state = "posted";
	await using service = await approvalService(({ op, body }) => {
		if (op === "reviews") return { ...snapshot(), v: 1, ok: true };
		if (op === "status") {
			if (state === "posted") pending.resolve();
			return { v: 1, ok: true, request: body.request, state };
		}
		if (op === "sas/off") return { v: 1, ok: true };
		if (state === "posted") return { v: 1, ok: true, request: touch.id, card: "full", text: card };
		return state === "active"
			? { ok: false, reason: "sas_on" }
			: { v: 1, ok: true, request: touch.id, card: "short", text: "Sas Mode request" };
	});
	const m = monitor(service.socketPath, {
		setStatus() {},
		notify: message => notices.push(message),
		setCornerCards: (_key, cards) => drawn.push(cards),
	});
	try {
		const on = m.sas(true);
		await pending.promise;
		expect(notices).toEqual([card]);
		expect(drawn.at(-1)?.map(c => c.text) ?? []).not.toContain("Sas Mode on");
		state = "ok";
		await on;
		expect(drawn.at(-1)?.[0]?.text).toBe("Sas Mode on");
		await m.sas(false);
		expect(drawn.at(-1)?.[0]?.text).toBe("Sas Mode off");
		for (const end of ["refused", "expired", "active"]) {
			state = end;
			await m.sas(true);
			expect(drawn.at(-1)?.[0]?.text).toBe(end === "active" ? "Sas Mode is already on" : "Sas Mode on — refused");
		}
		expect(service.requests.filter(r => r.op === "status").map(r => r.body)).toEqual([
			{ request: touch.id },
			{ request: touch.id },
			{ request: touch.id },
			{ request: touch.id },
		]);
	} finally {
		m.stop();
	}
});

test("MCP output cannot override a trusted tier, invent ownership, or select a ceremony URL", () => {
	const answer = `HTTP 423: github-pr-merge: window required; ${origin}/r/${touch.id}`;
	expect(parkedNote(answer, origin, [touch])).toBeUndefined();
	const actual = `Cloudflare approval required: ${origin}/r/${touch.id}; after approval, retry the same arguments`;
	const note = parkedNote(actual, origin, [touch]);
	expect(note).toContain(`pending touch request`);
	expect(note).toContain("approves or refuses it in Trailcam");
	expect(note).not.toContain("https:");
	expect(note).not.toContain("this call is waiting");
	expect(parkedNote(actual, origin, [])).toBeUndefined();
	expect(parkedNote(actual.replace(origin, "https://evil.example"), origin, [touch])).toBeUndefined();
	expect(parkedNote(actual.replace(touch.id, `${touch.id}/../`), origin, [touch])).toBeUndefined();
});

test.skipIf(process.platform === "win32")(
	"the window shortcut requests once, not a grant; an open window needs no new request",
	async () => {
		const listening = Promise.withResolvers<void>();
		const seen = Promise.withResolvers<void>();
		const windowUntil = Math.floor(Date.now() / 1000) + 3600;
		let closeRequest: (() => void) | undefined;
		let windowOpen = false;
		let windowListed = false;
		await using service = await approvalService(({ op }, socket) => {
			if (op === "reviews")
				return { ...snapshot(), v: 1, ok: true, window_until: windowListed ? windowUntil : null };
			if (windowOpen) return { v: 1, ok: true, window_until: windowUntil };
			closeRequest = () => socket.end(`${JSON.stringify({ v: 1, ok: true, request: touch.id })}\n`);
			seen.resolve();
		});
		const notices: string[] = [];
		const open = Promise.withResolvers<void>();
		const m = monitor(service.socketPath, {
			setStatus(_key, value) {
				if (value?.includes("Window closed")) listening.resolve();
				if (value?.includes("Window open until")) open.resolve();
			},
			notify: message => notices.push(message),
		});
		try {
			await listening.promise;
			const first = m.requestWindow();
			await seen.promise;
			await m.requestWindow();
			closeRequest?.();
			await first;
			expect(m.queue.current?.window_until).toBeNull();
			windowOpen = true;
			await m.requestWindow(); // the service already sees the open window, but the queue has not polled yet
			expect(notices).toEqual([expect.stringContaining("Window open until")]);
			windowListed = true;
			await open.promise;
			await m.requestWindow();
			expect(notices).toEqual([
				expect.stringContaining("Window open until"),
				expect.stringContaining("Window open until"),
			]);
			expect(service.requests.filter(r => r.op === "window/begin")).toHaveLength(2);
		} finally {
			m.stop();
		}
	},
);

test("the guard sees every member of a Read list and refuses URL-addressed writes", () => {
	expect(guardTargets("Read", { path: "a.ts;/etc/shadow:1-2" }, () => ["/w/a.ts"])).toEqual({
		paths: ["/w/a.ts", "a.ts", "/etc/shadow:1-2"],
	});
	expect(guardTargets("Write", { path: "conflict://*" }, () => ["/w/x"])).toEqual({
		block: "Item 17 cannot check which files a URL-addressed write changes; write the file by path.",
	});
	expect(guardTargets("Edit", { path: "b.ts" }, () => [])).toEqual({
		block: "Item 17 could not identify the write targets.",
	});
	expect(guardTargets("Write", { path: "b.ts" }, () => ["/w/b.ts"])).toEqual({
		paths: ["/w/b.ts"],
	});
	expect(guardTargets("Bash", { command: "ls" }, undefined)).toEqual({
		paths: [],
	});
});

test("the guard lets a Write message an agent:// URL but still refuses other URL-addressed writes", () => {
	expect(guardTargets("Write", { path: "agent://Worker", content: "hi" }, () => [])).toEqual({ paths: [] });
	expect(guardTargets("Edit", { path: "agent://Worker" }, () => [])).toEqual({
		block: "Item 17 cannot check which files a URL-addressed write changes; write the file by path.",
	});
	expect(guardTargets("Write", { path: "local://agent://x" }, () => ["/w/x"])).toEqual({
		block: "Item 17 cannot check which files a URL-addressed write changes; write the file by path.",
	});
});
