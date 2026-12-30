import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as https from "node:https";
import * as os from "node:os";
import * as path from "node:path";
import * as attestation from "@thesiclab/trailcam-ai/providers/openai-codex-attestation";
import * as utils from "@thesiclab/trailcam-utils";
import { getBundledModel } from "@thesiclab/trailcam-catalog/models";
import * as ai from "@thesiclab/trailcam-ai";
import { buildModel } from "@thesiclab/trailcam-catalog/build";
import type { ExtensionContext } from "../../src/extensibility/extensions/types";
import type { SessionHeader, SessionEntry } from "../../src/session/session-entries";
import { EssenceClient, type Operation } from "../../src/trailcam/essence/client";
import { type Consent, EssenceProfile } from "../../src/trailcam/essence/consent";
import { LearningRuntime } from "../../src/trailcam/essence/learning";
import { learnAfterBind, learningOffText } from "../../src/trailcam/essence/native";
import { type LearningGrant, LearningOwners } from "../../src/trailcam/essence/learning-owners";
import { runSynthesis } from "../../src/trailcam/essence/learning-provider";
import { LearningQueue } from "../../src/trailcam/essence/learning-queue";
import { OpenChat } from "../../src/trailcam/essence/scrapbook";
import { onLearningFailed } from "../../src/trailcam/needs-you";

