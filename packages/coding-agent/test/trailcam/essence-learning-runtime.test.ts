import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ExtensionContext } from "../../src/extensibility/extensions/types";
import type { SessionHeader, SessionEntry } from "../../src/session/session-entries";
import { EssenceClient, type Operation } from "../../src/trailcam/essence/client";
import { type Consent, EssenceProfile } from "../../src/trailcam/essence/consent";
import { LearningRuntime } from "../../src/trailcam/essence/learning";
import { learnAfterBind, learningOffText } from "../../src/trailcam/essence/native";
import { LearningOwners } from "../../src/trailcam/essence/learning-owners";
import { runSynthesis } from "../../src/trailcam/essence/learning-provider";
import { LearningQueue } from "../../src/trailcam/essence/learning-queue";
import { onLearningFailed } from "../../src/trailcam/needs-you";

const engine = {
	packageVersion: "fixture",
	protocol: { major: 1, minor: 0 },
	storeFormats: { read: [1], write: [1] },
	capabilities: { store: 1, proposal: 1, synthesis: 1, history: 1 },
};
let root: string,
	profile: EssenceProfile,
	session: string,
	header: SessionHeader,
	entries: SessionEntry[],
	calls: Operation[],
	bodies: string[],
	notices: string[];
let server: Bun.Server<undefined>, runtime: LearningRuntime, ctx: ExtensionContext, owners: LearningOwners;
let idle: boolean,
	persistent: boolean,
	delay: Promise<void> | undefined,
	received: PromiseWithResolvers<void>,
	prepared: PromiseWithResolvers<void>,
	saved: Extract<Consent, { mode: "fresh" }>;
let recorded: Set<string>, approvalFails: boolean;
let failResponse: boolean;
let replyVersion: number,
	landscapeItems: unknown[],
	prepareArgs: Record<string, unknown>[],
	fitsTargets: number,
	recordReply: (() => unknown) | undefined,
	replyEdits: ((prompt: { targets: { documentId: string; baseHash: string }[] }) => unknown[]) | undefined;
