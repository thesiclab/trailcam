import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildModel } from "@thesiclab/trailcam-catalog/build";
import { cfgOffline } from "../../src/config/auxiliary-model-policy";
import { Settings } from "../../src/config/settings";
import {
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionUIDialogOptions,
	type SendMessageHandler,
} from "../../src/extensibility/extensions/types";
import type { SessionStopEvent } from "../../src/extensibility/shared-events";
import { getPrivateChatReference } from "../../src/session/private-chat-reference";
import type { SessionEntry } from "../../src/session/session-entries";
import { importedMemory } from "../../src/trailcam/claude-import/memory";
import { EssenceClient } from "../../src/trailcam/essence/client";
import { EssenceProfile } from "../../src/trailcam/essence/consent";
import type { ScrapbookNote } from "../../src/trailcam/essence/content";
import { identityDraft, questions } from "../../src/trailcam/essence/interview";
import { hookScripts, LearningOwners } from "../../src/trailcam/essence/learning-owners";
import * as provider from "../../src/trailcam/essence/learning-provider";
import { LearningQueue } from "../../src/trailcam/essence/learning-queue";
import { essenceOnNotice, nativeEssenceExtension } from "../../src/trailcam/essence/native";
import { OpenChat } from "../../src/trailcam/essence/scrapbook";
import {
	cfgEssenceNudgeAgainKb,
	cfgEssenceNudgeFirstKb,
	cfgEssencePageModel,
	cfgEssenceReread,
	cfgEssenceTimeStamp,
	cfgEssenceTimeZone,
} from "../../src/trailcam/essence/settings";
import { hooksMadeStore } from "./fixtures/hooks-made-store";
import { companion, realCompanion } from "./fixtures/real-companion";

/** One scripted answer for a select, input or editor; a function gets the editor's prefill. */
type Reply = string | undefined | ((prefill: string) => string | undefined);

const model = {
	provider: "openai-codex",
	api: "openai-codex-responses",
	id: "chat",
	baseUrl: "http://127.0.0.1:1/v1",
} as unknown as NonNullable<ExtensionContext["model"]>;
const portrait = "## Essence Portrait\n\n### 1. IDENTITY\n\n<!-- Who the agent is. -->\n\n### 2. COMMUNICATION\n";
const hash = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
/** Ollama set through /login, as discovery reports gpt-oss:20b. */
const ollama = {
	provider: "ollama",
	api: "openai-responses",
	id: "gpt-oss:20b",
	baseUrl: "http://192.168.6.50:11434/v1",
	contextWindow: 131_072,
} as unknown as NonNullable<ExtensionContext["model"]>;
let temp: string, home: string, cwd: string;
beforeEach(() => {
	temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "trailcam-defaults-")));
	home = path.join(temp, "home");
	cwd = path.join(temp, "workspace");
	fs.mkdirSync(home, { mode: 0o700 });
	fs.mkdirSync(cwd, { mode: 0o700 });
});
afterEach(() => fs.rmSync(temp, { recursive: true, force: true }));

function harness(
	options: {
		companion?: boolean;
		/** Send every request to the real companion instead of the fake one. */
		real?: boolean;
		/** Runs before each load of chat memory; a throw makes that load fail. */
		load?: () => void;
		check?: boolean;
		learning?: boolean;
		sessionId?: string;
		scrapbook?: { notes: ScrapbookNote[]; remove(ids: string[]): void };
		/** The companion ships hooks that read host facts. */
		listChecks?: () => Promise<unknown>;
		answer?: string;
		hooks?: [string, string][];
		/** The companion ranks pages for a page model, and these are the models the person has. */
		models?: ExtensionContext["model"][];
		identity?: string;
		/** The whole portrait, instead of the template with `identity`. */
		portrait?: string;
		protocol?: number;
		persistent?: boolean;
		create?: (staging: string) => Promise<void> | void;
		select?: (title: string, items: string[], selected: string) => Promise<Reply> | Reply;
		confirm?: (title: string, message: string) => boolean;
		inspect?: { kind: string; format: number; writable: boolean; migrationRequired: boolean };
	} = {},
) {
	// Taken in order by every select, input and editor; when empty, selects answer `answer`.
	const replies: Reply[] = [];
	const drafts: string[] = [];
	let stored =
		options.portrait ??
		portrait.replace("<!-- Who the agent is. -->", options.identity ?? "<!-- Who the agent is. -->");
	const ops: string[] = [];
	const client = new EssenceClient(async req => {
		ops.push(req.op);
		if (options.companion === false) throw new Error("companion missing");
		if (options.real) return realCompanion(req);
		let result: unknown;
		const store = { kind: "native", format: 1, writable: true, migrationRequired: false };
		const documents = { portrait: 1, landscapes: 0, months: 0 };
		if (req.op === "describe")
			result = {
				packageVersion: "3.9.1",
				protocol: { major: options.protocol ?? 1, minor: 0 },
				storeFormats: { read: [1], write: [1] },
				capabilities: {
					store: 1,
					context: 1,
					browse: 1,
					...(options.check && { check: 1 }),
					...(options.learning && { proposal: 1, synthesis: 3, history: 1 }),
					...(options.scrapbook && { scrapbook: 1, memorySave: 1 }),
					...(options.models && { landscapeShortlist: 1 }),
				},
			};
		else if (req.op === "store.create") {
			fs.mkdirSync(req.args.path as string, { mode: 0o700 });
			await options.create?.(req.args.path as string);
			result = { ...store, documents };
		} else if (req.op === "store.inspect") result = { ...(options.inspect ?? store), documents };
		else if (options.scrapbook && req.op === "scrapbook.list")
			result = { items: options.scrapbook.notes, nextCursor: null };
		else if (options.scrapbook && req.op === "scrapbook.remove") {
			const ids = req.args.ids as string[];
			options.scrapbook.remove(ids);
			result = { removed: ids.length };
		} else if (options.scrapbook && req.op === "browse.list") result = { items: [], nextCursor: null };
		else if (req.op === "store.undoMigration")
			result = {
				kind: "legacy",
				format: 0,
				writable: false,
				migrationRequired: true,
				documents: { portrait: 1, landscapes: 0, months: 0 },
			};
		else if (req.op === "check.list")
			result = (await options.listChecks?.()) ?? { baseHash: "a".repeat(64), rules: [] };
		else if (req.op === "browse.read")
			result = { id: "portrait", text: stored, baseHash: hash(stored), nextCursor: null };
		else if (req.op === "browse.edit") {
			if (req.args.baseHash !== hash(stored))
				return { v: 1, id: req.id, ok: false, error: { code: "conflict", message: "changed" } };
			// Like the companion: an HTML tag is not portrait text.
			if ((req.args.text as string).includes("<username>"))
				return { v: 1, id: req.id, ok: false, error: { code: "invalid_request", message: "invalid" } };
			stored = req.args.text as string;
			result = { id: "portrait", baseHash: hash(stored) };
		} else if (req.op === "context.select") {
			options.load?.();
			// Like the companion: the portrait's Identity section, flagged partial because the rest stays local.
			result = {
				items: [
					{
						id: "portrait",
						text: stored.slice(stored.indexOf("### 1.")).split("### 2.")[0],
						omitted: true,
					},
				],
				omittedIds: [],
			};
		} else throw new Error(`unexpected ${req.op}`);
		return { v: 1, id: req.id, ok: true, result };
	});
	const owners = new LearningOwners();
	for (const [event, label] of options.hooks ?? []) owners.declare(event, label, label);
	const listeners = new Map<string, Function[]>();
	const settings = Settings.isolated();
	const history: SessionEntry[] = [];
	const hidden: { message: unknown; options: unknown }[] = [];
	const sendMessage: SendMessageHandler = (message, options) => {
		hidden.push({ message, options });
	};
	let contextPercent = 0;
	let command: Function | undefined;
	const pi = {
		on: (name: string, f: Function) => listeners.set(name, [...(listeners.get(name) ?? []), f]),
		pi: { settings },
		sendMessage,
		logger: { info() {} },
		registerCommand(_name: string, options: { handler: Function }) {
			command = options.handler;
		},
		registerTool() {},
		getActiveTools: () => [],
		async setActiveTools() {},
	} as unknown as ExtensionAPI;
	let clock = 0;
	nativeEssenceExtension(cwd, true, options.persistent ?? true, client, owners, home, () => clock)(pi);
	const notices: string[] = [];
	const dialogs: string[] = [];
	const pageQuestions: { selected: string; items: string[] }[] = [];
	const shown = Promise.withResolvers<void>();
	const off = Promise.withResolvers<void>();
	const ctx = {
		agent: { kind: "main", id: "Main", name: "main", depth: 0 },
		hasUI: true,
		cwd,
		getContextUsage: () => ({ tokens: contextPercent, contextWindow: 100, percent: contextPercent }),
		mode: "tui",
		model: undefined as ExtensionContext["model"],
		isIdle: () => false,
		modelRegistry: {
			getAvailable: () => options.models ?? [],
			...(options.learning && {
				find: (provider: string, id: string) => options.models?.find(m => m?.provider === provider && m.id === id),
				peekApiKeyWithBinding: async () => ({ apiKey: "fixture" }),
			}),
		},
		ui: {
			notify: (message: string) => {
				notices.push(message);
				if (message.startsWith("Essence is off")) off.resolve();
			},
			select: async (title: string, items: string[], opts?: ExtensionUIDialogOptions) => {
				dialogs.push(title);
				if (title.includes("Which model picks the memory page"))
					pageQuestions.push({ selected: items[opts?.initialIndex ?? 0]!, items });
				shown.resolve();
				if (replies.length) return replies.shift();
				if (options.select) return options.select(title, items, items[opts?.initialIndex ?? 0]!);
				return options.answer ?? "Got it";
			},
			input: async () => replies.shift(),
			confirm: async (title: string, message: string) => options.confirm?.(title, message) ?? true,
			editor: async (_title: string, prefill: string) => {
				drafts.push(prefill);
				const reply = replies.shift();
				return typeof reply === "function" ? reply(prefill) : reply;
			},
		},
		sessionManager: {
			getSessionFile: () => path.join(temp, `${options.sessionId ?? "session"}.jsonl`),
			getSessionId: () => options.sessionId ?? "session",
			getHeader: () => ({}),
			getBranch: () => history,
			getEntries: () => [],
		},
	} as unknown as ExtensionContext;
	const fire = async (name: string, event: object = {}) => {
		const results: unknown[] = [];
		for (const f of listeners.get(name) ?? []) results.push(await f(event, ctx));
		return results;
	};
	const profile = new EssenceProfile(home, undefined, cwd);
	// session_start does not await its flow; the next prompt waits for it, so firing one settles startup.
	const start = async () => {
		await fire("session_start");
		await fire("before_agent_start", { reason: "prompt", prompt: "hello", systemPrompt: [] });
	};
	const essence = (args: string) => command!(args, ctx);
	/** A first chat model turns Essence on and the notice is answered. */
	const turnOn = async () => {
		// These tests use a store that is already there.
		fs.mkdirSync(profile.freshPath, { recursive: true, mode: 0o700 });
		ctx.model = model;
		await fire("session_start");
		await shown.promise;
		await fire("before_agent_start", { reason: "prompt", prompt: "hello", systemPrompt: [] });
	};
	return {
		ctx,
		fire,
		start,
		turnOn,
		settings,
		history,
		hidden,
		at: (ms: number) => {
			clock = ms;
		},
		usage: (percent: number) => {
			contextPercent = percent;
		},
		essence,
		ops,
		notices,
		dialogs,
		pageQuestions,
		profile,
		replies,
		drafts,
		/** The portrait as the store now holds it. */
		portrait: () => stored,
		replacePortrait: (text: string) => {
			stored = text;
		},
		shown: shown.promise,
		off: off.promise,
	};
}

