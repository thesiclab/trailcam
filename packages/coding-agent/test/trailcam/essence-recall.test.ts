import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "../../src/extensibility/extensions/types";
import {
	beginCollabTurn,
	bindCollabSafeReference,
	endCollabTurn,
	observeCollabGuests,
} from "../../src/session/collab-private-turn";
import { EssenceClient, type WireRequest } from "../../src/trailcam/essence/client";
import { EssenceProfile } from "../../src/trailcam/essence/consent";
import { LearningOwners } from "../../src/trailcam/essence/learning-owners";
import { MemoryRuntime } from "../../src/trailcam/essence/memory";

const homes: string[] = [];
afterEach(() => {
	for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});
const area = "# Worker routing\nThe private routing map.\n";
const initialCard = "## Routing\nThe routing table belongs to this worker.";
const rotate = "## Worker rotation\nCheck the shadow worker before rotating its binding.";
const priorFix = "## Namespace mismatch\nUse the explicit namespace instead of the default.";
const doc = (id: string, text: string) => ({ id, text, omitted: false });
const model = { provider: "openai-codex", api: "openai-codex-responses", id: "chat", baseUrl: "http://127.0.0.1:1/v1" };
async function fixture() {
	const home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "tc-recall-")));
	homes.push(home);
	const profile = new EssenceProfile(home, "notes", join(home, "project"));
	fs.mkdirSync(profile.freshPath, { mode: 0o700, recursive: true });
	await profile.save(undefined, { mode: "fresh", scope: "personal", learning: false, path: profile.freshPath });
	const requests: WireRequest[] = [];
	const flags = { guest: false, share: true, pickerCalls: 0 };
	let hold: Promise<void> | undefined;
	let delayedSignal: AbortSignal | undefined;
	const client = new EssenceClient(async (req, signal) => {
		requests.push(req);
		let result: unknown;
		if (req.op === "describe")
			result = {
				packageVersion: "3.14.0",
				protocol: { major: 1, minor: 1 },
				storeFormats: { read: [1], write: [1] },
				capabilities: { store: 1, context: 1, cards: 1, landscapeShortlist: 1 },
			};
		else if (req.op === "store.inspect")
			result = {
				kind: "native",
				format: 1,
				writable: true,
				migrationRequired: false,
				documents: { portrait: 1, landscapes: 2, months: 0 },
			};
		else if (req.op === "cards.before") result = { cards: [{ id: "cards:rules", text: "Explicit Before card." }] };
		else if (req.op === "context.select") {
			const query = String(req.args.query ?? "");
			if (hold && query.includes("delayed")) {
				delayedSignal = signal;
				await hold;
			}
			const items = !query ? [doc("portrait", "Fixture identity.")] : [];
			if (query.includes("routing")) items.push(doc("landscape:worker", area), doc("cards:worker", initialCard));
			if (query.includes("rotation") || query.includes("wrangler secret put"))
				items.push(doc("cards:worker", `${initialCard}\n\n${rotate}`));
			if (query.includes("wrangler") && query.includes("wrong namespace")) items.push(doc("cards:fixes", priorFix));
			if (query.includes("inventory")) items.push(doc("landscape:inventory", "List of equipment."));
			if (query.startsWith("archive-")) items.push(doc(`landscape:${query}`, "archive contents ".repeat(225)));
			if (query.startsWith("kubectl delete pod"))
				items.push(doc("cards:cluster", "## Pod deletion\nCheck the rollout first."));
			if (query.includes("oversized"))
				items.push(doc("landscape:long", "Long private page. ".repeat(520)), doc("cards:long", rotate));
			result = { items, omittedIds: [], shortlist: [] };
		} else throw Error(`Unexpected ${req.op}`);
		return { v: 1, id: req.id, ok: true, result };
	});
	const listeners = new Map<string, Function>();
	const pi = {
		on: (event: string, fn: Function) => listeners.set(event, fn),
		registerTool() {},
		getActiveTools: () => [],
		async setActiveTools() {},
	} as unknown as ExtensionAPI;
	const ctx = {
		hasUI: true,
		mode: "tui",
		agent: { kind: "main" },
		model,
		ui: { notify() {} },
		redactJobLabel: (text: string) => text.replaceAll("synthetic-canary", "[masked]"),
		sessionManager: {
			getSessionId: () => "one",
			getSessionFile: () => "fixture.jsonl",
			getHeader: () => ({}),
			getBranch: () => [],
			getEntriesView: () => [],
		},
	} as unknown as ExtensionContext & { sessionManager: Parameters<typeof beginCollabTurn>[0] };
	new MemoryRuntime(
		() => profile,
		client,
		new LearningOwners(),
		() => flags.share,
		undefined,
		() => {
			flags.pickerCalls++;
			return undefined;
		},
	).register(pi);
	const closeRoom = observeCollabGuests(ctx.sessionManager, () => flags.guest);
	const fire = (event: string, fields: object = {}) => listeners.get(event)!({ type: event, ...fields }, ctx);
	await fire("session_start");
	beginCollabTurn(ctx.sessionManager);
	await fire("before_agent_start", { reason: "prompt", prompt: "Start here.", systemPrompt: [] });
	const grant = bindCollabSafeReference(ctx.sessionManager, ctx.model!, () => {});
	const projection = () => grant?.read(model.provider, model.id, model.baseUrl, model.id);
	const call = (toolName: string, input: object) => fire("tool_call", { toolName, input, toolCallId: "act" });
	const result = (text: string, input: object = {}, isError = false, toolName = "read", details?: object) =>
		fire("tool_result", { toolName, input, content: [{ type: "text", text }], isError, details, toolCallId: "seen" });
	const queries = () => requests.filter(r => r.op === "context.select" && r.args.query && !r.args.shortlist);
	return {
		ctx,
		flags,
		fire,
		call,
		result,
		projection,
		queries,
		closeRoom,
		delayedSignal: () => delayedSignal,
		hold: (p: Promise<void>) => {
			hold = p;
		},
	};
}