function append(content: string, synthetic = false) {
	const entry: SessionEntry = {
		type: "message",
		id: `m${entries.length}`,
		timestamp: header.timestamp,
		parentId: entries.at(-1)?.id ?? null,
		message: {
			role: "user",
			timestamp: 0,
			attribution: "user",
			content,
			synthetic,
		},
	};
	fs.appendFileSync(session, JSON.stringify(entry) + "\n");
	entries.push(entry);
}
beforeEach(async () => {
	root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "tc-synthesis-")));
	const cwd = path.join(root, "workspace");
	fs.mkdirSync(cwd);
	profile = new EssenceProfile(root, "test", cwd);
	entries = [];
	calls = [];
	bodies = [];
	notices = [];
	delay = undefined;
	received = Promise.withResolvers<void>();
	recorded = new Set();
	approvalFails = false;
	failResponse = false;
	replyVersion = 1;
	landscapeItems = [];
	prepareArgs = [];
	fitsTargets = Infinity;
	recordReply = undefined;
	replyEdits = undefined;
	prepared = Promise.withResolvers<void>();
	idle = false;
	persistent = true;
	header = {
		type: "session",
		version: 3,
		id: "one",
		cwd,
		timestamp: new Date(0).toISOString(),
	};
	session = path.join(root, "one.jsonl");
	fs.writeFileSync(session, JSON.stringify(header) + "\n", { mode: 0o600 });
	append("Earlier conversation.");
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			bodies.push(await req.text());
			received.resolve();
			if (delay) await delay;
			if (failResponse) return new Response(null, { status: 400 });
			const prompt = JSON.parse(JSON.parse(bodies.at(-1)!).messages.at(-1).content);
			const content = JSON.stringify({
				schemaVersion: replyVersion,
				requestHash: prompt.requestHash,
				edits: replyEdits?.(prompt) ?? [],
			});
			return new Response(
				`data: ${JSON.stringify({ id: "r", object: "chat.completion.chunk", model: "fixture", choices: [{ index: 0, delta: { content }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
				{ headers: { "content-type": "text/event-stream" } },
			);
		},
	});
	const baseUrl = `${server.url.origin}/v1`;
	const model = buildModel({
		api: "openai-completions",
		provider: "fixture",
		id: "example",
		name: "Example",
		baseUrl,
		input: ["text"],
		reasoning: false,
		contextWindow: 16384,
		maxTokens: 4096,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	});
	await profile.save(
		undefined,
		{
			mode: "fresh",
			learning: false,
			path: profile.freshPath,
			scope: "personal",
		},
		async () => {
			fs.mkdirSync(profile.freshPath, { mode: 0o700 });
		},
	);
	const probe = await runSynthesis(model, "fixture", {
		provider: model.provider,
		model: model.id,
		origin: server.url.origin,
		system: "Quoted data only",
		prompt: JSON.stringify({ requestHash: "a".repeat(32) }),
		signal: AbortSignal.timeout(5000),
	});
	if (probe.kind !== "preview") throw new Error("expected route preview");
	const s = fs.statSync(profile.freshPath, { bigint: true });
	saved = {
		mode: "fresh",
		path: profile.freshPath,
		scope: "personal",
		learning: {
			scope: "personal",
			storeId: `${s.dev}:${s.ino}`,
			revision: "epoch-one",
			baseUrl,
			origin: server.url.origin,
			route: probe.payload.route,
			provider: "fixture",
			id: "example",
			policy: "review",
			owners: {},
		},
	};
	owners = new LearningOwners(path.join(root, "hooks"));
	runtime = new LearningRuntime(
		profile,
		new EssenceClient(async r => {
			calls.push(r.op);
			let result: unknown;
			const source = JSON.stringify(r.args.source);
			switch (r.op) {
				case "proposal.status":
					result = recorded.has(source) ? { status: "pending", proposalId: "p" } : { status: "unseen" };
					break;
				case "browse.list":
					result = { items: landscapeItems, nextCursor: null };
					break;
				case "proposal.prepare":
					prepareArgs.push(r.args);
					if (Array.isArray(r.args.targets) && r.args.targets.length > fitsTargets)
						return { v: 1, id: r.id, ok: false, error: { code: "invalid_request", message: "too large" } };
					prepared.resolve();
					result = {
						snapshotId: "snap",
						system: "Quoted data only",
						prompt: JSON.stringify({
							requestHash: "a".repeat(32),
							messages: r.args.messages,
						}),
					};
					break;
				case "proposal.record":
					if (recordReply) return { v: 1, id: r.id, ...(recordReply() as object) };
					if (recorded.has(source)) throw new Error("duplicate proposal");
					recorded.add(source);
					result = { proposalId: "p", status: "pending" };
					break;
				case "proposal.approve":
					if (approvalFails)
						return { v: 1, id: r.id, ok: false, error: { code: "io_error", message: "interrupted" } };
					result = { proposalId: "p", status: "approved" };
					break;
				default:
					throw new Error("unexpected operation");
			}
			return { v: 1, id: r.id, ok: true, result };
		}),
		owners,
	);
	ctx = {
		hasUI: true,
		mode: "tui",
		sessionManager: {
			getSessionFile: () => (persistent ? session : undefined),
			getSessionId: () => header.id,
			getHeader: () => header,
			getEntries: () => entries,
			getBranch: () => entries,
		},
		isIdle: () => idle,
		hasPendingMessages: () => false,
		ui: {
			notify: (s: string) => notices.push(s),
			select: async (title: string, choices: string[]) =>
				title.startsWith("Learning:")
					? "Retry failed or interrupted range"
					: choices.filter(choice => choice !== "Back").at(-1),
			confirm: async () => true,
		},
		modelRegistry: {
			find: () => model,
			getAvailable: () => [model],
			hasCommandBackedApiKey: () => false,
			authStorage: { credentials: { list: () => [] } },
			peekApiKey: async () => "fixture",
		},
	} as unknown as ExtensionContext;
});
afterEach(() => {
	runtime.stop();
	server.stop(true);
	fs.rmSync(root, { recursive: true, force: true });
});
async function enable() {
	await profile.save(profile.read(), saved);
	await runtime.start(ctx, saved, engine);
}
const dir = () => path.dirname(profile.file);
test("off, private and worker sessions never open the durable queue or contact the provider", async () => {
	for (const mode of ["off", "private", "worker"]) {
		if (mode === "private") {
			await profile.save(profile.read(), saved);
			persistent = false;
		}
		if (mode === "worker") {
			persistent = true;
			header.parentSession = "parent";
			header.forkTrigger = "task";
		}
		await runtime.start(ctx, profile.read(), engine);
		append(mode);
		runtime.capture(ctx, "SessionEnd");
		idle = true;
		await runtime.drainIdle();
	}
	expect(fs.existsSync(path.join(dir(), "essence-learning"))).toBeFalse();
	expect(calls).toEqual([]);
	expect(bodies).toEqual([]);
});
test("shutdown captures refs only; next eligible launch sends one new visible range despite duplicate events", async () => {
	await enable();
	append("Do not send", true);
	append("I prefer short summaries.");
	runtime.capture(ctx, "PreCompact");
	runtime.capture(ctx, "SessionEnd");
	runtime.stop(true);
	expect(calls).toEqual([]);
	expect(bodies).toEqual([]);
	expect(
		fs.readFileSync(path.join(dir(), "essence-learning", "queue.v2.sqlite")).includes(Buffer.from("summaries")),
	).toBeFalse();
	await runtime.start(ctx, saved, engine);
	idle = true;
	await runtime.drainIdle();
	await runtime.drainIdle();
	expect(notices).toEqual([]);
	expect(calls).toEqual(["proposal.status", "proposal.prepare", "proposal.record"]);
	expect(bodies).toHaveLength(1);
	const body = JSON.parse(bodies[0]);
	expect(body.tools ?? []).toEqual([]);
	expect(JSON.parse(body.messages.at(-1).content).messages).toEqual([
		{ role: "user", text: "I prefer short summaries." },
	]);
});
test("a queued range with a revoked grant never reaches a provider", async () => {
	await enable();
	append("Not authorized anymore");
	runtime.capture(ctx, "PreCompact");
	await profile.save(saved, { mode: "off" });
	idle = true;
	await runtime.drainIdle();
	expect(bodies).toEqual([]);
	expect(calls).toEqual([]);
});
test("a revocation holding the profile lock wins over a prepared but unsent range", async () => {
	await enable();
	append("Do not send once revoked.");
	runtime.capture(ctx, "PreCompact");
	const holding = Promise.withResolvers<void>(),
		release = Promise.withResolvers<void>();
	const revoke = profile.save(saved, { mode: "off" }, async () => {
		holding.resolve();
		await release.promise;
	});
	await holding.promise;
	idle = true;
	const drain = runtime.drainIdle();
	try {
		await prepared.promise;
	} finally {
		release.resolve();
	}
	await Promise.all([revoke, drain]);
	expect(calls).toEqual(["proposal.status", "proposal.prepare"]);
	expect(bodies).toEqual([]);
});
test("revocation while a provider is responding prevents recording or applying the late answer", async () => {
	await enable();
	append("Question");
	runtime.capture(ctx, "PreCompact");
	const hold = Promise.withResolvers<void>();
	delay = hold.promise;
	idle = true;
	const drain = runtime.drainIdle();
	try {
		await received.promise;
		await profile.save(saved, { mode: "off" });
	} finally {
		hold.resolve();
	}
	await drain;
	expect(calls).toEqual(["proposal.status", "proposal.prepare"]);
	const q = new LearningQueue(dir(), profile.learningKey());
	expect(q.counts("epoch-one")).toEqual([{ state: "failed", reason: "consent_changed", count: 1 }]);
});

test("retry during a second runtime's slow POST cannot send again or skip an uncaptured turn", async () => {
	await enable();
	append("First admission");
	runtime.capture(ctx, "PreCompact");
	const other = new LearningRuntime(profile, runtime.client, new LearningOwners());
	await other.start(ctx, saved, engine);
	const hold = Promise.withResolvers<void>();
	delay = hold.promise;
	idle = true;
	const drain = runtime.drainIdle();
	try {
		await received.promise;
		append("Captured after retry");
		await other.menu(ctx, saved, engine);
		expect(bodies).toHaveLength(1);
		expect(calls.filter(op => op === "proposal.record")).toEqual([]);
	} finally {
		hold.resolve();
		await drain;
		other.capture(ctx, "SessionEnd");
		await other.drainIdle();
		other.stop();
	}
	expect(bodies.map(body => JSON.parse(JSON.parse(body).messages.at(-1).content).messages[0].text)).toEqual([
		"First admission",
		"Captured after retry",
	]);
	expect(calls.filter(op => op === "proposal.record")).toHaveLength(2);
});

test("retry recovers an already recorded automatic proposal without another POST or record", async () => {
	if (!saved.learning) throw new Error("missing fixture grant");
	saved = { ...saved, learning: { ...saved.learning, policy: "automatic" } };
	await enable();
	append("Possibly sent, but never recorded");
	runtime.capture(ctx, "PreCompact");
	failResponse = true;
	idle = true;
	await runtime.drainIdle();
	expect(calls).toEqual(["proposal.status", "proposal.prepare"]);
	failResponse = false;
	append("Record before the process stops");
	runtime.capture(ctx, "PreCompact");
	approvalFails = true;
	idle = true;
	await runtime.drainIdle();
	expect(calls.slice(2)).toEqual(["proposal.status", "proposal.prepare", "proposal.record", "proposal.approve"]);
	runtime.stop();
	approvalFails = false;
	await runtime.start(ctx, saved, engine);
	await runtime.menu(ctx, saved, engine);
	await runtime.drainIdle();
	expect(calls.slice(6)).toEqual(["proposal.status", "proposal.approve"]);
	expect(bodies).toHaveLength(2);
	const q = new LearningQueue(dir(), profile.learningKey());
	expect(q.counts("epoch-one")).toEqual([
		{ state: "done", reason: null, count: 1 },
		{ state: "failed", reason: "provider_failure", count: 1 },
	]);
});

test.each(["rewrite", "replacement", "malformed"])(
	"a journal %s after capture quarantines work, not the chat journal",
	async kind => {
		await enable();
		append("Consented first entry");
		runtime.capture(ctx, "PreCompact");
		append("Consented coalesced entry");
		runtime.capture(ctx, "SessionEnd");
		const original = fs.readFileSync(session, "utf8");
		const changed = original.replace("Consented coalesced entry", "Different content, same IDs");
		if (kind === "replacement") {
			fs.writeFileSync(`${session}.next`, original, { mode: 0o600 });
			fs.renameSync(`${session}.next`, session);
		} else fs.writeFileSync(session, kind === "rewrite" ? changed : original + "{\n");
		const onDisk = fs.readFileSync(session, "utf8");
		idle = true;
		await runtime.drainIdle();
		expect(bodies).toEqual([]);
		expect(calls).toEqual([]);
		expect(notices).toEqual(["Essence: invalid_source"]);
		expect(fs.readFileSync(session, "utf8")).toBe(onDisk);
		const q = new LearningQueue(dir(), profile.learningKey());
		expect(q.counts("epoch-one")).toEqual([{ state: "quarantined", reason: null, count: 1 }]);
	},
);
test("trusted imports require an explicit owner per event without disabling unrelated hooks", () => {
	const receipt = owners.declare("SessionEnd", "trusted/1", "first")!,
		other = owners.declare("SessionEnd", "trusted/2", "other")!;
	owners.activateEvents(["SessionEnd"], {});
	expect(owners.status("SessionEnd")).toBe("conflict");
	expect(owners.native("SessionEnd")).toBeFalse();
	owners.activateEvents(["SessionEnd"], {
		[receipt]: "replace",
		[other]: "unrelated",
	});
	expect([owners.native("SessionEnd"), owners.compatibility(receipt), owners.compatibility(other)]).toEqual([
		true,
		false,
		true,
	]);
	owners.activateEvents(["SessionEnd"], {
		[receipt]: "compatibility",
		[other]: "unrelated",
	});
	expect([owners.native("SessionEnd"), owners.compatibility(receipt)]).toEqual([false, true]);
});

// Point at the companion checkout to exercise an unreleased pair, without installing it.
const companion = process.env.ESSENCE_TEST_COMPANION;
test.skipIf(!companion)(
	"the selected provider and real v1 companion record only the new range for review",
	async () => {
		const client = new EssenceClient(async request => {
			const child = Bun.spawn(["/usr/bin/python3", "-I", "-S", "-B", companion!], {
				cwd: root,
				env: { LC_ALL: "C" },
				stdin: new Blob([JSON.stringify(request)]),
				stdout: "pipe",
				stderr: "ignore",
			});
			const output = await new Response(child.stdout).json();
			expect(await child.exited).toBe(0);
			return output;
		});
		const store = path.join(dir(), "native-store");
		await client.create(store, "personal");
		if (!saved.learning) throw new Error("missing fixture grant");
		const ino = fs.statSync(store, { bigint: true });
		saved = {
			...saved,
			path: store,
			learning: { ...saved.learning, storeId: `${ino.dev}:${ino.ino}` },
		};
		runtime = new LearningRuntime(profile, client, owners);
		await profile.save(profile.read(), saved);
		const described = await client.describe();
		replyVersion = (described.capabilities.synthesis ?? 0) >= 2 ? 2 : 1;
		await runtime.start(ctx, saved, described);
		append("I prefer short summaries.");
		runtime.capture(ctx, "SessionEnd");
		idle = true;
		await runtime.drainIdle();
		const source = {
			profileId: profile.name,
			sessionId: header.id,
			branchId: "main",
			start: 1,
			end: 1,
			firstId: "m1",
			lastId: "m1",
		};
		expect(await client.request("proposal.status", { path: store, source })).toMatchObject({ status: "pending" });
		expect(bodies).toHaveLength(1);
		expect(bodies[0]).not.toContain("Earlier conversation.");
	},
);
test("learning turns itself on with a chat model that can do synthesis, applying automatically", async () => {
	const fresh = profile.read()!;
	Object.assign(ctx, { model: ctx.modelRegistry.find("fixture", "example") });
	const shipped = path.join(root, "hooks", "essence-synthesize.sh");
	fs.mkdirSync(path.dirname(shipped));
	fs.writeFileSync(shipped, "#!/bin/bash\n");
	owners.declare("SessionEnd", "trusted receipt", `bash ${shipped} || true`, [shipped]);
	const next = await runtime.enableAutomatic(ctx, fresh, engine);
	expect(next).toMatchObject({
		learning: { provider: "fixture", id: "example", policy: "automatic", scope: "personal" },
	});
	expect(profile.read()).toEqual(next);
	if (next.mode !== "fresh" || !next.learning) throw new Error("learning stayed off");
	expect(Object.values(next.learning.owners)).toEqual(["replace"]);
	expect(await runtime.enableAutomatic(ctx, next, engine)).toBe(next);
	// Resolving the route sends nothing.
	expect(bodies).toEqual([]);
});
test("a command-backed key on a LAN model turns learning on, with a note that the slice is unencrypted", async () => {
	const fresh = profile.read()!;
	const lan = { ...ctx.modelRegistry.find("fixture", "example")!, baseUrl: "http://192.168.6.56:11434/v1" };
	Object.assign(ctx, { model: lan });
	Object.assign(ctx.modelRegistry, { hasCommandBackedApiKey: () => true, peekApiKey: async () => "door-minted" });
	const next = await runtime.enableAutomatic(ctx, fresh, engine);
	expect(next).toMatchObject({ learning: { provider: "fixture", id: "example", baseUrl: lan.baseUrl } });
	expect(notices).toEqual([
		"Essence learning sends to fixture/example. This address uses plain http: the slice travels unencrypted on your LAN.",
	]);
	expect(bodies).toEqual([]);
});
/** Scripted answers for the Enable learning flow; any other dialog fails the test. */
function answer(replies: Record<string, string>) {
	const asked: string[] = [];
	Object.assign(ctx.ui, {
		select: async (title: string, choices: string[]) => {
			const key = Object.keys(replies).find(k => title.startsWith(k));
			if (!key) throw new Error(`Unexpected dialog: ${title}`);
			asked.push(key);
			expect(choices).toContain(replies[key]);
			return replies[key];
		},
	});
	return asked;
}
test("keep learning without a grant goes straight into Enable learning and ends with learning on", async () => {
	const bound = profile.read()!;
	const asked = answer({ "Which provider and model": "fixture/example", "What happens": "Review first" });
	const next = await learnAfterBind(ctx, bound, engine, runtime);
	expect(asked).toEqual(["Which provider and model", "What happens"]);
	expect(next).toMatchObject({
		learning: { provider: "fixture", id: "example", policy: "review", scope: "personal" },
	});
	expect(profile.read()).toEqual(next);
	expect(notices).not.toContain(learningOffText);
	expect(bodies).toEqual([]);
});
test("canceling Enable learning after keep learning leaves learning off and says how to turn it on", async () => {
	const bound = profile.read()!;
	answer({ "Which provider and model": "fixture/example", "What happens": "Cancel" });
	expect(await learnAfterBind(ctx, bound, engine, runtime)).toBe(bound);
	expect(profile.read()).toEqual(bound);
	expect(notices).toEqual([learningOffText]);
});
test("Enable learning with no usable provider names each rejected provider, its reason and the next step", async () => {
	const fixture = ctx.modelRegistry.find("fixture", "example")!;
	Object.assign(ctx.modelRegistry, {
		getAvailable: () => [
			{ ...fixture, provider: "anthropic", resolveHeaders: async () => ({}) },
			{ ...fixture, provider: "ollama", baseUrl: "http://ollama.example.com:11434/v1" },
			{ ...fixture, provider: "openai-codex", api: "openai-codex-responses" },
		],
	});
	answer({});
	expect(await runtime.enable(ctx, profile.read()!, engine)).toBeUndefined();
	expect(notices).toEqual([
		"Essence: no provider can receive learning. Rejected: anthropic (custom headers or authHeader), ollama (plain http to a non-LAN host), openai-codex (unsupported API openai-codex-responses). Next: fix a reason above, or add a provider learning accepts, such as a LAN Ollama provider (http://192.168.x.x:11434) or an https provider with an API key, then enable learning again.",
	]);
});
test("keep learning with a carried grant asks nothing", async () => {
	answer({});
	expect(await learnAfterBind(ctx, saved, engine, runtime)).toBe(saved);
	expect(notices).toEqual([]);
});

const engine2 = { ...engine, capabilities: { ...engine.capabilities, synthesis: 2 } };
async function enable2() {
	replyVersion = 2;
	await profile.save(profile.read(), saved);
	await runtime.start(ctx, saved, engine2);
}
test("grammar 2 sends portrait sections, the landscapes whose triggers appear, and permission for a new one", async () => {
	landscapeItems = [
		{ id: "landscape:oven", kind: "landscape", title: "Oven", triggers: ["oven", "bake"] },
		{ id: "landscape:garden", kind: "landscape", title: "Garden", triggers: ["garden"] },
		{ id: "landscape:bread", kind: "landscape", title: "Bread", triggers: ["rye"] },
	];
	await enable2();
	append("The oven runs hot when we bake rye.");
	runtime.capture(ctx, "PreCompact");
	idle = true;
	await runtime.drainIdle();
	expect(notices).toEqual([]);
	expect(calls).toEqual(["proposal.status", "browse.list", "proposal.prepare", "proposal.record"]);
	const args = prepareArgs[0];
	expect(args.schemaVersion).toBe(2);
	const targets = args.targets as { documentId: string; sectionId?: string }[];
	expect(targets.filter(t => t.documentId !== "portrait").map(t => t.documentId)).toEqual([
		"landscape:oven",
		"landscape:bread",
		"landscape:new",
	]);
	expect(targets.some(t => t.sectionId === "landscapes")).toBeTrue();
	expect(targets.some(t => t.documentId === "portrait" && !t.sectionId)).toBeFalse();
});
test("grammar 2 drops targets until the prompt fits, and records with the targets that were prepared", async () => {
	landscapeItems = [{ id: "landscape:oven", triggers: ["oven"] }];
	fitsTargets = 4;
	await enable2();
	append("The oven is fixed.");
	runtime.capture(ctx, "PreCompact");
	idle = true;
	await runtime.drainIdle();
	expect(prepareArgs.map(a => (a.targets as unknown[]).length)).toEqual([12, 11, 5, 2]);
	expect(calls.at(-1)).toBe("proposal.record");
	expect(notices).toEqual([]);
});
test("landscape check warnings on a recorded proposal are shown", async () => {
	recordReply = () => ({
		ok: true,
		result: {
			proposalId: "p",
			status: "pending",
			warnings: [
				{ documentId: "landscape:oven", rule: "triggers", message: "No Triggers: line." },
				{ documentId: "landscape:oven", rule: "line-length", line: 4, message: "Too long." },
			],
		},
	});
	await enable2();
	append("Oven notes.");
	runtime.capture(ctx, "PreCompact");
	idle = true;
	await runtime.drainIdle();
	expect(notices).toEqual(["Essence: landscape check: 2 problems in oven."]);
});
test("two refused ranges in a row show the reason and send one learning-failed note to /notify", async () => {
	const notes: string[] = [];
	const off = onLearningFailed(line => notes.push(line));
	recordReply = () => ({
		ok: false,
		error: { code: "refused", message: "The proposal was refused: scan: added text looks planted (new-host)." },
	});
	try {
		await enable2();
		for (const text of ["One.", "Two.", "Three."]) {
			append(text);
			runtime.capture(ctx, "PreCompact");
			idle = true;
			await runtime.drainIdle();
		}
	} finally {
		off();
	}
	expect(notices).toEqual(
		Array(3).fill("Essence: The proposal was refused: scan: added text looks planted (new-host)."),
	);
	expect(notes).toEqual([
		"Essence: The proposal was refused: scan: added text looks planted (new-host). (2 learning ranges in a row failed)",
	]);
});

test.skipIf(!companion)("grammar 2 with the real companion updates a landscape whose trigger appears", async () => {
	const client = new EssenceClient(async request => {
		const child = Bun.spawn(["/usr/bin/python3", "-I", "-S", "-B", companion!], {
			cwd: root,
			env: { LC_ALL: "C" },
			stdin: new Blob([JSON.stringify(request)]),
			stdout: "pipe",
			stderr: "ignore",
		});
		const output = await new Response(child.stdout).json();
		expect(await child.exited).toBe(0);
		return output;
	});
	const store = path.join(dir(), "native-store");
	await client.create(store, "personal");
	fs.mkdirSync(path.join(store, "landscapes"), { mode: 0o700, recursive: true });
	const today = new Date().toISOString().slice(0, 10);
	fs.writeFileSync(
		path.join(store, "landscapes", "oven.md"),
		`# Oven\n\nLast updated: ${today}\nTriggers: oven\n\n## Now\n\n- The oven is in the kitchen.\n`,
		{ mode: 0o600 },
	);
	const described = await client.describe();
	if ((described.capabilities.synthesis ?? 0) < 2 || !saved.learning) return;
	const ino = fs.statSync(store, { bigint: true });
	saved = { ...saved, path: store, learning: { ...saved.learning, storeId: `${ino.dev}:${ino.ino}` } };
	replyVersion = 2;
	replyEdits = prompt => {
		const target = prompt.targets.find(t => t.documentId === "landscape:oven");
		return target
			? [
					{
						documentId: "landscape:oven",
						baseHash: target.baseHash,
						reason: "The person said so.",
						append: "- The oven runs hot (record).",
					},
				]
			: [];
	};
	runtime = new LearningRuntime(profile, client, owners);
	await profile.save(profile.read(), saved);
	await runtime.start(ctx, saved, described);
	append("The oven runs hot.");
	runtime.capture(ctx, "SessionEnd");
	idle = true;
	await runtime.drainIdle();
	expect(notices).toEqual([]);
	const listed = (await client.request("proposal.list", { path: store, profileId: profile.name })) as {
		items: { proposalId: string }[];
	};
	await client.request("proposal.approve", { path: store, proposalId: listed.items[0].proposalId });
	expect(fs.readFileSync(path.join(store, "landscapes", "oven.md"), "utf8")).toEndWith(
		"- The oven runs hot (record).\n",
	);
});