test("a pre-existing unbound portrait is preserved when the first chat model becomes available", async () => {
	const h = harness({ identity: "who I am" });
	await h.start();
	// No model yet: nothing is created, bound or announced.
	expect(fs.existsSync(path.dirname(h.profile.file))).toBe(false);
	expect(h.dialogs).toEqual([]);
	fs.mkdirSync(h.profile.freshPath, { recursive: true, mode: 0o700 });
	h.ctx.model = model;
	await h.fire("before_agent_start", { reason: "prompt", prompt: "hello", systemPrompt: [] });
	await h.shown;
	expect(h.profile.read()).toEqual({
		mode: "fresh",
		path: h.profile.freshPath,
		scope: "personal",
		learning: false,
	});
	expect(fs.statSync(h.profile.freshPath).isDirectory()).toBe(true);
	expect(h.dialogs).toEqual([essenceOnNotice(false)]);
	expect(h.ops).not.toContain("browse.edit");
	// The prompt that triggered setup already carries the memory.
	expect(getPrivateChatReference(h.ctx.sessionManager)?.read()).toContain("who I am");
	// Later sessions are quiet.
	await h.start();
	expect(h.dialogs).toHaveLength(1);
});

function stopEvent(sessionId: string, timestamp: number, signal: AbortSignal, text: string): SessionStopEvent {
	return {
		type: "session_stop",
		session_id: sessionId,
		session_file: path.join(temp, `${sessionId}.jsonl`),
		turn_id: timestamp,
		signal,
		stop_hook_active: false,
		messages: [{ role: "user", attribution: "user", timestamp, content: "Summarize the field notes." }],
		last_assistant_message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] },
	} as SessionStopEvent;
}

test("native Stop does not request a correction after shutdown but runs in a new session", async () => {
	const h = harness({ check: true });
	await h.turnOn();
	const signal = new AbortController().signal;
	const stop = (sessionId: string, timestamp: number) =>
		stopEvent(sessionId, timestamp, signal, "- **Read-only:** Contents, Metadata");
	const correction = expect.objectContaining({
		continue: true,
		caughtBy: "unsourced-settings",
	});
	const first = stop("original", 1);
	expect(await h.fire("session_stop", first)).toEqual([correction]);
	await h.fire("session_stop", { ...first, stop_hook_active: true });
	const before = h.profile.read();
	expect(before).toMatchObject({ checks: { last: { id: "unsourced-settings", outcome: "completed" } } });

	// Shutdown handlers are still draining; the stop signal has not been aborted.
	const shutdown = h.fire("session_shutdown");
	expect(await h.fire("session_stop", stop("original", 2))).toEqual([undefined]);
	await shutdown;
	expect(h.profile.read()).toEqual(before);

	const next = harness({ check: true });
	next.ctx.model = model;
	await next.start();
	const fresh = stop("new", 3);
	expect(await next.fire("session_stop", fresh)).toEqual([correction]);
	await next.fire("session_stop", { ...fresh, stop_hook_active: true });
});

test("shutdown invalidates a native check already awaiting the companion", async () => {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const h = harness({
		check: true,
		listChecks: async () => {
			started.resolve();
			await release.promise;
			return { baseHash: "a".repeat(64), rules: [{ id: "trail", reason: "Label the trail.", enabled: true }] };
		},
	});
	await h.turnOn();
	const before = h.profile.read();
	const event = stopEvent("original", 1, new AbortController().signal, "The trail is open.");
	const work = h.fire("session_stop", event);
	await Promise.race([
		started.promise,
		work.then(() => {
			throw new Error("Native check settled before listing companion rules");
		}),
	]);
	await h.fire("session_shutdown");
	release.resolve();
	expect(await work).toEqual([undefined]);
	expect(h.ops).not.toContain("check.evaluate");
	expect(h.profile.read()).toEqual(before);
});

test("startup does not block on the notice; Esc leaves it available until acknowledgement", async () => {
	const answer = Promise.withResolvers<undefined>();
	const first = harness({ select: () => answer.promise });
	fs.mkdirSync(first.profile.freshPath, { recursive: true, mode: 0o700 });
	first.ctx.model = model;
	await first.fire("session_start");
	await first.shown;
	expect(first.profile.read()?.mode).toBe("fresh");
	const prompt = first.fire("before_agent_start", { reason: "prompt", prompt: "hello", systemPrompt: [] });
	answer.resolve(undefined);
	await prompt;
	const next = harness();
	next.ctx.model = model;
	await next.start();
	expect(next.dialogs).toEqual([essenceOnNotice(false)]);
	const later = harness();
	later.ctx.model = model;
	await later.start();
	expect(later.dialogs).toEqual([]);
});

test("a provider request cannot read the portrait while the notice still offers Off", async () => {
	const answer = Promise.withResolvers<string>();
	const h = harness({ select: () => answer.promise, identity: "Private portrait contents." });
	fs.mkdirSync(h.profile.freshPath, { recursive: true, mode: 0o700 });
	await h.profile.save(undefined, { mode: "fresh", path: h.profile.freshPath, scope: "personal", learning: false });
	h.ctx.model = ollama;
	await h.fire("session_start");
	await h.shown;
	const reference = getPrivateChatReference(h.ctx.sessionManager);
	expect(reference).toBeDefined();
	expect(reference?.read()).toBeUndefined();
	answer.resolve("Got it");
	await h.fire("before_agent_start", { reason: "prompt", prompt: "hello", systemPrompt: [] });
	expect(reference?.read()).toContain("Private portrait contents.");
});