test("tool evidence privately recalls a new area, then only its newly relevant card", async () => {
	const h = await fixture();
	const output = `worker routing synthetic-canary token=example-fixture ${"padding ".repeat(20_000)}end-marker`;
	expect(h.projection()).not.toContain(initialCard);
	expect(await Promise.all([h.result(output), h.result(output)])).toEqual([undefined, undefined]);
	expect(h.queries()).toHaveLength(1);
	const [{ args }] = h.queries();
	expect(args.query).toContain("end-marker");
	expect(String(args.query)).not.toMatch(/synthetic-canary|example-fixture/);
	expect(String(args.query).length).toBeLessThan(2048);
	expect(args).toMatchObject({ event: "input", cards: true });
	expect(args.conversation).toBeUndefined();
	expect(h.projection()).toContain(area.trim());
	expect(h.projection()).not.toContain("end-marker");
	await h.result("the worker uses rotation now");
	expect(h.projection()!.split(initialCard)).toHaveLength(2);
	expect(h.projection()).toContain(rotate);
	expect(h.flags.pickerCalls).toBe(0);
	endCollabTurn(h.ctx.sessionManager);
	expect(h.projection()).toBeUndefined();
	beginCollabTurn(h.ctx.sessionManager);
	const next = bindCollabSafeReference(h.ctx.sessionManager, h.ctx.model!, () => {});
	expect(next?.read(model.provider, model.id, model.baseUrl, model.id)).not.toContain(rotate);
});

test("owner evidence for a live page contains only its actual outgoing excerpt", async () => {
	const h = await fixture();
	h.closeRoom();
	await h.result("oversized fixture");
	const evidence = new Map<string, { name: string; text: string; frame: string }>();
	const grant = bindCollabSafeReference(
		h.ctx.sessionManager,
		h.ctx.model!,
		() => {},
		(_source, detail) => {
			if (detail) evidence.set(detail.name, detail);
			return true;
		},
	);
	const sent = grant!.read(model.provider, model.id, model.baseUrl, model.id)!;
	const portion = evidence.get("landscape:long")!;
	expect(sent).toContain(portion.frame);
	expect(portion.text).toBe("Long private page. ".repeat(520).slice(0, 3072));
	expect(portion.text).not.toContain("[Partial;");
	expect(evidence.get("cards:long")?.text).toBe(rotate);
});