const engine = {
	packageVersion: "fixture",
	protocol: { major: 1, minor: 0 },
	storeFormats: { read: [1], write: [1] },
	capabilities: { store: 1, proposal: 1, synthesis: 3, history: 1 },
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
let recorded: Set<string>, approvalFails: boolean, recordArgs: Record<string, unknown>[];
let failResponse: boolean;
let asked: unknown[];
let onPrepare: (() => void) | undefined;
let replyVersion: number,
	landscapeItems: unknown[],
	prepareArgs: Record<string, unknown>[],
	fitsTargets: number,
	targetPadding: number,
	recordReply: (() => unknown) | undefined,
	replyEdits: ((prompt: { targets: { documentId: string; baseHash: string }[] }) => unknown[]) | undefined;
function append(content: string, synthetic = false, timestamp = new Date().toISOString()) {
	const entry: SessionEntry = {
		type: "message",
		id: `m${entries.length}`,
		timestamp,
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
	recordArgs = [];
	failResponse = false;
	asked = [];
	replyVersion = 2;
	landscapeItems = [];
	prepareArgs = [];
	fitsTargets = Infinity;
	targetPadding = 0;
	recordReply = undefined;
	replyEdits = undefined;
	onPrepare = undefined;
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
					onPrepare?.();
					result = {
						snapshotId: "snap",
						system: "Quoted data only",
						prompt: JSON.stringify({
							requestHash: "a".repeat(32),
							messages: r.args.messages,
							padding: " x".repeat(targetPadding * (Array.isArray(r.args.targets) ? r.args.targets.length : 0)),
						}),
					};
					break;
				case "proposal.record":
					recordArgs.push(r.args);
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
		note => asked.push(note),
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
			peekApiKeyWithBinding: async () => ({ apiKey: "fixture" }),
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
	expect(calls).toEqual(["proposal.status", "browse.list", "proposal.prepare", "proposal.record"]);
	expect(bodies).toHaveLength(1);
	const body = JSON.parse(bodies[0]);
	expect(body.tools ?? []).toEqual([]);
	expect(JSON.parse(body.messages.at(-1).content).messages).toEqual([
		{ role: "user", text: "I prefer short summaries." },
	]);
});
test("previewing a standalone recall correction does not count it; consuming it counts once without synthesis", async () => {
	await enable();
	append("You should already know this. This should already be in a landscape for you.");
	append("I already told you this.", true);
	runtime.capture(ctx, "PreCompact");
	runtime.capture(ctx, "SessionEnd");
	const titles: string[] = [];
	let choice = "Preview next range";
	Object.assign(ctx.ui, {
		select: async (title: string) => {
			titles.push(title);
			return choice;
		},
	});
	await runtime.menu(ctx, saved, engine);
	await runtime.menu(ctx, saved, engine);
	expect(titles.every(title => !title.includes("Recall misses?"))).toBeTrue();
	idle = true;
	await runtime.drainIdle();
	await runtime.drainIdle();
	choice = "Back";
	await runtime.menu(ctx, saved, engine);
	expect(titles.at(-1)).toContain("Recall misses? 7d: 1 (topic matches: 0), prior 7d: 0");
	expect(bodies).toEqual([]);
	expect(calls).not.toContain("proposal.prepare");
	expect(calls).not.toContain("proposal.record");
	const counts = fs.readFileSync(path.join(dir(), "essence-learning", "recall-counts.v1.json"), "utf8");
	expect(JSON.parse(counts)).toEqual({ revision: "epoch-one", days: [[expect.any(Number), 1, 0]] });
});

test("a delayed Learning range counts each correction on the day the user made it", async () => {
	await enable();
	const day = 86_400_000;
	const today = Math.floor(Date.now() / day);
	for (const age of [15, 8, 7, 2])
		append("You should already know this.", false, new Date((today - age) * day).toISOString());
	runtime.capture(ctx, "SessionEnd");
	runtime.stop(true);
	await runtime.start(ctx, saved, engine);
	idle = true;
	await runtime.drainIdle();
	const q = new LearningQueue(dir(), profile.learningKey());
	expect(q.recallTrend("epoch-one")).toEqual({ recent: 1, prior: 2, matched: 0 });
	expect(bodies).toEqual([]);
});

test("Learning removes the signal, keeps the person's other words, and distinguishes possible topic matches", async () => {
	await enable();
	landscapeItems = [{ id: "landscape:publishing", triggers: ["paperback"] }];
	append("Paperback covers are matte. This should already be in a landscape for you.");
	append("You should already know this!");
	append("We already covered that: use invoices for orders.");
	append("A quoted example: “You should already know this.”");
	runtime.capture(ctx, "SessionEnd");
	idle = true;
	await runtime.drainIdle();
	expect(bodies).toHaveLength(1);
	expect(prepareArgs[0].messages).toEqual([
		{ role: "user", text: "Paperback covers are matte." },
		{ role: "user", text: "use invoices for orders." },
		{ role: "user", text: "A quoted example: “You should already know this.”" },
	]);
	expect(new LearningQueue(dir(), profile.learningKey()).recallTrend("epoch-one")).toEqual({
		recent: 3,
		prior: 0,
		matched: 2,
	});
});

test("a failed capture keeps the learning choice and pending text for a later switch", async () => {
	await enable();
	const queue = new LearningQueue(dir(), profile.learningKey());
	append("Pending at handoff");
	const other = { ...ctx.modelRegistry.getAvailable()[0], id: "other" };
	const registry = { ...ctx.modelRegistry, getAvailable: () => [other], find: () => other };
	const switched = { ...ctx, model: other, modelRegistry: registry } as unknown as ExtensionContext;
	const select = ctx.ui.select;
	answer({ "Chat model changed": "fixture/other" });
	const full = spyOn(LearningQueue.prototype, "enqueue").mockImplementation(() => {
		throw new Error("queue_limit");
	});
	try {
		await expect(runtime.chooseOnSwitch(switched, saved, engine)).rejects.toThrow("Learning choice unchanged");
	} finally {
		full.mockRestore();
	}
	expect(profile.read()).toEqual(saved);
	expect(queue.counts("epoch-one")).toEqual([]);
	expect(bodies).toEqual([]);

	await runtime.chooseOnSwitch(switched, saved, engine);
	ctx.ui.select = select;
	const current = profile.read()!;
	expect(current).toMatchObject({ learning: { id: "other" } });
	expect(queue.list("epoch-one", "failed")).toHaveLength(1);
	idle = true;
	await runtime.drainIdle();
	expect(bodies).toEqual([]);
	await runtime.retry(switched, current);
	await runtime.drainIdle();
	expect(bodies).toHaveLength(1);
	expect(bodies[0]).toContain("Pending at handoff");
});

test("a model switch holds earlier work across restart even when only PreCompact is native", async () => {
	const receipt = owners.declare("SessionEnd", "legacy/1", "legacy")!;
	if (!saved.learning) throw new Error("expected grant");
	saved.learning.owners = { [receipt]: "compatibility" };
	await enable();
	expect(owners.native("SessionEnd")).toBeFalse();
	const q = new LearningQueue(dir(), profile.learningKey());
	append("Earlier failed range");
	runtime.capture(ctx, "PreCompact");
	q.finish(q.next("epoch-one")!, "ready", "unavailable", "route");
	append("Ready before the switch");
	runtime.capture(ctx, "PreCompact");
	const stale = q.next("epoch-one")!;
	append("Not yet compacted");

	const other = { ...ctx.modelRegistry.getAvailable()[0], id: "other" };
	const registry = { ...ctx.modelRegistry, getAvailable: () => [other], find: () => other };
	const switched = { ...ctx, model: other, modelRegistry: registry } as unknown as ExtensionContext;
	const select = ctx.ui.select;
	answer({ "Chat model changed": "fixture/other" });
	await runtime.chooseOnSwitch(switched, saved, engine);
	ctx.ui.select = select;
	const current = profile.read()!;
	expect(current).toMatchObject({ learning: { id: "other", policy: "review" } });
	expect(q.attempt(stale)).toBeUndefined();
	runtime.stop();
	await runtime.start(switched, current, engine);
	idle = true;
	await runtime.drainIdle();
	expect(bodies).toEqual([]);
	expect(q.list("epoch-one", "failed")).toHaveLength(2);

	append("After the switch");
	runtime.capture(switched, "PreCompact");
	await runtime.drainIdle();
	expect(bodies).toHaveLength(1);
	expect(bodies[0]).toContain("After the switch");
	expect(bodies[0]).not.toContain("Ready before");
	let accept = false;
	ctx.ui.confirm = async (_title, message) => {
		expect(message).toContain("Destination: fixture/other");
		return accept;
	};
	await runtime.retry(switched, current);
	await runtime.drainIdle();
	expect(bodies).toHaveLength(1);
	accept = true;
	await runtime.retry(switched, current);
	await runtime.drainIdle();
	expect(bodies).toHaveLength(2);
	expect(bodies[1]).toContain("Ready before the switch");
	expect(bodies[1]).toContain("Not yet compacted");
	expect(bodies[1]).not.toContain("Earlier failed range");
});

test("renewing consent retains delivery marks and cannot replay a possibly sent range", async () => {
	await enable();
	const q = new LearningQueue(dir(), profile.learningKey());
	append("Already attempted");
	runtime.capture(ctx, "PreCompact");
	const attempt = q.attempt(q.next("epoch-one")!)!;
	const select = ctx.ui.select;
	answer({ "Which provider and model": "fixture/example", "What happens": "Review first" });
	const renewed = (await runtime.enable(ctx, saved, engine))!;
	ctx.ui.select = select;
	await runtime.start(ctx, renewed, engine);
	expect(q.list("epoch-one", "attempted")[0].sent).toBe(1);
	expect(q.retry(attempt)).toBeFalse();
	await runtime.retry(ctx, renewed);
	idle = true;
	await runtime.drainIdle();
	expect(calls).toEqual(["proposal.status"]);
	expect(bodies).toEqual([]);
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

test.each(["initial read", "dispatch", "after send"] as const)(
	"a record limit during %s keeps the range failed without automatically retrying it",
	async phase => {
		await enable();
		append("Authorized before the journal hit a limit");
		runtime.capture(ctx, "PreCompact");
		const size = fs.statSync(session).size;
		const oversized = () => append("x".repeat(2 * 1024 * 1024));
		const hold = Promise.withResolvers<void>();
		if (phase === "initial read") oversized();
		else if (phase === "dispatch") onPrepare = oversized;
		else delay = hold.promise;
		idle = true;
		const drain = runtime.drainIdle();
		if (phase === "after send") {
			try {
				await received.promise;
				oversized();
			} finally {
				hold.resolve();
			}
		}
		await drain;
		const sent = phase === "after send";
		expect(calls).toEqual(phase === "initial read" ? [] : ["proposal.status", "browse.list", "proposal.prepare"]);
		expect(bodies).toHaveLength(sent ? 1 : 0);
		const stage =
			phase === "initial read"
				? "source verification"
				: phase === "dispatch"
					? "dispatch re-verification"
					: "record re-verification";
		expect(notices).toEqual([
			`Essence: ${stage} (record_bytes). Learning stopped: a session journal record exceeds the size limit for learning. ${
				sent
					? "The request may already have reached the provider and will not be sent again."
					: "No synthesis request was sent. Retry the range from /essence → Learning."
			}`,
		]);
		const q = new LearningQueue(dir(), profile.learningKey());
		const [work] = q.list("epoch-one", "failed");
		expect(work.sent).toBe(Number(sent));
		expect(q.quarantined("epoch-one", work.storeId, work.profileId)).toEqual([]);
		fs.truncateSync(session, size);
		entries.pop();
		onPrepare = undefined;
		await runtime.drainIdle();
		expect(bodies).toHaveLength(sent ? 1 : 0);
		ctx.ui.confirm = async (_, description) => {
			expect(description).toContain("Destination: fixture/example.");
			expect(description).toContain(sent ? "may already have reached the provider" : "This range was not sent.");
			return true;
		};
		await runtime.retry(ctx, saved);
		await runtime.drainIdle();
		expect(bodies).toHaveLength(1);
		expect(calls.filter(op => op === "proposal.record")).toHaveLength(sent ? 0 : 1);
		expect(profile.read()).toEqual(saved);
	},
);

test("a prompt larger than the model's context window is not sent, keeps its stage, and can be retried", async () => {
	const fixture = ctx.modelRegistry.find("fixture", "example")!;
	// Ollama keeps only the end of an oversized prompt, so the answer loses the request hash.
	ctx.modelRegistry.find = () => ({ ...fixture, contextWindow: 4100 });
	await enable();
	append("Learn this once it fits.");
	runtime.capture(ctx, "PreCompact");
	idle = true;
	await runtime.drainIdle();
	expect(bodies).toEqual([]);
	expect(notices).toEqual([
		"Essence: context (unavailable). The prompt is larger than the model's context window; raise the model's num_ctx or contextWindow. No synthesis request was sent. Retry the range from /essence → Learning.",
	]);
	const q = new LearningQueue(dir(), profile.learningKey());
	expect(q.counts("epoch-one")).toEqual([{ state: "failed", reason: "unavailable@context", count: 1 }]);
	ctx.modelRegistry.find = () => fixture;
	await runtime.retry(ctx, saved);
	await runtime.drainIdle();
	expect(bodies).toHaveLength(1);
	expect(calls.filter(op => op === "proposal.record")).toHaveLength(1);
});

test("learning drops landscapes until the prompt fits the model's context window", async () => {
	const fixture = ctx.modelRegistry.find("fixture", "example")!;
	ctx.modelRegistry.find = () => ({ ...fixture, contextWindow: 4096 + 2000 });
	targetPadding = 2500;
	landscapeItems = ["oven", "bread", "garden"].map(name => ({ id: `landscape:${name}`, triggers: [name] }));
	await enable();
	append("The oven, the bread and the garden.");
	runtime.capture(ctx, "PreCompact");
	idle = true;
	await runtime.drainIdle();
	// The padding of two targets is over the window: only a new landscape fits.
	expect(prepareArgs.map(a => (a.targets as unknown[]).length)).toEqual([4, 3, 2, 1]);
	expect(prepareArgs.at(-1)!.targets).toEqual([{ documentId: "landscape:new" }]);
	expect(bodies).toHaveLength(1);
	expect(notices).toEqual([]);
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
	expect(calls).toEqual(["proposal.status", "browse.list", "proposal.prepare"]);
	expect(bodies).toEqual([]);
	expect(notices).toEqual(["Essence: dispatch claim (consent_changed). No synthesis request was sent."]);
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
	expect(calls).toEqual(["proposal.status", "browse.list", "proposal.prepare"]);
	expect(bodies).toHaveLength(1);
	expect(notices).toEqual([
		"Essence: proposal.record (consent_changed). The request may already have reached the provider and will not be sent again.",
	]);
	const q = new LearningQueue(dir(), profile.learningKey());
	expect(q.counts("epoch-one")).toEqual([{ state: "failed", reason: "consent_changed@proposal.record", count: 1 }]);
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

test("a rejected provider reply leaves only its reason in the queue and warning", async () => {
	await enable();
	append("Learn from this range");
	const privateText = "Provider text must not enter diagnostics";
	replyEdits = () => [privateText];
	replyVersion = 1;
	runtime.capture(ctx, "PreCompact");
	idle = true;
	await runtime.drainIdle();
	expect(calls).toEqual(["proposal.status", "browse.list", "proposal.prepare"]);
	const q = new LearningQueue(dir(), profile.learningKey());
	expect(q.counts("epoch-one")).toEqual([
		{ state: "failed", reason: "invalid_output:schema_version@provider", count: 1 },
	]);
	expect(q.list("epoch-one", "failed").map(w => w.sent)).toEqual([1]);
	expect(notices).toEqual([
		"Essence: provider (invalid_output:schema_version). The request may already have reached the provider and will not be sent again.",
	]);
	const bytes = fs.readFileSync(path.join(dir(), "essence-learning", "queue.v2.sqlite"));
	expect(bytes.includes(Buffer.from(privateText))).toBe(false);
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
	expect(calls).toEqual(["proposal.status", "browse.list", "proposal.prepare"]);
	expect(notices.at(-1)).toBe(
		"Essence: provider (provider_failure). The request may already have reached the provider and will not be sent again.",
	);
	failResponse = false;
	append("Record before the process stops");
	runtime.capture(ctx, "PreCompact");
	approvalFails = true;
	idle = true;
	await runtime.drainIdle();
	expect(calls.slice(3)).toEqual([
		"proposal.status",
		"browse.list",
		"proposal.prepare",
		"proposal.record",
		"proposal.approve",
	]);
	expect(notices.at(-1)).toBe(
		"Essence: proposal.approve (io_error). The request may already have reached the provider and will not be sent again.",
	);
	runtime.stop();
	approvalFails = false;
	await runtime.start(ctx, saved, engine);
	await runtime.menu(ctx, saved, engine);
	await runtime.drainIdle();
	expect(calls.slice(8)).toEqual(["proposal.status", "proposal.approve"]);
	expect(bodies).toHaveLength(2);
	const q = new LearningQueue(dir(), profile.learningKey());
	expect(q.counts("epoch-one")).toEqual([
		{ state: "done", reason: null, count: 1 },
		{ state: "failed", reason: "provider_failure@provider", count: 1 },
	]);
});

test.each(["rewrite", "replacement", "malformed", "branch"])(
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
		} else if (kind === "branch") {
			const fork = { ...entries.at(-1)!, id: "fork", parentId: entries[0].id };
			fs.appendFileSync(session, JSON.stringify(fork) + "\n");
		} else fs.writeFileSync(session, kind === "rewrite" ? changed : original + "{\n");
		const onDisk = fs.readFileSync(session, "utf8");
		idle = true;
		await runtime.drainIdle();
		expect(bodies).toEqual([]);
		expect(calls).toEqual([]);
		expect(notices).toEqual(["Essence: source verification (invalid_source). No synthesis request was sent."]);
		expect(fs.readFileSync(session, "utf8")).toBe(onDisk);
		const q = new LearningQueue(dir(), profile.learningKey());
		expect(q.counts("epoch-one")).toEqual([{ state: "quarantined", reason: null, count: 1 }]);
		ctx.ui.confirm = async () => {
			throw new Error("Unsafe range offered for retry");
		};
		await runtime.retry(ctx, saved);
		expect(notices.at(-1)).toBe("Essence: quarantined range could not be verified. No retry was queued.");
		expect(q.next("epoch-one")).toBeNull();
		expect(calls).toEqual([]);
		expect(bodies).toEqual([]);
	},
);

test.each(["before confirmation", "during confirmation", "during dispatch"])(
	"an unsent failed range with a journal rewrite %s is not sent",
	async when => {
		const peek = ctx.modelRegistry.peekApiKeyWithBinding;
		ctx.modelRegistry.peekApiKeyWithBinding = async () => {
			throw new Error(`Could not resolve private fixture credential at ${session}`);
		};
		await enable();
		append("Original authorized text");
		runtime.capture(ctx, "PreCompact");
		idle = true;
		await runtime.drainIdle();
		expect(notices).toEqual([
			"Essence: credential (unavailable). No synthesis request was sent. Retry the range from /essence → Learning.",
		]);
		const q = new LearningQueue(dir(), profile.learningKey());
		expect(q.counts("epoch-one")).toEqual([{ state: "failed", reason: "unavailable@credential", count: 1 }]);
		ctx.modelRegistry.peekApiKeyWithBinding = peek;
		idle = false;
		const rewrite = () => {
			fs.writeFileSync(session, fs.readFileSync(session, "utf8").replace("Original authorized text", "Changed"));
		};
		let confirmed = false;
		ctx.ui.confirm = async (_title, description) => {
			confirmed = true;
			expect(description).toContain("Destination: fixture/example. This range was not sent.");
			if (when === "during confirmation") rewrite();
			return true;
		};
		if (when === "before confirmation") rewrite();
		if (when === "during dispatch") onPrepare = rewrite;
		await runtime.retry(ctx, saved);
		expect(confirmed).toBe(when !== "before confirmation");
		idle = true;
		await runtime.drainIdle();
		if (when === "during dispatch") {
			expect(calls).toEqual(["proposal.status", "proposal.status", "browse.list", "proposal.prepare"]);
			expect(notices.at(-1)).toBe(
				"Essence: dispatch re-verification (invalid_source). No synthesis request was sent.",
			);
			expect(q.counts("epoch-one")).toEqual([{ state: "quarantined", reason: null, count: 1 }]);
		} else {
			expect(calls).toEqual(["proposal.status"]);
			expect(notices.at(-1)).toBe("Essence: failed range could not be verified. No retry was queued.");
			expect(q.counts("epoch-one")).toEqual([{ state: "failed", reason: "unavailable@credential", count: 1 }]);
		}
		expect(bodies).toEqual([]);
	},
);

test("recording failure reports the companion code but not private details", async () => {
	await enable();
	append("A synthetic learning turn");
	runtime.capture(ctx, "PreCompact");
	recordReply = () => ({ ok: false, error: { code: "io_error", message: `Cannot write ${session}` } });
	idle = true;
	await runtime.drainIdle();
	expect(bodies).toHaveLength(1);
	expect(notices).toEqual([
		"Essence: proposal.record (io_error). The request may already have reached the provider and will not be sent again.",
	]);
	const q = new LearningQueue(dir(), profile.learningKey());
	expect(q.list("epoch-one", "failed").map(w => w.sent)).toEqual([1]);
});

/** Simulate an older build quarantining a sealed, unsent row after a prior manual retry. */
test("the Learning menu and Retry name a pause, and read as before without one", async () => {
	await enable();
	append("Range to retry.");
	runtime.capture(ctx, "PreCompact");
	const q = new LearningQueue(dir(), profile.learningKey());
	q.finish(q.next("epoch-one")!, "ready", "unavailable");
	const titles: string[] = [];
	let action = "Pause";
	let onSelect: (() => void) | undefined;
	Object.assign(ctx.ui, {
		select: async (title: string, choices: string[]) => {
			titles.push(title);
			if (title.startsWith("Learning:")) return action;
			onSelect?.();
			return choices[0];
		},
	});
	const menu = (next: string) => {
		action = next;
		return runtime.menu(ctx, saved, engine);
	};
	const pausedText = "Learning is paused. Choose /essence → Learning → Resume first. No retry was queued.";
	await menu("Pause");
	await menu("Retry failed or interrupted range");
	// Retry stops before it offers a range.
	expect(titles).toEqual(["Learning: failed (unavailable): 1", "Learning: paused · failed (unavailable): 1"]);
	expect(notices).toEqual([pausedText]);
	await menu("Resume");
	// Paused in another session while the list is open.
	onSelect = () => q.pause("epoch-one", true);
	await menu("Retry failed or interrupted range");
	expect(titles.at(-2)).toBe("Learning: failed (unavailable): 1");
	expect(notices).toEqual([pausedText, pausedText]);
	q.pause("epoch-one", false);
	onSelect = () => q.cancel("epoch-one");
	await menu("Retry failed or interrupted range");
	expect(notices.at(-1)).toBe("The range or consent changed. No retry was queued.");
});
test("a new learning consent says once that learning is still paused, and nothing when it is not", async () => {
	await enable();
	const q = new LearningQueue(dir(), profile.learningKey());
	const menu = async (action: string) => {
		answer({ "Learning:": action, "Which provider and model": "fixture/example", "What happens": "Review first" });
		await runtime.menu(ctx, profile.read() as Extract<Consent, { mode: "fresh" }>, engine);
	};
	const pausedText = "Learning is still paused. /essence → Learning → Resume turns it on.";
	await menu("Change learning consent");
	expect(notices).toEqual([]);
	await menu("Pause");
	await menu("Change learning consent");
	expect(notices).toEqual([pausedText]);
	await menu("Turn learning off");
	await menu("Enable learning");
	expect(notices).toEqual([pausedText, pausedText]);
	const now = profile.read();
	if (now?.mode !== "fresh" || !now.learning) throw new Error("learning is off");
	await menu("Resume");
	expect(q.active(now.learning.revision)).toBeTrue();
});
function legacyQuarantine(q: LearningQueue) {
	runtime.capture(ctx, "PreCompact");
	q.finish(q.next("epoch-one")!, "ready", "unavailable");
	q.retry(q.list("epoch-one", "failed")[0]);
	q.finish(q.next("epoch-one")!, "ready", "invalid_source");
}

test("a legacy unsent quarantine is recovered only after the verified destination is confirmed", async () => {
	await enable();
	const entry = {
		type: "message",
		id: "tool-turn",
		timestamp: header.timestamp,
		parentId: entries.at(-1)?.id ?? null,
		message: {
			role: "assistant",
			timestamp: 0,
			stopReason: "toolUse",
			content: [
				{ type: "text", text: "Private intermediate prose." },
				{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "status token=synthetic-test-token" } },
			],
		},
	} as unknown as SessionEntry;
	fs.appendFileSync(session, JSON.stringify(entry) + "\n");
	entries.push(entry);
	const q = new LearningQueue(dir(), profile.learningKey());
	legacyQuarantine(q);
	idle = true;
	await runtime.drainIdle();
	expect(calls).toEqual([]);
	idle = false;
	let confirmed = false;
	ctx.ui.confirm = async (title, description) => {
		expect(title).toMatch(/^Retry verified range #\d+\?$/);
		expect(description).toContain("Destination: fixture/example. This range was not sent.");
		return confirmed;
	};
	await runtime.menu(ctx, saved, engine);
	expect(q.next("epoch-one")).toBeNull();
	confirmed = true;
	await runtime.menu(ctx, saved, engine);
	expect(notices.at(-1)).toBe("Range queued for retry when learning is active.");
	expect(calls).toEqual([]);
	expect(bodies).toEqual([]);
	idle = true;
	await runtime.drainIdle();
	expect(calls).toEqual(["proposal.status", "browse.list", "proposal.prepare", "proposal.record"]);
	expect(bodies).toHaveLength(1);
	expect(prepareArgs[0].messages).toEqual([{ role: "assistant", text: "[tool] bash: status [redacted]" }]);
	expect(bodies[0]).not.toContain("synthetic-test-token");
	expect(bodies[0]).not.toContain("Private intermediate prose");
});

test.each(["journal", "cancellation", "consent"] as const)(
	"changing %s while confirming a verified quarantine does not requeue it",
	async changed => {
		await enable();
		append("Queued but quarantined");
		const q = new LearningQueue(dir(), profile.learningKey());
		legacyQuarantine(q);
		ctx.ui.confirm = async () => {
			if (changed === "journal")
				fs.writeFileSync(session, fs.readFileSync(session, "utf8").replace("Queued but quarantined", "Changed"));
			else if (changed === "cancellation") new LearningQueue(dir(), profile.learningKey()).cancel("epoch-one");
			else await profile.save(saved, { mode: "off" });
			return true;
		};
		await runtime.retry(ctx, saved);
		expect(notices.at(-1)).toContain("No retry was queued.");
		idle = true;
		await runtime.drainIdle();
		expect(q.next("epoch-one")).toBeNull();
		expect(calls).toEqual([]);
		expect(bodies).toEqual([]);
	},
);

test("verified quarantine recovery still rechecks the proof at the dispatch boundary", async () => {
	await enable();
	append("Original authorized text");
	const q = new LearningQueue(dir(), profile.learningKey());
	legacyQuarantine(q);
	await runtime.retry(ctx, saved);
	onPrepare = () =>
		fs.writeFileSync(session, fs.readFileSync(session, "utf8").replace("Original authorized text", "Changed"));
	idle = true;
	await runtime.drainIdle();
	expect(calls).toEqual(["proposal.status", "browse.list", "proposal.prepare"]);
	expect(bodies).toEqual([]);
	expect(notices.at(-1)).toBe("Essence: dispatch re-verification (invalid_source). No synthesis request was sent.");
	expect(q.next("epoch-one")).toBeNull();
	expect(q.counts("epoch-one")).toEqual([{ state: "quarantined", reason: null, count: 1 }]);
});

test("a learning consent that names hooks an older import linked stays valid once they are gone", () => {
	const gone = new LearningOwners();
	const token = gone.declare("PreCompact", "linked/1", "linked")!;
	const old = { owners: gone.auto() } as LearningGrant;
	expect(Object.keys(old.owners)).toEqual([token]);
	expect(owners.matches(old)).toBeTrue();
	owners.declare("SessionEnd", "undeclared/1", "new hook");
	expect(owners.matches(old)).toBeFalse();
});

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
	"the real companion and selected provider preserve NEL in only the new range and approve it automatically",
	async () => {
		let preparedPrompt: string | undefined;
		const client = new EssenceClient(async request => {
			const child = Bun.spawn(["/usr/bin/python3", "-I", "-S", "-B", companion!], {
				cwd: root,
				env: { LC_ALL: "C" },
				stdin: new Blob([JSON.stringify(request)]),
				stdout: "pipe",
				stderr: "ignore",
			});
			const output = await new Response(child.stdout).json();
			if (request.op === "proposal.prepare" && output.ok) preparedPrompt = output.result.prompt;
			expect(await child.exited).toBe(0);
			return output;
		});
		const store = path.join(dir(), "native-store");
		await client.create(store, "personal");
		fs.mkdirSync(path.join(store, "landscapes"), { mode: 0o700, recursive: true });
		const page = path.join(store, "landscapes", "summaries.md");
		const today = new Date().toISOString().slice(0, 10);
		fs.writeFileSync(
			page,
			`# Summaries\n\nLast updated: ${today}\nTriggers: summaries\n\n## Now\n\n- One page each.\n`,
			{ mode: 0o600 },
		);
		const portrait = fs.readFileSync(path.join(store, "portrait.md"), "utf8");
		if (!saved.learning) throw new Error("missing fixture grant");
		const ino = fs.statSync(store, { bigint: true });
		saved = {
			...saved,
			path: store,
			learning: { ...saved.learning, storeId: `${ino.dev}:${ino.ino}`, policy: "automatic" },
		};
		runtime = new LearningRuntime(profile, client, owners);
		await profile.save(profile.read(), saved);
		const described = await client.describe();
		replyEdits = prompt => {
			const target = prompt.targets.find(t => t.documentId === "landscape:summaries")!;
			return [
				{
					documentId: target.documentId,
					baseHash: target.baseHash,
					append: "Prefers short summaries.",
					reason: "The person requested this.",
				},
			];
		};
		await runtime.start(ctx, saved, described);
		const text = "I prefer short summaries.\u0085Please keep them brief.";
		append(text);
		runtime.capture(ctx, "SessionEnd");
		let preview: string | undefined;
		ctx.ui.select = async () => "Preview next range";
		ctx.ui.editor = async (title, body) => {
			expect(title).toContain(`${server.url.origin}/v1/chat/completions`);
			preview = body;
			return undefined;
		};
		await runtime.menu(ctx, saved, described);
		expect(bodies).toEqual([]);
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
		expect(notices).toEqual([]);
		expect(await client.request("proposal.status", { path: store, source })).toMatchObject({ status: "approved" });
		expect(fs.readFileSync(page, "utf8")).toContain("Prefers short summaries.");
		expect(fs.readFileSync(path.join(store, "portrait.md"), "utf8")).toBe(portrait);
		expect(bodies).toHaveLength(1);
		expect(bodies[0]).toBe(preview);
		const request = JSON.parse(bodies[0]);
		expect(request.model).toBe("example");
		const prompt = request.messages.at(-1).content;
		expect(preparedPrompt).toContain("\u0085");
		expect(prompt).toContain("\\u0085");
		expect(JSON.parse(prompt).messages).toEqual([{ role: "user", text }]);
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
test("selecting ChatGPT for chat does not enable learning or inspect a login", async () => {
	const fresh = profile.read()!;
	Object.assign(ctx, {
		model: {
			...ctx.modelRegistry.find("fixture", "example"),
			provider: "openai-codex",
			api: "openai-codex-responses",
			baseUrl: "https://chatgpt.com/backend-api",
		},
	});
	const peek = spyOn(ctx.modelRegistry, "peekApiKeyWithBinding");
	expect(await runtime.enableAutomatic(ctx, fresh, engine)).toBe(fresh);
	expect(peek).not.toHaveBeenCalled();
	expect(profile.read()).toEqual(fresh);
	peek.mockRestore();
});
test("ChatGPT discloses the separate send-time device check before granting learning and checks the journal after the final login peek", async () => {
	const fresh = profile.read()!;
	const model = getBundledModel("openai-codex", "gpt-6.3-astra")!;
	const codexAccountId = "fixture";
	const apiKey = `fixture.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: codexAccountId } })).toString("base64url")}.test`;
	Object.assign(ctx.modelRegistry, {
		getAvailable: () => [model],
		find: () => model,
		peekApiKeyWithBinding: async () => ({ apiKey, codexAccountId }),
		getApiKey: async () => {
			throw new Error("must not resolve dispatch auth during consent");
		},
	});
	answer({ "Which provider and model": `openai-codex/${model.id}`, "What happens": "Review first" });
	const confirms: string[] = [];
	ctx.ui.confirm = async (_title, message) => {
		confirms.push(message);
		return confirms.length === 2;
	};
	const original = process.env.NO_PROXY;
	process.env.NO_PROXY = "chatgpt.com";
	const install = spyOn(utils, "getInstallId").mockReturnValue("00000000-0000-4000-8000-000000000001");
	const proof = spyOn(attestation, "getCodexAttestationHeader").mockResolvedValue(undefined);
	const post = spyOn(https, "request").mockImplementation(() => {
		throw new Error("unexpected POST");
	});
	const network = spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected network"));
	try {
		expect(await runtime.enable(ctx, fresh, engine)).toBeUndefined();
		expect(profile.read()).toEqual(fresh);
		const consent = await runtime.enable(ctx, fresh, engine);
		expect(consent).toMatchObject({ learning: { provider: model.provider, id: model.id, policy: "review" } });
		if (consent?.mode !== "fresh" || !consent.learning || !consent.learning.route)
			throw new Error("missing approved route");
		const nextRange = await runSynthesis(
			model,
			{ apiKey, codexAccountId },
			{
				provider: model.provider,
				model: model.id,
				origin: new URL(model.baseUrl).origin,
				system: "Synthetic review",
				prompt: JSON.stringify({ requestHash: "b".repeat(32), excerpt: "another range" }),
				signal: AbortSignal.timeout(5000),
				route: consent.learning.route,
			},
		);
		expect(nextRange).toMatchObject({ kind: "preview", payload: { route: consent.learning.route } });
		expect(proof).not.toHaveBeenCalled();
		expect(network).not.toHaveBeenCalled();
		expect(confirms).toHaveLength(2);
		expect(confirms[0]).toContain("Only when sending");
		expect(confirms[0]).toContain("separate device check");
		expect(confirms[0]).not.toContain(apiKey);
		// DeviceCheck runs between the two admissions. Change the journal *during* the
		// final login peek; even this last asynchronous boundary must precede verification.
		let checkedDevice = false,
			changed = false;
		proof.mockImplementation(async () => {
			checkedDevice = true;
			return "synthetic";
		});
		ctx.modelRegistry.peekApiKeyWithBinding = async () => {
			if (checkedDevice && !changed) {
				await Promise.resolve();
				const text = fs.readFileSync(session, "utf8");
				fs.writeFileSync(session, text.replace("Original journal line", "Replaced journal line"));
				changed = true;
			}
			return { apiKey, codexAccountId };
		};
		await runtime.start(ctx, consent, engine);
		append("Original journal line");
		runtime.capture(ctx, "SessionEnd");
		idle = true;
		await runtime.drainIdle();
		expect(changed).toBe(true);
		expect(new LearningQueue(dir(), profile.learningKey()).counts(consent.learning.revision)).toEqual([
			{ state: "quarantined", reason: null, count: 1 },
		]);
		expect(post).not.toHaveBeenCalled();
	} finally {
		post.mockRestore();
		install.mockRestore();
		proof.mockRestore();
		network.mockRestore();
		if (original === undefined) delete process.env.NO_PROXY;
		else process.env.NO_PROXY = original;
	}
});
test("a command-backed key on a LAN model turns learning on, with a note that the slice is unencrypted", async () => {
	const fresh = profile.read()!;
	const lan = { ...ctx.modelRegistry.find("fixture", "example")!, baseUrl: "http://192.168.6.56:11434/v1" };
	Object.assign(ctx, { model: lan });
	Object.assign(ctx.modelRegistry, {
		peekApiKeyWithBinding: async () => ({ apiKey: "door-minted", commandKey: true }),
	});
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
		"Essence: no provider can receive learning. Rejected: anthropic (custom headers or authHeader), ollama (plain http to a non-LAN host), openai-codex (not the built-in ChatGPT route). Next: fix a reason above, or add a provider learning accepts, such as a LAN Ollama provider (http://192.168.x.x:11434) or an https provider with an API key, then enable learning again.",
	]);
});
test("keep learning with a carried grant asks nothing", async () => {
	answer({});
	expect(await learnAfterBind(ctx, saved, engine, runtime)).toBe(saved);
	expect(notices).toEqual([]);
});

test("learning targets only the landscapes whose triggers appear and a new one, never the portrait", async () => {
	landscapeItems = [
		{ id: "landscape:oven", kind: "landscape", title: "Oven", triggers: ["oven", "bake"] },
		{ id: "landscape:garden", kind: "landscape", title: "Garden", triggers: ["garden"] },
		{ id: "landscape:bread", kind: "landscape", title: "Bread", triggers: ["rye"] },
	];
	await enable();
	append("The oven runs hot when we bake rye.");
	runtime.capture(ctx, "PreCompact");
	idle = true;
	await runtime.drainIdle();
	expect(notices).toEqual([]);
	expect(calls).toEqual(["proposal.status", "browse.list", "proposal.prepare", "proposal.record"]);
	const targets = [
		{ documentId: "landscape:oven" },
		{ documentId: "landscape:bread" },
		{ documentId: "landscape:new" },
	];
	expect(prepareArgs).toEqual([expect.objectContaining({ schemaVersion: 2, targets })]);
	expect(recordArgs).toEqual([expect.objectContaining({ schemaVersion: 2, targets })]);
});
test("learning drops targets until the prompt fits, and records with the targets that were prepared", async () => {
	landscapeItems = [
		{ id: "landscape:oven", triggers: ["oven", "bake"] },
		{ id: "landscape:bread", triggers: ["rye"] },
	];
	fitsTargets = 2;
	await enable();
	append("The oven bakes rye.");
	runtime.capture(ctx, "PreCompact");
	idle = true;
	await runtime.drainIdle();
	expect(prepareArgs.map(a => (a.targets as unknown[]).length)).toEqual([3, 2]);
	expect(recordArgs[0]!.targets).toEqual([{ documentId: "landscape:oven" }, { documentId: "landscape:new" }]);
	expect(notices).toEqual([]);
});
test("when not even a new landscape fits, the range ends unsent, once, and the next range still learns", async () => {
	fitsTargets = 0;
	await enable();
	append("Too much to send.");
	runtime.capture(ctx, "PreCompact");
	idle = true;
	await runtime.drainIdle();
	await runtime.drainIdle();
	expect(prepareArgs.map(a => a.targets)).toEqual([[{ documentId: "landscape:new" }]]);
	expect(bodies).toEqual([]);
	expect(notices).toEqual([
		"Essence: proposal.prepare (invalid_request). No synthesis request was sent. Retry the range from /essence → Learning.",
	]);
	fitsTargets = Infinity;
	append("This one fits.");
	runtime.capture(ctx, "PreCompact");
	await runtime.drainIdle();
	expect(bodies).toHaveLength(1);
	expect(notices).toHaveLength(1);
});
test("with a companion below synthesis 3 learning does not run and says why", async () => {
	const older = { ...engine, capabilities: { ...engine.capabilities, synthesis: 2 } };
	const reason = expect.stringContaining("learning does not run. It needs a writable native store and a newer");
	const bound = profile.read()!;
	Object.assign(ctx, { model: ctx.modelRegistry.find("fixture", "example") });
	expect(await runtime.enableAutomatic(ctx, bound, older)).toBe(bound);
	expect(await runtime.enable(ctx, bound, older)).toBeUndefined();
	expect(notices).toEqual([reason]);
	await profile.save(bound, saved);
	await runtime.start(ctx, saved, older);
	append("The oven runs hot.");
	runtime.capture(ctx, "PreCompact");
	idle = true;
	await runtime.drainIdle();
	expect(notices).toEqual([reason, reason]);
	expect(calls).toEqual([]);
	expect(bodies).toEqual([]);
	expect(fs.existsSync(path.join(dir(), "essence-learning"))).toBeFalse();
});
const engineFacts = { ...engine, capabilities: { ...engine.capabilities, facts: 1 } };
test("with Essence 3.11.0, a range of waiting facts is not approved", async () => {
	recordReply = () => ({
		ok: true,
		result: { proposalId: "p", status: "pending", held: true, facts: [{ label: "ambiguous", held: true }] },
	});
	const automatic: Consent = { ...saved, learning: { ...(saved.learning as LearningGrant), policy: "automatic" } };
	await profile.save(profile.read(), automatic);
	await runtime.start(ctx, automatic, engineFacts);
	append("The deploy key lives in vault Orchard.");
	append("Maybe the demo moves to Tuesday.");
	runtime.capture(ctx, "PreCompact");
	idle = true;
	await runtime.drainIdle();
	expect(notices).toEqual([]);
	expect(prepareArgs[0]!.facts).toBeTrue();
	expect(recordArgs[0]!.messages).toEqual(prepareArgs[0]!.messages);
	// The range's only fact is ambiguous: it waits for review even with automatic learning.
	expect(calls).not.toContain("proposal.approve");
});
test("an older companion gets no facts run", async () => {
	await enable();
	append("The deploy key lives in vault Orchard.");
	runtime.capture(ctx, "PreCompact");
	idle = true;
	await runtime.drainIdle();
	expect(prepareArgs[0]!.facts).toBeUndefined();
	expect(recordArgs[0]!.messages).toBeUndefined();
});
test("a chosen action-rules landscape is no target of its own, and unclear lessons go to the agent", async () => {
	landscapeItems = [
		{ id: "landscape:oven", triggers: ["oven"] },
		{ id: "landscape:rules", triggers: ["manners"] },
		{ id: "landscape:money", triggers: ["bill"] },
	];
	const lesson = { documentId: "landscape:oven", text: "Wanted a long answer today." };
	recordReply = () => ({ ok: true, result: { proposalId: "p", status: "pending", ask: [lesson] } });
	const filed = { ...saved, context: { landscape: "landscape:rules" } };
	await profile.save(profile.read(), filed);
	await runtime.start(ctx, filed, {
		...engineFacts,
		capabilities: { ...engineFacts.capabilities, cards: 1 },
	});
	append("The oven is fixed. Give me the long version.");
	runtime.capture(ctx, "PreCompact");
	idle = true;
	await runtime.drainIdle();
	expect(notices).toEqual([]);
	expect(prepareArgs[0]).toMatchObject({ facts: true, cards: true });
	expect(prepareArgs[0]!.targets).toEqual([{ documentId: "landscape:oven" }, { documentId: "landscape:new" }]);
	expect(recordArgs[0]!.targets).toEqual(prepareArgs[0]!.targets);
	expect(asked).toEqual([{ ask: [lesson] }]);
	// Its own triggers still make it an ordinary target.
	append("Mind your manners.");
	runtime.capture(ctx, "PreCompact");
	await runtime.drainIdle();
	expect(prepareArgs.at(-1)!.targets).toEqual([{ documentId: "landscape:rules" }, { documentId: "landscape:new" }]);
	for (const args of [...prepareArgs, ...recordArgs]) expect(args).not.toHaveProperty("actionLandscape");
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
	await enable();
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
		await enable();
		for (const text of ["One.", "Two.", "Three."]) {
			append(text);
			runtime.capture(ctx, "PreCompact");
			idle = true;
			await runtime.drainIdle();
		}
	} finally {
		off();
	}
	const line =
		"Essence: proposal.record (refused). The proposal was refused: scan: added text looks planted (new-host). The request may already have reached the provider and will not be sent again.";
	expect(notices).toEqual(Array(3).fill(line));
	expect(notes).toEqual([`${line} (2 learning ranges in a row failed)`]);
});

test.skipIf(!companion)("learning with the real companion updates a landscape whose trigger appears", async () => {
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
	if (!saved.learning) throw new Error("missing fixture grant");
	const ino = fs.statSync(store, { bigint: true });
	saved = { ...saved, path: store, learning: { ...saved.learning, storeId: `${ino.dev}:${ino.ino}` } };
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
	// A companion with cards writes the date and time on the new line.
	expect(fs.readFileSync(path.join(store, "landscapes", "oven.md"), "utf8")).toMatch(
		/\n- (?:\d{4}-\d\d-\d\d \d\d:\d\d )?The oven runs hot \(record\)\.\n$/,
	);
});

test.each(["on", "paused", "review", "off", "older Essence", "resumed chat"])(
	"a new chat sorts the scrapbook only while learning applies changes by itself: %s",
	async state => {
		const fact = "The oven runs hot.";
		let page = "# Oven\n\n## Now\n\n- The oven is in the kitchen.\n";
		let notes = [{ id: "n", sessionId: "finished", time: "", text: fact }];
		const ops: Operation[] = [];
		const client = new EssenceClient(async ({ id, op, args }) => {
			ops.push(op);
			const results: Partial<Record<Operation, () => unknown>> = {
				"browse.list": () => ({
					items: args.kind === "landscape" ? [{ id: "landscape:oven", title: "Oven", triggers: ["oven"] }] : [],
					nextCursor: null,
				}),
				"browse.read": () => ({ id: args.id, text: page, baseHash: "a".repeat(64), nextCursor: null }),
				"scrapbook.list": () => ({ items: notes, nextCursor: null }),
				"memory.save": () => {
					const { old, new: added } = args.replace as { old: string; new: string };
					page = page.replace(old, added);
					return { id: args.id, transactionId: "t" };
				},
				"scrapbook.remove": () => {
					notes = [];
					return { removed: 1 };
				},
			};
			return { v: 1, id, ok: true, result: results[op]!() };
		});
		const able = { ...engine, capabilities: { ...engine.capabilities, memorySave: 1, scrapbook: 1 } };
		if (!saved.learning) throw new Error("missing fixture grant");
		saved = {
			...saved,
			learning: state === "off" ? false : { ...saved.learning, policy: state === "review" ? "review" : "automatic" },
		};
		await profile.save(profile.read(), saved);
		if (state === "paused") {
			const queue = new LearningQueue(dir(), profile.learningKey());
			queue.bind("epoch-one");
			queue.pause("epoch-one", true);
		}
		if (state !== "resumed chat") entries = [];
		const chat = new OpenChat();
		chat.hold(profile, "finished", true);
		chat.release();
		replyEdits = () => [
			{
				note: 1,
				id: "landscape:oven",
				old: "- The oven is in the kitchen.",
				new: `- The oven is in the kitchen.\n- ${fact}`,
				reason: "It is about the oven.",
			},
		];
		// The check for rules only asks a model whose address Trailcam can verify.
		Object.assign(ctx, { model: { ...ctx.modelRegistry.getAvailable()[0], provider: "ollama" } });
		Object.assign(ctx.modelRegistry, { resolver: () => "fixture" });
		const guard = spyOn(ai, "completeSimple").mockResolvedValue({
			role: "assistant",
			content: [{ type: "text", text: "no" }],
			stopReason: "stop",
		} as ai.AssistantMessage);
		try {
			runtime = new LearningRuntime(profile, client, owners);
			await runtime.start(ctx, saved, state === "older Essence" ? engine : able);
			await runtime.sorting;
		} finally {
			guard.mockRestore();
		}
		if (state === "on") {
			expect(page).toContain(fact);
			expect(notes).toEqual([]);
			expect(notices).toEqual([expect.stringContaining("landscape:oven")]);
		} else {
			expect(ops).toEqual([]);
			expect(bodies).toEqual([]);
			expect(notices).toEqual([]);
		}
	},
);