test("the notice's off switch turns Essence off and keeps the files", async () => {
	const h = harness({ answer: "Turn Essence off" });
	h.ctx.model = model;
	fs.mkdirSync(h.profile.freshPath, { recursive: true, mode: 0o700 });
	await h.fire("session_start");
	await h.off;
	expect(h.profile.read()).toEqual({ mode: "off" });
	expect(fs.existsSync(h.profile.freshPath)).toBe(true);
	expect(h.notices.at(-1)).toContain("Essence is off");
	await h.start();
	expect(h.dialogs).toHaveLength(1);
});

const luna = { ...model, id: "gpt-5.6-luna", name: "Luna", input: ["text"] } as NonNullable<ExtensionContext["model"]>;
const haiku = {
	provider: "anthropic",
	api: "anthropic-messages",
	id: "claude-haiku-5-5",
	name: "Claude Haiku 5.5",
	baseUrl: "https://api.anthropic.com",
	input: ["text"],
} as unknown as NonNullable<ExtensionContext["model"]>;
const claude = { ...haiku, id: "claude-chat", name: "Claude" };
/** Enter on each question: the notice's first choice, and the page model `pick`. */
const answering = (pick: string | undefined) => (title: string) =>
	title.startsWith("Essence is on") ? "Got it" : pick;
const typed = async (h: ReturnType<typeof harness>, source = "interactive") => {
	await h.fire("input", { source });
	await h.fire("before_agent_start", { reason: "prompt", prompt: "hello", systemPrompt: [] });
};

test("the first start suggests the user's own-company fast role and asks once", async () => {
	const h = harness({ models: [haiku, luna], select: answering("openai-codex/gpt-5.6-luna") });
	h.settings.setModelRole("smol", "openai-codex/gpt-5.6-luna");
	await h.turnOn();
	expect(h.pageQuestions).toHaveLength(1);
	const [{ selected, items }] = h.pageQuestions as [(typeof h.pageQuestions)[0]];
	expect(selected).toBe("openai-codex/gpt-5.6-luna");
	// Only a model of another company says that messages also go there.
	expect(items.filter(item => item.includes("your messages will also go to"))).toEqual([
		"anthropic/claude-haiku-5-5: your messages will also go to Anthropic (api.anthropic.com)",
	]);
	expect(cfgEssencePageModel.get(h.settings)).toBe("openai-codex/gpt-5.6-luna");
	await h.start();
	expect(h.pageQuestions).toHaveLength(1);
});

test("another company's model is never the selected choice before the person picks it", async () => {
	const h = harness({ models: [haiku], select: answering(undefined) });
	await h.turnOn();
	expect(h.pageQuestions.map(q => q.selected)).toEqual(["Off: word ranking alone"]);
	expect(cfgEssencePageModel.isConfigured(h.settings)).toBe(false);
});

test("the person's model switch asks with their next message; an automatic one does not", async () => {
	const h = harness({ models: [haiku, luna], select: answering("openai-codex/gpt-5.6-luna") });
	await h.turnOn();
	h.ctx.model = claude;
	await typed(h);
	expect(h.pageQuestions).toHaveLength(1);

	h.ctx.model = model;
	await h.fire("model_selected");
	// A prompt nobody typed leaves the question for the next typed one.
	await typed(h, "extension");
	expect(h.pageQuestions).toHaveLength(1);
	h.ctx.model = haiku;
	await typed(h);
	await typed(h);
	expect(h.pageQuestions).toHaveLength(2);
	// The current choice stays selected, and now belongs to another company than the chat model.
	expect(h.pageQuestions[1]!.selected).toMatch(/^openai-codex\/gpt-5\.6-luna: your messages will also go to OpenAI/);
	expect(cfgEssencePageModel.get(h.settings)).toBe("openai-codex/gpt-5.6-luna");
});

// Only offline route previews: fixture credentials, synthetic companion, no idle dispatch and no page-model requests.
const learnOld = buildModel({
	api: "openai-completions",
	provider: "ollama",
	id: "old",
	name: "Old",
	baseUrl: "http://127.0.0.1:1/v1",
	input: ["text"],
	reasoning: false,
	contextWindow: 16384,
	maxTokens: 4096,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
});
const learnNew = { ...learnOld, id: "new" };
const learnSmall = { ...learnOld, id: "small", contextWindow: 4096 };
async function learningHarness(answer: "enter" | "escape" | "alternative" | "keep", confirm = true) {
	const questions: { title: string; items: string[]; selected: string }[] = [];
	const confirmations: string[] = [];
	const h = harness({
		learning: true,
		models: [model, learnOld, learnNew, learnSmall],
		select(title, items, selected) {
			if (title.startsWith("Essence is on")) return "Got it";
			if (title.includes("Which model picks the memory page")) return "Off: word ranking alone";
			if (title.startsWith("Chat model changed")) {
				questions.push({ title, items, selected });
				if (answer === "keep") return items.find(item => item.startsWith("Keep current learning choice:"));
				return answer === "enter" ? selected : answer === "alternative" ? "ollama/new" : undefined;
			}
		},
		confirm(title, message) {
			confirmations.push(`${title}\n${message}`);
			return confirm;
		},
	});
	fs.mkdirSync(h.profile.freshPath, { recursive: true, mode: 0o700 });
	h.ctx.model = learnOld;
	await h.start();
	expect(h.profile.read()).toMatchObject({ learning: { provider: "ollama", id: "old" } });
	expect(questions).toEqual([]);
	const switchTo = async (m: typeof h.ctx.model) => {
		h.ctx.model = m;
		await h.fire("model_selected");
	};
	return { h, switchTo, questions, confirmations };
}

/** The same marker and IPC capability as a fresh slot child during extension registration. */
function replacement(options: Parameters<typeof harness>[0]) {
	const child = process.env.TRAILCAM_WORKSPACE_CHILD;
	const fresh = process.env.TRAILCAM_WORKSPACE_FRESH;
	const send = Object.getOwnPropertyDescriptor(process, "send");
	try {
		process.env.TRAILCAM_WORKSPACE_CHILD = process.env.TRAILCAM_WORKSPACE_FRESH = "1";
		Object.defineProperty(process, "send", { configurable: true, value: () => {} });
		return harness(options);
	} finally {
		if (child === undefined) delete process.env.TRAILCAM_WORKSPACE_CHILD;
		else process.env.TRAILCAM_WORKSPACE_CHILD = child;
		if (fresh === undefined) delete process.env.TRAILCAM_WORKSPACE_FRESH;
		else process.env.TRAILCAM_WORKSPACE_FRESH = fresh;
		if (send) Object.defineProperty(process, "send", send);
		else Reflect.deleteProperty(process, "send");
	}
}

test.each(["unbound", "unbound before login", "Essence off", "learning disabled", "paused", "review"])(
	"fresh startup preserves consent without sorting: %s",
	async state => {
		const profile = new EssenceProfile(home, undefined, cwd);
		fs.mkdirSync(profile.freshPath, { recursive: true, mode: 0o700 });
		const options = { learning: true, models: [learnOld] };
		let paused: (() => boolean) | undefined;
		if (state === "Essence off") await profile.save(undefined, { mode: "off" });
		if (state === "learning disabled") {
			await profile.save(undefined, { mode: "fresh", path: profile.freshPath, scope: "personal", learning: false });
		}
		if (state === "review" || state === "paused") {
			const first = harness(options);
			first.ctx.model = learnOld;
			await first.start();
			await first.fire("session_shutdown");
			const bound = profile.read();
			if (bound?.mode !== "fresh" || !bound.learning) throw new Error("Missing fixture grant");
			if (state === "review") {
				await profile.save(bound, { ...bound, learning: { ...bound.learning, policy: "review" } });
			} else {
				const queue = new LearningQueue(path.dirname(profile.file), profile.learningKey());
				const { revision } = bound.learning;
				queue.pause(revision, true);
				paused = () => queue.paused(revision);
			}
		}
		const seed = new OpenChat();
		seed.hold(profile, "closed", true);
		seed.release();
		const next = replacement({
			...options,
			sessionId: "replacement",
			scrapbook: {
				notes: [{ id: "n", sessionId: "closed", time: "", text: "Loose note." }],
				remove() {
					throw new Error("Should not sort");
				},
			},
		});
		const before = fs.existsSync(profile.file) ? fs.readFileSync(profile.file, "utf8") : undefined;
		const settingsBefore = next.settings.getGlobalSettings();
		const synthesis = spyOn(provider, "runSynthesis").mockRejectedValue(new Error("Should not synthesize"));
		try {
			if (state !== "unbound before login" && state !== "learning disabled") next.ctx.model = learnOld;
			await next.start();
			if (!next.ctx.model) {
				next.ctx.model = learnOld;
				await next.fire("model_selected");
			}
			await typed(next);
			expect(next.dialogs).toEqual([]);
			expect(synthesis).not.toHaveBeenCalled();
			expect(next.ops).not.toContain("scrapbook.list");
			expect(next.ops).not.toContain("scrapbook.remove");
			expect(fs.existsSync(profile.file) ? fs.readFileSync(profile.file, "utf8") : undefined).toBe(before);
			expect(next.settings.getGlobalSettings()).toEqual(settingsBefore);
			if (paused) expect(paused()).toBe(true);
		} finally {
			await next.fire("session_shutdown");
			synthesis.mockRestore();
		}
	},
);