test("a matching procedure stops a mutation before it runs; previews, lookups, broad matches and its retry go through", async () => {
	const h = await fixture();
	const command = { command: "npx wrangler secret put EXAMPLE" };
	for (const lookup of ["wrangler secret list", "echo 'wrangler secret put EXAMPLE'", `${command.command} --help`])
		expect(await h.call("bash", { command: lookup })).toBeUndefined();
	expect(await h.call("read", { path: "rotation.txt" })).toBeUndefined();
	expect(await h.call("bash", { command: "git push -n origin rotation" })).toBeUndefined();
	expect(h.queries()).toHaveLength(0);
	expect(await h.call("write", { path: "inventory.txt", content: "rotation" })).toBeUndefined();
	expect(h.projection()).not.toContain("List of equipment.");
	const [a, b] = await Promise.all([h.call("bash", command), h.call("bash", command)]);
	expect(a).toMatchObject({ block: true });
	expect(b).toEqual(a);
	expect(a.reason).not.toMatch(/shadow worker|cards:worker|EXAMPLE/);
	expect(h.projection()).toContain(rotate);
	expect(await h.call("bash", command)).toBeUndefined();
	expect(await h.call("edit", { path: "rotation.txt" })).toBeUndefined();
	const calls = h.queries().length;
	const merge = { command: "gh pr merge 1 --subject rotation" };
	expect((await h.call("bash", merge)).reason).toContain("Explicit Before card.");
	expect(await h.call("bash", merge)).toBeUndefined();
	expect(h.queries()).toHaveLength(calls);
});

test("sequential identical mutations wait for projection, not just completion of the first lookup", async () => {
	const h = await fixture();
	const input = { path: "rotation.txt" };
	expect(await h.call("edit", input)).toMatchObject({ block: true });
	expect(await h.call("edit", input)).toMatchObject({ block: true });
	expect(h.queries()).toHaveLength(1);
	expect(h.projection()).toContain(rotate);
	expect(await h.call("edit", input)).toBeUndefined();
});

test("an unshown discovery evicted from the reference can still stop its matching action", async () => {
	const h = await fixture();
	await h.result("rotation");
	for (const suffix of ["one", "two", "three"]) await h.result(`archive-${suffix}`);
	expect(h.projection()).not.toContain(rotate);
	expect(await h.call("edit", { path: "rotation.txt" })).toMatchObject({ block: true });
	expect(h.projection()).toContain(rotate);
});

test("kubectl namespace selection does not turn a mutation into a preview", async () => {
	const h = await fixture();
	const command = "kubectl delete pod x -n web";
	expect(await h.call("bash", { command: `${command} --dry-run=client` })).toBeUndefined();
	expect(await h.call("bash", { command })).toMatchObject({ block: true });
	expect(h.projection()).toContain("Check the rollout first.");
	expect(await h.call("bash", { command })).toBeUndefined();
});

test.each([true, false])("a tool failure recalls the prior fix using the tool context (isError=%p)", async isError => {
	const h = await fixture();
	expect(
		await h.result("wrong namespace", { command: "wrangler whoami" }, isError, "bash", { exitCode: 1 }),
	).toBeUndefined();
	expect(h.projection()).toContain(priorFix);
	expect(h.projection()).not.toContain("whoami");
});

test("large pages leave room for specific cards without putting the oversized page on the wire", async () => {
	const h = await fixture();
	await h.result("oversized reference");
	const text = h.projection()!;
	expect(text).toContain("Long private page.");
	expect(text).toContain("Partial; read landscape:long");
	expect(text).toContain(rotate);
	expect(Buffer.byteLength(text)).toBeLessThan(7000);
});

test("a slow local ranking does not hold up the tool or change memory after its deadline", async () => {
	const h = await fixture();
	const gate = Promise.withResolvers<void>();
	h.hold(gate.promise);
	try {
		expect(await h.call("edit", { path: "delayed-rotation.txt" })).toBeUndefined();
		expect(h.delayedSignal()?.aborted).toBeTrue();
		expect(h.queries()[0].args).not.toHaveProperty("signal");
	} finally {
		gate.resolve();
	}
	expect(h.projection()).not.toContain(rotate);
	expect(await h.call("edit", { path: "delayed-rotation.txt" })).toBeUndefined();
});
test("public, guest, revoked and stale turns cannot acquire private recall", async () => {
	const h = await fixture();
	const gate = Promise.withResolvers<void>();
	h.hold(gate.promise);
	const inFlight = h.result("delayed routing");
	h.flags.guest = true;
	gate.resolve();
	await inFlight;
	expect(h.projection()).toBeUndefined();
	expect(await h.call("edit", { path: "rotation" })).toBeUndefined();
	h.flags.guest = false;
	expect(h.projection()).not.toContain(area.trim());
	h.flags.share = false;
	await h.result("routing");
	h.flags.share = true;
	h.flags.guest = true;
	beginCollabTurn(h.ctx.sessionManager);
	h.flags.guest = false;
	await h.result("rotation");
	expect(h.queries()).toHaveLength(1);
});
