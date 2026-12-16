import { expect, test } from "bun:test";
import * as path from "node:path";
import { type Operation, operatorApi } from "../../../../extensions/item17/api";
import { monitor } from "../../../../extensions/item17/indicator";
import { showTiers } from "../../../../extensions/item17/tiers";
import { approvalService } from "./item17-service";

const rid = "q20261210150200-01234569";
const origin = "https://approval.fixture.invalid";
const ok = { v: 1, ok: true };

const unixTest = test.skipIf(process.platform === "win32");

unixTest("every operator operation sends one exact JSON line to a Unix socket without an origin", async () => {
	const refused = { v: 1, ok: false, reason: "sas_on" };
	await using service = await approvalService(({ op }) => (op === "sas/begin" ? refused : ok));
	const cases: [Operation, string, Record<string, unknown>][] = [
		["reviews", "reviews", {}],
		["window/begin", "window/begin", {}],
		["tiers", "tiers", {}],
		[
			{ v: 2, row: "publish", from: "free", to: "touch" },
			"tier/begin",
			{ v: 2, row: "publish", from: "free", to: "touch" },
		],
		[{ status: rid }, "status", { request: rid }],
		[{ sas: "on" }, "sas/begin", {}],
		[{ sas: "on", credential: "desk-credential-00001", minutes: 30 }, "sas/begin", { credential_id: "desk-credential-00001", minutes: 30 }],
		[{ sas: "renew", credential: "desk-credential-00001" }, "sas/renew", { credential_id: "desk-credential-00001" }],
		[{ sas: "renew", minutes: 90 }, "sas/renew", { minutes: 90 }],
		["sas/devices", "sas/devices", {}],
		["sas/off", "sas/off", {}],
		["sas/status", "sas/status", {}],
	];
	const signal = new AbortController().signal;
	for (const [operation, op] of cases)
		expect(await operatorApi(service.socketPath, operation, signal)).toEqual(op === "sas/begin" ? refused : ok);
	for (const invalid of [origin, "approve.sock", `${service.socketPath}\0`])
		await expect(operatorApi(invalid, "reviews", signal)).rejects.toThrow("Invalid socket path");
	await expect(operatorApi(service.socketPath, { status: "../review" }, signal)).rejects.toThrow(
		"Unsupported approval operation",
	);
	await expect(
		operatorApi(service.socketPath, { v: 2, row: "É".repeat(32768), from: "free", to: "touch" }, signal),
	).rejects.toThrow("Oversize approval request");
	expect(service.lines).toEqual(cases.map(([, op, body]) => `${JSON.stringify({ v: 1, op, body })}\n`));
});

unixTest("reads the first complete line across chunks, enforces the byte cap, and honors abort", async () => {
	const answer = { ...ok, text: "É" };
	const bytes = Buffer.from(`${JSON.stringify(answer)}\nnot a reply`);
	const split = bytes.indexOf(0xc3) + 1;
	const abort = new AbortController();
	let reply = 0;
	await using service = await approvalService((_, socket) => {
		switch (reply++) {
			case 0:
				socket.write(bytes.subarray(0, split), () => socket.end(bytes.subarray(split)));
				return;
			case 1: {
				const json = JSON.stringify(ok);
				return `${json}${" ".repeat(512 * 1024 - json.length)}\ntrailing bytes`;
			}
			case 2:
				return Buffer.from([0x22, 0xff, 0x22, 0x0a]);
			case 3:
				return JSON.stringify(ok);
			default:
				abort.abort();
		}
	});
	const read = () => operatorApi(service.socketPath, "reviews", new AbortController().signal);
	expect(await read()).toEqual(answer);
	expect(await read()).toEqual(ok);
	await expect(read()).rejects.toThrow();
	await expect(read()).rejects.toThrow("without a complete reply");
	await expect(operatorApi(service.socketPath, "reviews", abort.signal)).rejects.toMatchObject({ name: "AbortError" });
	await expect(operatorApi(service.socketPath, "reviews", abort.signal)).rejects.toMatchObject({ name: "AbortError" });
	expect(service.requests).toHaveLength(5);
});

for (const [name, reply] of [
	["refused", { v: 1, ok: false, reason: "not_eligible" }],
	["garbage", "not JSON\n"],
	["oversized", `${JSON.stringify(ok)}${" ".repeat(512 * 1024)}\n`],
	["silent", undefined],
	["missing", undefined],
] as const) {
	unixTest(
		`a ${name} approval peer gives no window decision`,
		async () => {
			await using service = await approvalService(() => reply);
			const socket = name === "missing" ? path.join(service.dir, "missing.sock") : service.socketPath;
			const footer = Promise.withResolvers<string | undefined>();
			const notices: string[] = [];
			const monitorStarted = performance.now();
			const operator = monitor(socket, {
				setStatus: (_key, value) => footer.resolve(value),
				notify: text => notices.push(text),
			});
			try {
				await operator.requestWindow();
				expect(await footer.promise).toBe("Item 17: approval state unavailable");
				expect(notices).toEqual(["Item 17: window request not confirmed."]);
				expect(operator.queue.current).toBeUndefined();
				if (name === "silent") expect(performance.now() - monitorStarted).toBeGreaterThanOrEqual(4900);
				expect(service.requests.map(r => r.op).sort()).toEqual(
					name === "missing" ? [] : ["reviews", "window/begin"],
				);
			} finally {
				operator.stop();
			}
		},
		8000,
	);
}

unixTest("a tier submission receipt survives a session switch; only the configured origin supplies links", async () => {
	const dialog = new AbortController();
	await using service = await approvalService(({ op }) => {
		if (op === "tiers")
			return {
				...ok,
				tier_edit: 1,
				rows: [{ id: "publish", action: "Publish release", tier: "window", fixed: false }],
			};
		dialog.abort();
		return { ...ok, request: rid, link: "http://wrong.fixture.invalid/" };
	});
	const choices = ["window — publish", "Request loosening", "free", "Submit loosening request"];
	const notices: string[] = [];
	const history = { last: "" };
	const notify = (message: string) => void notices.push(message);
	await showTiers(async () => choices.shift(), notify, service.socketPath, dialog.signal, history, origin);
	expect(notices).toHaveLength(1);
	expect(notices[0]).toContain(`${origin}/r/${rid}`);
	expect(notices[0]).not.toContain("wrong.fixture.invalid");
	const headings: string[] = [];
	const visit = async (heading: string) => {
		headings.push(heading);
		return undefined;
	};
	await showTiers(visit, notify, service.socketPath, new AbortController().signal, history, origin);
	expect(headings[0]).toContain(
		`Last tier submission: publish: requested window → free; pending approval. ${origin}/r/${rid}`,
	);
	const noOrigin = ["window — publish", "Request loosening", "free", "Submit loosening request"];
	await showTiers(
		async heading => noOrigin.shift() ?? visit(heading),
		notify,
		service.socketPath,
		new AbortController().signal,
		{},
	);
	expect(headings[1]).toContain(`Request ${rid}`);
	expect(headings[1]).not.toMatch(/https?:\/\//);
});