test("fresh startup sorts the closed chat's scraps in the background without sending another open chat's notes", async () => {
	const options = { learning: true, models: [learnOld] };
	const old = harness({ ...options, sessionId: "departing" });
	const other = harness({ ...options, sessionId: "other" });
	// A pre-existing scrapbook, reopened by both owners at their normal session_start.
	const seed = new OpenChat();
	seed.hold(old.profile, "departing", true);
	seed.release();
	fs.mkdirSync(old.profile.freshPath, { recursive: true, mode: 0o700 });
	for (const tab of [old, other]) {
		tab.ctx.model = learnOld;
		await tab.start();
	}

	const notes = ["departing", "other", "replacement"].map(sessionId => ({
		id: sessionId,
		sessionId,
		time: "",
		text: `Temporary note of ${sessionId}.`,
	}));
	const removed = Promise.withResolvers<string[]>();
	const next = replacement({
		...options,
		sessionId: "replacement",
		scrapbook: { notes, remove: ids => removed.resolve(ids) },
	});
	const sent = Promise.withResolvers<string>();
	const answer = Promise.withResolvers<string>();
	const modelCall = spyOn(provider, "runSynthesis").mockImplementation(async (_model, _auth, request) => {
		sent.resolve(request.prompt);
		return { kind: "output", output: await answer.promise };
	});
	try {
		await old.fire("session_shutdown");
		const before = fs.readFileSync(next.profile.file, "utf8");
		const settingsBefore = next.settings.getGlobalSettings();
		next.ctx.model = learnOld;
		await next.start(); // Even the first prompt is ready before the sorter gets its answer.
		const prompt = JSON.parse(await sent.promise);
		expect(prompt.notes.map((note: { text: string }) => note.text)).toEqual(["Temporary note of departing."]);
		answer.resolve(JSON.stringify({ edits: [{ note: 1, delete: true }] }));
		expect(await removed.promise).toEqual(["departing"]);
		expect(fs.readFileSync(next.profile.file, "utf8")).toBe(before);
		expect(next.settings.getGlobalSettings()).toEqual(settingsBefore);
		expect(next.dialogs).toEqual([]);
	} finally {
		answer.resolve("{}");
		await next.fire("session_shutdown");
		await other.fire("session_shutdown");
		modelCall.mockRestore();
	}
});

test("learning offers the explicit chat model first, after the page prompt, and keeps a paused grant paused", async () => {
	const { h, switchTo, questions, confirmations } = await learningHarness("enter");
	h.replies.push("Learning", "Pause");
	await h.essence("");
	await switchTo(learnNew);
	await typed(h, "extension");
	expect(questions).toEqual([]);
	await typed(h);
	expect(questions.map(q => [q.items[0], q.selected])).toEqual([["ollama/new", "ollama/new"]]);
	expect(h.dialogs.at(-2)).toContain("Which model picks the memory page");
	expect(confirmations.at(-1)).toContain("Earlier queued ranges are held for explicit retry");
	expect(h.profile.read()).toMatchObject({ learning: { provider: "ollama", id: "new", policy: "automatic" } });
	h.replies.push("Learning", "Back");
	await h.essence("");
	expect(h.dialogs.at(-1)).toContain("paused");
	await typed(h);
	expect(questions).toHaveLength(1);
});

test.each(["keep", "escape", "decline"] as const)(
	"cancel learning model change (%s) leaves original consent intact",
	async how => {
		const { h, switchTo, questions, confirmations } = await learningHarness(how === "decline" ? "enter" : how, false);
		const before = h.profile.read();
		await switchTo(learnNew);
		await typed(h);
		expect(questions).toHaveLength(1);
		if (how === "keep") expect(questions[0]?.items).toContain("Keep current learning choice: ollama/old");
		expect(confirmations).toHaveLength(how === "decline" ? 1 : 0);
		expect(h.profile.read()).toEqual(before);
		expect(h.ctx.model).toBe(learnNew);
	},
);

test("Enter keeps the original choice when the new model cannot fit the learning probe", async () => {
	const { h, switchTo, questions, confirmations } = await learningHarness("enter");
	const before = h.profile.read();
	await switchTo(learnSmall);
	await typed(h);
	expect(questions).toEqual([
		{
			title: expect.stringContaining("not eligible"),
			items: ["Keep current learning choice: ollama/old", "ollama/old", "ollama/new"],
			selected: "Keep current learning choice: ollama/old",
		},
	]);
	expect(confirmations).toEqual([]);
	expect(h.profile.read()).toEqual(before);
	expect(h.notices.join("\n")).not.toContain("unresolved synthesis route");
});

test("an ineligible chat model offers explicit learning alternatives without preselecting another destination", async () => {
	const { h, switchTo, questions } = await learningHarness("alternative");
	await switchTo(model);
	await typed(h);
	expect(questions).toEqual([
		{
			title: expect.stringContaining("not eligible"),
			items: ["Keep current learning choice: ollama/old", "ollama/old", "ollama/new"],
			selected: "Keep current learning choice: ollama/old",
		},
	]);
	expect(h.profile.read()).toMatchObject({ learning: { id: "new" } });
});

test("learning ignores an automatic fallback, a superseded explicit switch, and switches while learning is off", async () => {
	const { h, switchTo, questions } = await learningHarness("enter");
	h.ctx.model = model;
	await typed(h);
	await switchTo(learnOld);
	h.ctx.model = learnNew;
	await typed(h);
	expect(questions).toEqual([]);
	h.replies.push("Learning", "Turn learning off");
	await h.essence("");
	await switchTo(learnOld);
	await typed(h);
	expect(questions).toEqual([]);
	expect(h.profile.read()).toMatchObject({ learning: false });
});

test("a switch in an offline session keeps the saved choice selected, so Enter does not drop it", async () => {
	const h = harness({ models: [haiku, luna], select: answering("openai-codex/gpt-5.6-luna") });
	await h.turnOn();
	cfgOffline.override(h.settings, true);
	h.ctx.model = claude;
	await h.fire("model_selected");
	await typed(h);
	expect(h.pageQuestions[1]!.selected).toStartWith("openai-codex/gpt-5.6-luna");
});

test("a model switch asks nothing while Essence is off", async () => {
	const h = harness({ models: [haiku, luna], answer: "Turn Essence off" });
	await h.turnOn();
	h.ctx.model = claude;
	await h.fire("model_selected");
	await typed(h);
	expect(h.profile.read()).toEqual({ mode: "off" });
	expect(h.pageQuestions).toEqual([]);
});

test("/essence changes the page model at any time", async () => {
	const h = harness({ models: [haiku, luna], select: answering("openai-codex/gpt-5.6-luna") });
	await h.turnOn();
	h.replies.push("Page model: which model picks the memory page", "Off: word ranking alone");
	await h.essence("");
	expect(cfgEssencePageModel.get(h.settings)).toBe("off");
});

test("without a companion nothing is set up and nothing is said", async () => {
	const h = harness({ companion: false });
	h.ctx.model = model;
	await h.start();
	expect(h.ops).toEqual(["describe"]);
	expect(fs.existsSync(path.dirname(h.profile.file))).toBe(false);
	expect(h.notices).toEqual([]);
	expect(h.dialogs).toEqual([]);
});

test.each(["", "I am a custom Identity."])("first /essence preserves the existing portrait: %p", async identity => {
	const h = harness({ identity });
	fs.mkdirSync(h.profile.freshPath, { recursive: true, mode: 0o700 });
	h.ctx.model = model;
	await h.essence("");
	expect(h.profile.read()).toMatchObject({ path: h.profile.freshPath, mode: "fresh" });
	expect(h.ops).not.toContain("store.create");
	expect(h.ops).not.toContain("browse.edit");
});

test.each(["read-only", "legacy", "empty"])("an unbound %s directory is not replaced or activated", async kind => {
	const h = harness({
		inspect: {
			kind: kind === "read-only" ? "native" : kind,
			format: kind === "legacy" ? 0 : 1,
			writable: false,
			migrationRequired: kind === "legacy",
		},
	});
	fs.mkdirSync(h.profile.freshPath, { recursive: true, mode: 0o700 });
	h.ctx.model = model;
	await h.start();
	expect(h.profile.read()).toBeUndefined();
	expect(h.ops).not.toContain("store.create");
	expect(h.ops).not.toContain("browse.edit");
});

test.each(["incompatible", "nonpersistent"])("a %s session creates no portrait or notice", async kind => {
	const h = harness(kind === "incompatible" ? { protocol: 2 } : { persistent: false });
	h.ctx.model = model;
	await h.start();
	expect(fs.existsSync(path.dirname(h.profile.file))).toBe(false);
	expect(h.dialogs).toEqual([]);
});

test.each(["a first start", "Turn Essence on"])(
	"%s keeps the starter the companion wrote and never edits it",
	async how => {
		const h = harness({
			create: store => fs.writeFileSync(path.join(store, "portrait.md"), "The companion's starter.\n"),
		});
		if (how === "Turn Essence on") {
			await h.profile.save(undefined, { mode: "off" });
			h.ctx.model = model;
			h.replies.push(how);
			await h.essence("");
		} else {
			h.ctx.model = model;
			await h.start();
		}
		expect(h.profile.read()).toMatchObject({ mode: "fresh", path: h.profile.freshPath });
		expect(fs.readFileSync(path.join(h.profile.freshPath, "portrait.md"), "utf8")).toBe("The companion's starter.\n");
		expect(h.ops).toContain("store.create");
		expect(h.ops).not.toContain("browse.edit");
		// The private folder it was made in is gone.
		expect(
			fs.readdirSync(path.dirname(h.profile.freshPath)).filter(name => name.startsWith(".essence-new-")),
		).toEqual([]);
	},
);

test("Start fresh binds the starter the companion wrote and leaves the old store as it is", async () => {
	const h = harness({
		create: store => fs.writeFileSync(path.join(store, "portrait.md"), "The companion's starter.\n"),
	});
	const old = path.join(home, "old-store");
	fs.mkdirSync(old, { mode: 0o700 });
	fs.writeFileSync(path.join(old, "portrait.md"), "My old portrait.\n");
	await h.profile.save(undefined, { mode: "fresh", path: old, scope: "personal", learning: false });
	h.ctx.model = model;
	h.replies.push("Change store", "Start fresh", "personal");
	await h.essence("");
	expect(h.profile.read()).toMatchObject({ mode: "fresh", path: h.profile.freshPath });
	expect(fs.readFileSync(path.join(h.profile.freshPath, "portrait.md"), "utf8")).toBe("The companion's starter.\n");
	expect(fs.readFileSync(path.join(old, "portrait.md"), "utf8")).toBe("My old portrait.\n");
	expect(h.ops).not.toContain("browse.edit");
});

test("a store whose creation failed halfway is never bound", async () => {
	const h = harness({
		create: () => {
			throw new Error("disk full");
		},
	});
	h.ctx.model = model;
	await h.start();
	expect(h.profile.read()).toBeUndefined();
	expect(fs.existsSync(h.profile.freshPath)).toBe(false);
});

test("a directory arriving during creation wins, even if empty; it is not adopted", async () => {
	let replacement: bigint | undefined;
	const h = harness({
		create: () => {
			fs.mkdirSync(h.profile.freshPath, { mode: 0o700 });
			replacement = fs.statSync(h.profile.freshPath, { bigint: true }).ino;
		},
	});
	await h.profile.save(undefined, { mode: "off" });
	h.ctx.model = model;
	h.replies.push("Turn Essence on");
	await h.essence("");
	expect(h.profile.read()).toEqual({ mode: "off" });
	expect(fs.statSync(h.profile.freshPath, { bigint: true }).ino).toBe(replacement!);
	expect(h.notices.at(-1)).toContain("The store changed");
	// A pre-existing path must not get a second write attempt on startup.
	await h.start();
	expect(h.ops.filter(op => op === "store.create")).toHaveLength(1);
});

test("an interrupted publish needs an explicit binding rather than adopting the competing store on relaunch", async () => {
	const h = harness();
	const root = path.dirname(h.profile.freshPath);
	fs.mkdirSync(path.join(root, ".essence-new-competing", "essence-store"), { recursive: true, mode: 0o700 });
	fs.mkdirSync(h.profile.freshPath, { mode: 0o700 });
	h.ctx.model = model;
	await h.start();
	expect(h.profile.read()).toBeUndefined();
	expect(h.ops).not.toContain("store.inspect");
	expect(h.dialogs).toEqual([]);
	h.replies.push("Cancel");
	await h.essence("");
	expect(h.dialogs.at(-1)).toContain("Essence • Choose a store");
	expect(h.profile.read()).toBeUndefined();
});

test("two sessions racing to turn Essence back on do not create or bind twice", async () => {
	const creating = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const choosing = Promise.withResolvers<void>();
	const first = harness({
		create: async () => {
			creating.resolve();
			await release.promise;
		},
	});
	const second = harness({
		select: () => {
			choosing.resolve();
			return "Turn Essence on";
		},
	});
	await first.profile.save(undefined, { mode: "off" });
	first.ctx.model = second.ctx.model = model;
	first.replies.push("Turn Essence on");
	const winner = first.essence("");
	await creating.promise;
	const contender = second.essence("");
	await choosing.promise;
	release.resolve();
	await Promise.all([winner, contender]);
	expect(first.profile.read()).toMatchObject({ mode: "fresh", path: first.profile.freshPath });
	expect(second.ops).not.toContain("store.create");
	expect(second.notices.at(-1)).toContain("Profile consent changed in another session");
});

test("a store with a stale portrait checksum file starts without a notice or note", async () => {
	const first = harness();
	await first.turnOn();
	await Bun.write(path.join(first.profile.freshPath, "portrait.md"), "The portrait on disk.\n");
	await Bun.write(path.join(first.profile.freshPath, "portrait.md.sha256"), `${"a".repeat(64)}  portrait.md\n`);
	const resumed = harness();
	resumed.ctx.model = model;
	await resumed.start();
	expect(resumed.notices.filter(message => /portrait|checksum/i.test(message))).toEqual([]);
	expect(resumed.hidden).toEqual([]);
});

test("typed prompts get hidden local and UTC time with elapsed durations from session history", async () => {
	const h = harness();
	await h.turnOn();
	cfgEssenceTimeZone.override(h.settings, "America/Denver");
	const typed = async (text: string, timestamp: number, expected: string) => {
		h.at(timestamp);
		await h.fire("input", { source: "interactive", text });
		expect(await h.fire("before_agent_start", { reason: "prompt", prompt: text, systemPrompt: [] })).toContainEqual({
			message: { customType: "essence-time-stamp", content: expected, display: false, attribution: "agent" },
		});
		h.history.push({
			type: "message",
			id: text,
			parentId: null,
			timestamp: new Date(timestamp).toISOString(),
			message: { role: "user", content: text, timestamp, attribution: "user" },
		});
	};
	await typed(
		"First",
		Date.UTC(2026, 11, 13, 19, 9),
		"[Now: Sun 2026-12-13 12:09 PM MST (19:09 UTC). First message of this session.]",
	);
	await typed(
		"Second",
		Date.UTC(2026, 11, 13, 21, 7),
		"[Now: Sun 2026-12-13 2:07 PM MST (21:07 UTC). Since the last message: 1 h 58 min. Session so far: 1 h 58 min.]",
	);
	await typed(
		"Third",
		Date.UTC(2026, 11, 13, 21, 12),
		"[Now: Sun 2026-12-13 2:12 PM MST (21:12 UTC). Since the last message: 5 min. Session so far: 2 h 3 min.]",
	);
	await typed(
		"Much later",
		Date.UTC(2026, 11, 16, 21, 12),
		"[Now: Wed 2026-12-16 2:12 PM MST (21:12 UTC). Since the last message: 3 days. Session so far: 3 days.]",
	);
	await typed(
		"Just after that",
		Date.UTC(2026, 11, 16, 21, 12, 30),
		"[Now: Wed 2026-12-16 2:12 PM MST (21:12 UTC). Since the last message: under a minute. Session so far: 3 days.]",
	);
	await h.fire("input", { source: "extension", text: "Extension" });
	expect(
		await h.fire("before_agent_start", { reason: "prompt", prompt: "Extension", systemPrompt: [] }),
	).not.toContainEqual(expect.objectContaining({ message: expect.anything() }));
	cfgEssenceTimeStamp.override(h.settings, false);
	await h.fire("input", { source: "interactive", text: "Off" });
	expect(await h.fire("before_agent_start", { reason: "prompt", prompt: "Off", systemPrompt: [] })).not.toContainEqual(
		expect.objectContaining({ message: expect.anything() }),
	);
});

test("imported memory is not reread: its own project has it as a context file, and other projects never get it", async () => {
	const h = harness();
	const agentDir = path.join(home, "agent");
	const [own, other, guide] = ["memory/MEMORY.md", "memory/other/MEMORY.md", "guide.md"].map(file =>
		path.join(agentDir, file),
	);
	for (const file of [own, other, guide]) await Bun.write(file, "text\n");
	const name = cwd.replace(/[^a-zA-Z0-9]/g, "-");
	await Bun.write(
		path.join(agentDir, "claude-code-copies.json"),
		JSON.stringify({
			version: 1,
			files: {},
			hooks: [],
			servers: {},
			approval: {},
			reread: [own, other],
			memory: { [name]: "memory", "-elsewhere": "memory/other" },
		}),
	);
	spyOn(h.settings, "getAgentDir").mockReturnValue(agentDir);
	cfgEssenceReread.override(h.settings, [own, other, guide]);
	await h.turnOn();
	expect(h.hidden.map(({ message }) => message)).toEqual([
		expect.objectContaining({ content: expect.stringContaining(guide) }),
	]);
});

/**
 * How often the index of memory imported by 3.0.1 from `source` is sent at a start: as a context file and by Essence.
 * With `project`, the upgrade's backup says that 2.x used it there.
 */
async function sentAfter301(source: string, project?: string) {
	const agentDir = path.join(home, ".trailcam/agent");
	const index = path.join(agentDir, "memory/MEMORY.md");
	const chosen = source.startsWith(path.join(home, "notes"));
	await Bun.write(index, "- index\n");
	const record = {
		version: 1,
		files: { "memory/MEMORY.md": hash("- index\n") },
		hooks: [],
		servers: {},
		approval: {},
		reread: [index],
		memory: { [source.replace(/[^a-zA-Z0-9]/g, "-")]: "memory" },
	};
	await Bun.write(path.join(agentDir, "claude-code-copies.json"), JSON.stringify(record));
	if (project) {
		const folder = path.join(agentDir, "upgrade-3.0/backup-1");
		const file = path.join(chosen ? source : path.join(home, ".claude/projects/x/memory"), "MEMORY.md");
		const old = { version: 1, projects: { [project]: { assets: [{ kind: "memory", file, name: "MEMORY.md" }] } } };
		const files = [{ file: path.join(agentDir, "claude-code-import.json"), saved: "6-import.json" }];
		await Bun.write(path.join(folder, "6-import.json"), JSON.stringify(old));
		await Bun.write(
			path.join(agentDir, "upgrade-3.0/record.json"),
			JSON.stringify({ version: 1, state: "done", folder, files }),
		);
	}
	const h = harness();
	spyOn(h.settings, "getAgentDir").mockReturnValue(agentDir);
	cfgEssenceReread.override(h.settings, [index]);
	fs.mkdirSync(h.profile.freshPath, { recursive: true, mode: 0o700 });
	h.ctx.model = model;
	await h.start();
	const context = (await importedMemory({ cwd, home, agentDir, repoRoot: null })).items.length;
	return { context, essence: h.hidden.length };
}

test("a chosen memory folder that 3.0.1 imported is still sent, once: by Essence, or as a context file in its 2.x project", async () => {
	const notes = path.join(home, "notes/my mem");
	expect(await sentAfter301(notes, cwd)).toEqual({ context: 1, essence: 0 });
	expect(await sentAfter301(notes, path.join(temp, "elsewhere"))).toEqual({ context: 0, essence: 1 });
});

test("a project's own memory that 3.0.1 imported is sent once there, and never in another project", async () => {
	const other = path.join(home, "other");
	// The same file in the project does not make its memory a chosen folder.
	await Bun.write(path.join(other, "MEMORY.md"), "- index\n");
	expect(await sentAfter301(cwd)).toEqual({ context: 1, essence: 0 });
	expect(await sentAfter301(other)).toEqual({ context: 0, essence: 0 });
	expect(await sentAfter301(cwd, cwd)).toEqual({ context: 1, essence: 0 });
	expect(await sentAfter301(other, other)).toEqual({ context: 0, essence: 0 });
});

test("reread notes arrive on startup, compaction and once per 50% crossing period", async () => {
	const h = harness();
	await Bun.write(path.join(home, "guide.md"), `${"a".repeat(5000)}\n${"b".repeat(5000)}\nEnd of file.\n`);
	cfgEssenceReread.override(h.settings, ["~/guide.md", "missing.md"]);
	await h.turnOn();
	const first = h.hidden.slice();
	expect(first).toEqual([
		{
			options: { deliverAs: "nextTurn" },
			message: {
				customType: "essence-reread",
				display: false,
				content: expect.stringContaining(
					"Only lines 1-1 of 3 are shown. Read the rest now with the read tool: ~/guide.md from line 2.",
				),
			},
		},
		{
			options: { deliverAs: "nextTurn" },
			message: {
				customType: "essence-reread",
				display: false,
				content: expect.stringContaining("The file is missing or unreadable."),
			},
		},
	]);
	const use = async (percent: number) => {
		h.usage(percent);
		await h.fire("turn_end");
	};
	await use(49);
	expect(h.hidden).toEqual(first);
	await use(50);
	await use(55);
	expect(h.hidden).toEqual([...first, ...first]);
	await h.fire("session_compact");
	expect(h.hidden).toEqual([...first, ...first, ...first]);
	await use(49);
	await use(50);
	await use(51);
	expect(h.hidden).toEqual([...first, ...first, ...first, ...first]);
	const resumed = harness();
	cfgEssenceReread.override(resumed.settings, ["~/guide.md", "missing.md"]);
	resumed.ctx.model = model;
	await resumed.start();
	expect(resumed.hidden).toEqual(first);
	const subagent = harness();
	subagent.ctx.agent.kind = "sub";
	subagent.ctx.model = model;
	cfgEssenceReread.override(subagent.settings, ["~/guide.md"]);
	await subagent.start();
	subagent.usage(75);
	await subagent.fire("turn_end");
	await subagent.fire("session_compact");
	expect(subagent.hidden).toEqual([]);
});

test("automatic owners replace only hooks the Essence companion ships, and name them", async () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "tc-owners-"));
	try {
		const shipped = path.join(home, "companion", "hooks");
		const scripts = path.join(home, ".claude", "scripts");
		fs.mkdirSync(shipped, { recursive: true });
		fs.mkdirSync(scripts, { recursive: true });
		for (const name of ["essence-check.py", "essence-synthesize.sh"])
			fs.writeFileSync(path.join(shipped, name), `shipped ${name}\n`);
		fs.copyFileSync(path.join(shipped, "essence-synthesize.sh"), path.join(scripts, "essence-synthesize.sh"));
		// A personal check kept under the shipped name, run through a wrapper whose text names Essence.
		fs.writeFileSync(path.join(scripts, "essence-check.py"), "shipped essence-check.py\n# my ticket-label check\n");
		const owners = new LearningOwners(shipped);
		const declare = (event: string, command: string) =>
			owners.declare(event, command, command, hookScripts(command, home))!;
		const personal = declare(
			"Stop",
			"/usr/bin/python3 -I -S /opt/hook-run essence-check --event Stop -- /bin/bash -c '/usr/bin/python3 ~/.claude/scripts/essence-check.py'",
		);
		const synthesis = declare("PreCompact", "bash ~/.claude/scripts/essence-synthesize.sh || true");
		const other = declare("PreCompact", "./scripts/backup.sh");
		// A custom script that only takes a shipped script as an argument is not the shipped hook.
		const wrapper = declare("SessionEnd", "./scripts/mine.sh --after ~/.claude/scripts/essence-synthesize.sh");
		expect(owners.auto(["Stop"])).toEqual({ [personal]: "unrelated" });
		expect(owners.auto()).toEqual({ [synthesis]: "replace", [other]: "unrelated", [wrapper]: "unrelated" });
		expect(owners.replacedNote({ ...owners.auto(), ...owners.auto(["Stop"]) })).toBe(
			`Essence: native Essence replaces these hooks from now on: ${path.join(scripts, "essence-synthesize.sh")}`,
		);
		expect(owners.replacedNote(owners.auto(["Stop"]))).toBeUndefined();
		owners.activate({ owners: owners.auto() } as never);
		expect(owners.native("PreCompact")).toBe(true);
		expect(owners.compatibility(synthesis)).toBe(false);
		expect(owners.compatibility(other)).toBe(true);
		// The Stop owner menu shows the script the hook runs.
		const prompts: string[] = [];
		await owners.choose(
			{ select: async (title: string) => (prompts.push(title), "Unrelated hook: keep it") } as never,
			["Stop"],
		);
		expect(prompts[0]).toContain(`Script: ${JSON.stringify(path.join(scripts, "essence-check.py"))}`);
	} finally {
		fs.rmSync(home, { recursive: true, force: true });
	}
});

const other = "Other: type my own answer";
const numbered = "Leave out numbered headings such as ### 2. because the Identity is one section.";
/** Each question's first choice, in the order the screens ask them. */
const firstChoices = questions.flatMap(q => (q.multi ? [q.choices[0].label, "Done"] : [q.choices[0].label]));

test("the interview asks all 10 questions and saves the Identity drafted from the answers", async () => {
	const h = harness({ identity: "I am Mabus." });
	await h.turnOn();
	h.replies.push(
		"A counterpart",
		other,
		"like a mate, no corporate speak",
		"Say why once, then do it your way",
		// A blank Other answer asks the same question again.
		other,
		"",
		"Say so and suggest how to find out",
		"Short: what, why, the fix",
		"Do the obvious next steps",
		"Getting it right",
		"A yes-man",
		"A loose cannon",
		other,
		"a bot",
		"Done",
		"To be known for good work",
		"Check in once, then work",
		"Save",
	);
	await h.essence("interview");
	const identity = [
		'I am Mabus. I am your counterpart. How I talk to you: "like a mate, no corporate speak".',
		"When you ask me to do something I think is a mistake, I say why once, then do it your way. When I don't know something, I say so and suggest how to find out. When I get something wrong, I say it short: what I got wrong, why, and the fix. I do the obvious next steps on my own.",
		'What I hold hardest is getting it right. I must never become a yes-man, a loose cannon or "a bot". I want to be known for good work.',
		"When you're having a rough day, I check in once, then get back to work.",
	].join("\n\n");
	expect(h.replies).toEqual([]);
	// The draft is shown as text with three choices; Save writes it without opening the editor.
	expect(h.dialogs.at(-1)).toBe(`Your agent's Identity\n\n${identity}`);
	expect(h.drafts).toEqual([]);
	expect(h.portrait()).toBe(`## Essence Portrait\n\n### 1. IDENTITY\n\n${identity}\n\n### 2. COMMUNICATION\n`);
	expect(h.notices.at(-1)).toContain("Saved your agent's Identity.");
});

test("Esc on a manual interview question saves nothing", async () => {
	const h = harness();
	await h.turnOn();
	h.replies.push("A tool", undefined);
	await h.essence("interview");
	expect(h.dialogs.slice(1)).toEqual([
		"Identity interview · 1 of 10\nWhat am I to you?",
		"Identity interview · 2 of 10\nHow should I talk to you?",
	]);
	expect(h.ops).not.toContain("browse.edit");
});

test.each([undefined, "Cancel"])("%p on the draft saves nothing", async reply => {
	const h = harness();
	await h.turnOn();
	h.replies.push(...firstChoices, reply);
	await h.essence("interview");
	expect(h.drafts).toEqual([]);
	expect(h.ops).not.toContain("browse.edit");
	expect(h.notices.at(-1)).toBe("Identity interview cancelled. Nothing was saved.");
});

test("Edit opens the editor, then the same three choices come back with the edited text", async () => {
	const h = harness();
	await h.turnOn();
	const first = identityDraft(questions.map(q => ({ picks: [q.choices[0].label] })));
	h.replies.push(
		...firstChoices,
		"Edit",
		// Esc in the editor keeps the draft as it was.
		undefined,
		"Edit",
		// A section heading is refused and the editor opens again on what was typed.
		() => "### 1. IDENTITY\nI am Robin's agent.",
		() => "I am Robin's agent.\n\nI keep it short.",
		"Save",
	);
	await h.essence("interview");
	expect(h.replies).toEqual([]);
	expect(h.drafts).toEqual([first, first, "### 1. IDENTITY\nI am Robin's agent."]);
	expect(h.dialogs.filter(d => d.startsWith("Your agent's Identity"))).toEqual([
		`Your agent's Identity\n\n${first}`,
		`Your agent's Identity\n\n${first}`,
		"Your agent's Identity\n\nI am Robin's agent.\n\nI keep it short.",
	]);
	expect(h.notices).toContain(numbered);
	expect(h.portrait()).toBe(
		"## Essence Portrait\n\n### 1. IDENTITY\n\nI am Robin's agent.\n\nI keep it short.\n\n### 2. COMMUNICATION\n",
	);
});

const editMenu = "Edit Identity: change the text yourself";
const userLine = "**The user's name:** Robin";
const after = "\n### 2. COMMUNICATION\n\n- Short answers.\n\n### 3. TRUST & AUTONOMY\n\n  Odd   spacing stays.\n";

test.each([
	["the Identity alone", ""],
	["more sections", after],
])("Edit Identity opens the current text and saves it on confirm: %s", async (_name, rest) => {
	const head = "## Essence Portrait\n\n### 1. IDENTITY\n";
	const h = harness({ portrait: `${head}\n${userLine}\n\nI am Mabus.\n${rest}` });
	await h.turnOn();
	h.replies.push(
		editMenu,
		// A section heading is refused and the editor opens again on what was typed.
		text => `${text}\n\n### 2. MORE`,
		text => text.replace("### 2. MORE", "I keep it short."),
		"Save",
	);
	await h.essence("");
	expect(h.replies).toEqual([]);
	expect(h.drafts).toEqual([`${userLine}\n\nI am Mabus.`, `${userLine}\n\nI am Mabus.\n\n### 2. MORE`]);
	expect(h.notices).toContain(numbered);
	expect(h.portrait()).toBe(`${head}\n${userLine}\n\nI am Mabus.\n\nI keep it short.\n${rest}`);
});

test("Edit Identity keeps Windows line ends and saves nothing without a confirmed change", async () => {
	const text = "## Essence Portrait\r\n\r\n### 1. IDENTITY\r\n\r\nI am Mabus.\r\n";
	const h = harness({ portrait: text });
	await h.turnOn();
	const same = (prefill: string) => prefill;
	for (const replies of [[undefined], [same], [() => "I am Juniper.", "Cancel"], [() => "I am Juniper.", undefined]]) {
		h.replies.push(editMenu, ...replies);
		await h.essence("");
		expect(h.replies).toEqual([]);
		expect(h.notices.at(-1)).toBe("The Identity was not changed.");
	}
	expect(h.ops).not.toContain("browse.edit");
	h.replies.push(editMenu, () => "I am Juniper.\nI keep it short.", "Save");
	await h.essence("");
	expect(h.portrait()).toBe(text.replace("I am Mabus.", "I am Juniper.\r\nI keep it short."));
});

const headed = [
	userLine,
	"I am Mabus.",
	"```sh\n# a comment\nls\n```",
	"## Mid\n\nOld rule.",
	"#### Small\n\nLast rule.",
].join("\n\n");
const titles =
	"COMMUNICATION,TRUST & AUTONOMY,ACTIVE CONTEXT,LESSONS,EDGES,EPISODES,VOICE,DECISIONS,CONTEXT HISTORY,LANDSCAPES";
const ten = titles
	.split(",")
	.map((name, i) => `\n### ${i + 2}. ${name}\n\n- Odd   spacing ${i} stays.\n`)
	.join("");
const shapes = [
	["one section, LF", "", "\n"],
	["one section, CRLF", "", "\r\n"],
	["eleven sections, LF", ten, "\n"],
	["eleven sections, CRLF", ten, "\r\n"],
] as const;

/** Edit Identity, then the interview, on an Identity with a comment in a code block and headings of its own. */
async function wholeIdentity(rest: string, nl: string, real: boolean) {
	const file = (identity: string) =>
		`## Essence Portrait\n\n### 1. IDENTITY\n\n${identity}\n${rest}`.replaceAll("\n", nl);
	const h = harness({ portrait: file(headed), real });
	const onDisk = path.join(h.profile.freshPath, "portrait.md");
	if (real) {
		fs.mkdirSync(path.dirname(h.profile.freshPath), { recursive: true, mode: 0o700 });
		await new EssenceClient(realCompanion).create(h.profile.freshPath, "personal");
		fs.writeFileSync(onDisk, file(headed));
	}
	const saved = () => (real ? fs.readFileSync(onDisk, "utf8") : h.portrait());
	await h.turnOn();
	h.replies.push(editMenu, text => `${text}\n\nNew rule.`, "Save");
	await h.essence("");
	expect(h.drafts).toEqual([headed]);
	expect(saved()).toBe(file(`${headed}\n\nNew rule.`));
	h.replies.push(...firstChoices, "Save");
	await h.essence("interview");
	const draft = identityDraft(
		questions.map(q => ({ picks: [q.choices[0].label] })),
		"I am Mabus.",
	);
	expect(saved()).toBe(file(`${userLine}\n\n${draft}`));
	expect(h.notices.filter(n => n.startsWith("Saved your agent's Identity."))).toHaveLength(2);
}
test.each(shapes)("Edit Identity and the interview take the whole Identity, headings included: %s", (_name, rest, nl) =>
	wholeIdentity(rest, nl, false),
);
test.skipIf(!companion).each(shapes)("the real companion saves that whole Identity: %s", (_name, rest, nl) =>
	wholeIdentity(rest, nl, true),
);

test("a refused save says why and brings the editor back with the text", async () => {
	const h = harness({ identity: "I am Mabus." });
	await h.turnOn();
	const before = h.portrait();
	h.replies.push(editMenu, () => "I greet <username>.", "Save", undefined, "Cancel");
	await h.essence("");
	expect(h.replies).toEqual([]);
	expect(h.drafts).toEqual(["I am Mabus.", "I greet <username>."]);
	expect(h.notices.find(n => n.startsWith("Not saved."))).toContain("HTML tag such as <name>");
	expect(h.notices.at(-1)).toBe("The Identity was not changed.");
	expect(h.portrait()).toBe(before);

	h.replies.push(
		editMenu,
		() => "I greet <username>.",
		"Save",
		text => text.replace("<username>", "Robin"),
		"Save",
	);
	await h.essence("");
	expect(h.replies).toEqual([]);
	expect(h.portrait()).toBe(before.replace("I am Mabus.", "I greet Robin."));
});

test("a save counts as saved when loading it into the chat fails, and the next message carries it", async () => {
	let fail = false;
	const h = harness({
		identity: "I am Mabus.",
		load: () => {
			if (fail) throw new Error("load failed");
		},
	});
	await h.turnOn();
	fail = true;
	h.replies.push(editMenu, () => "I am Juniper.", "Save");
	await h.essence("");
	expect(h.notices.at(-1)).toContain("Saved your agent's Identity.");
	fail = false;
	await h.fire("before_agent_start", { reason: "prompt", prompt: "hi", systemPrompt: [] });
	expect(getPrivateChatReference(h.ctx.sessionManager)?.read()).toContain("I am Juniper.");
});

test("the interview keeps the user's name line and the starter's name", async () => {
	const h = harness({ identity: `${userLine}\n\n**I'm Mabus, the user's number 2.**` });
	await h.turnOn();
	h.replies.push(...firstChoices, "Save");
	await h.essence("interview");
	const draft = identityDraft(
		questions.map(q => ({ picks: [q.choices[0].label] })),
		"I am Mabus.",
	);
	expect(h.portrait()).toBe(
		`## Essence Portrait\n\n### 1. IDENTITY\n\n${userLine}\n\n${draft}\n\n### 2. COMMUNICATION\n`,
	);
});

test("an Identity with only the user's name still counts as empty", async () => {
	const h = harness({ identity: userLine });
	await h.turnOn();
	expect(getPrivateChatReference(h.ctx.sessionManager)?.read()).toContain("it is still empty");
});

test("a saved Identity is in the very next turn's memory for Ollama, with no portrait notice", async () => {
	const h = harness();
	h.ctx.model = ollama;
	fs.mkdirSync(h.profile.freshPath, { recursive: true, mode: 0o700 });
	await h.start();
	expect(getPrivateChatReference(h.ctx.sessionManager)?.read()).toContain("<!-- Who the agent is. -->");
	h.replies.push(...firstChoices, "Save");
	await h.essence("interview");
	await h.fire("before_agent_start", { reason: "prompt", prompt: "alright", systemPrompt: [] });
	expect(getPrivateChatReference(h.ctx.sessionManager)?.read()).toContain(
		identityDraft(questions.map(q => ({ picks: [q.choices[0].label] }))),
	);
	// Only the Identity goes to chat by design: that is not an omission to report.
	expect(h.notices.filter(n => n.includes("not included in full"))).toEqual([]);
});

test("the agent is told its Identity is empty only until one is saved", async () => {
	const h = harness();
	await h.turnOn();
	const told = async () => {
		await h.fire("before_agent_start", { reason: "prompt", prompt: "hi", systemPrompt: [] });
		return getPrivateChatReference(h.ctx.sessionManager)?.read();
	};
	const empty = await told();
	expect(empty).toContain("is still empty");
	h.replies.push(...firstChoices, "Save");
	await h.essence("interview");
	const written = await told();
	expect(written).toContain("Its Identity is who you are");
	expect(written).not.toContain("still empty");
});

test("a manual interview keeps a confirmed name and refuses to overwrite an edit made while the draft is open", async () => {
	const name = "I'm Juniper, named by you on 2026-04-02.";
	const h = harness({ identity: `I make technical tradeoffs clear. ${name}` });
	await h.turnOn();
	h.replies.push(...firstChoices, "Save");
	await h.essence("interview");
	expect(h.portrait()).toContain(name);
	const newer = portrait.replace("<!-- Who the agent is. -->", "I am a newer Identity.");
	h.replies.push(
		...firstChoices,
		"Edit",
		() => {
			h.replacePortrait(newer);
			return "I am an older draft.";
		},
		"Save",
		// The editor is back on the draft, and saving again still never overwrites the newer text.
		text => `${text} Still.`,
		"Save",
		undefined,
		"Cancel",
	);
	await h.essence("interview");
	expect(h.replies).toEqual([]);
	expect(h.drafts.slice(-2)).toEqual(["I am an older draft.", "I am an older draft. Still."]);
	expect(h.portrait()).toBe(newer);
	expect(h.notices.filter(n => n.startsWith("Not saved. The portrait changed"))).toHaveLength(2);
});

test("a hooks-made store: rereads at start, comes back after off and on, and its migration undoes", async () => {
	const h = harness();
	const store = path.join(home, ".claude/essence");
	hooksMadeStore(store);
	const migrationId = "0123456789abcdef0123456789abcdef";
	const bound = { mode: "fresh", path: store, scope: "personal", learning: false, migrationId } as const;
	await h.profile.save(undefined, bound);
	// The notice was answered in an earlier session.
	fs.writeFileSync(path.join(path.dirname(h.profile.file), "essence-interview.json"), "{}\n");
	cfgEssenceReread.override(h.settings, [
		"~/.claude/essence/portrait.md",
		"~/.claude/essence/landscapes/working-with-you.md",
	]);
	h.ctx.model = model;
	await h.start();
	const notes = h.hidden.map(n => (n.message as { content: string }).content);
	expect(notes).toEqual([
		expect.stringMatching(
			/^\[Reread: ~\/\.claude\/essence\/portrait\.md\][\s\S]*### 1\. IDENTITY[\s\S]*Read the rest now with the read tool: ~\/\.claude\/essence\/portrait\.md from line \d+\.$/,
		),
		expect.stringMatching(
			/^\[Reread: ~\/\.claude\/essence\/landscapes\/working-with-you\.md\][\s\S]*Read the rest now with the read tool: ~\/\.claude\/essence\/landscapes\/working-with-you\.md from line \d+\.$/,
		),
	]);

	h.replies.push("Turn Essence off");
	await h.essence("");
	expect(h.profile.readForManagement()).toEqual({
		mode: "off",
		last: { path: store, scope: "personal", migrationId },
	});
	h.replies.push("Turn Essence on");
	await h.essence("");
	expect(h.profile.read()).toMatchObject(bound);

	h.replies.push("Undo migration");
	await h.essence("");
	expect(h.ops).toContain("store.undoMigration");
	expect(h.profile.read()).toEqual({ mode: "off" });
	expect(h.notices.at(-1)).toBe("Migration undone: the marker is removed and the store is as it was.");
});

test("a long session is nudged once past the first size, again after the next, and a compaction starts over", async () => {
	const h = harness();
	cfgEssenceNudgeFirstKb.override(h.settings, 2);
	cfgEssenceNudgeAgainKb.override(h.settings, 1);
	await h.turnOn();
	const session = path.join(temp, "session.jsonl");
	const prompt = async () =>
		(await h.fire("before_agent_start", { reason: "prompt", prompt: "go on", systemPrompt: [] })).filter(
			r => (r as { message?: { customType: string } } | undefined)?.message?.customType === "essence-nudge",
		).length;
	const entry = (id: string, text: string) =>
		({
			type: "message",
			id,
			parentId: null,
			timestamp: "2026-12-13T16:00:00.000Z",
			message: { role: "user", content: text, timestamp: 0, attribution: "user" },
		}) as SessionEntry;
	// What the session held before this process measured it counts, from its entries.
	h.history.push(entry("a", "x".repeat(1500)));
	fs.writeFileSync(session, "x".repeat(1500));
	expect(await prompt()).toBe(0);
	fs.appendFileSync(session, "x".repeat(400));
	expect(await prompt()).toBe(1);
	fs.appendFileSync(session, "x".repeat(600));
	expect(await prompt()).toBe(0);
	fs.appendFileSync(session, "x".repeat(500));
	expect(await prompt()).toBe(1);
	expect(h.hidden).toEqual([]);

	h.history.push({ type: "compaction", id: "c", parentId: null, timestamp: "" } as unknown as SessionEntry);
	await h.fire("session_compact");
	expect(await prompt()).toBe(0);
	fs.appendFileSync(session, "x".repeat(2100));
	expect(await prompt()).toBe(1);

	cfgEssenceNudgeFirstKb.override(h.settings, 0);
	fs.appendFileSync(session, "x".repeat(5000));
	expect(await prompt()).toBe(0);
});
