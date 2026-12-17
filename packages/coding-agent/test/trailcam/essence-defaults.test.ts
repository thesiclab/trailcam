import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "../../src/config/settings";
import type { ExtensionAPI, ExtensionContext, SendMessageHandler } from "../../src/extensibility/extensions/types";
import type { SessionStopEvent } from "../../src/extensibility/shared-events";
import { getPrivateChatReference } from "../../src/session/private-chat-reference";
import type { SessionEntry } from "../../src/session/session-entries";
import { createClaudeHookExtension } from "../../src/trailcam/essence";
import { EssenceClient } from "../../src/trailcam/essence/client";
import { EssenceProfile } from "../../src/trailcam/essence/consent";
import { identityDraft, noName, questions } from "../../src/trailcam/essence/interview";
import { hookScripts, LearningOwners } from "../../src/trailcam/essence/learning-owners";
import { essenceOnNotice, nativeEssenceExtension, reminderText } from "../../src/trailcam/essence/native";
import {
	cfgEssenceNudgeAgainKb,
	cfgEssenceNudgeFirstKb,
	cfgEssenceReread,
	cfgEssenceTimeStamp,
	cfgEssenceTimeZone,
} from "../../src/trailcam/essence/settings";
import { hooksMadeStore } from "./fixtures/hooks-made-store";

/** One scripted answer for a select, input or editor; a function gets the editor's prefill. */
type Reply = string | undefined | ((prefill: string) => string | undefined);

const model = {
	provider: "openai-codex",
	api: "openai-codex-responses",
	id: "chat",
	baseUrl: "http://127.0.0.1:1/v1",
} as unknown as NonNullable<ExtensionContext["model"]>;
const portrait = "## Essence Portrait\n\n### 1. IDENTITY\n\n<!-- Who the agent is. -->\n\n### 2. COMMUNICATION\n";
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
		check?: boolean;
		listChecks?: () => Promise<unknown>;
		answer?: string;
		hooks?: [string, string][];
		stopHook?: string;
		browse?: boolean;
		identity?: string;
		/** The notice is never answered, like a session that froze or quit on it. */
		unanswered?: boolean;
	} = {},
) {
	// Taken in order by every select, input and editor; when empty, selects answer `answer`.
	const replies: Reply[] = [];
	const drafts: string[] = [];
	let stored = portrait.replace("<!-- Who the agent is. -->", options.identity ?? "<!-- Who the agent is. -->");
	const ops: string[] = [];
	const client = new EssenceClient(async req => {
		ops.push(req.op);
		if (options.companion === false) throw new Error("companion missing");
		let result: unknown;
		const store = { kind: "native", format: 1, writable: true, migrationRequired: false };
		if (req.op === "describe")
			result = {
				packageVersion: "3.8.0",
				protocol: { major: 1, minor: 0 },
				storeFormats: { read: [1], write: [1] },
				capabilities: {
					store: 1,
					context: 1,
					...(options.browse && { browse: 1 }),
					...(options.check && { check: 1 }),
				},
			};
		else if (req.op === "store.create") {
			fs.mkdirSync(req.args.path as string, { mode: 0o700 });
			result = { ...store, documents: { portrait: 1, landscapes: 0, months: 0 } };
		} else if (req.op === "store.inspect")
			result = { ...store, documents: { portrait: 1, landscapes: 0, months: 0 } };
		else if (req.op === "store.undoMigration")
			result = {
				kind: "legacy",
				format: 0,
				writable: false,
				migrationRequired: true,
				documents: { portrait: 1, landscapes: 0, months: 0 },
			};
		else if (req.op === "check.list") result = (await options.listChecks?.()) ?? { baseHash: "a".repeat(64), rules: [] };
		else if (req.op === "browse.read")
			result = { id: "portrait", text: stored, baseHash: "a".repeat(64), nextCursor: null };
		else if (req.op === "browse.edit") {
			stored = req.args.text as string;
			result = { id: "portrait", baseHash: "b".repeat(64) };
		} else if (req.op === "context.select")
			// Like the companion: the portrait's Identity section, flagged partial because the rest stays local.
			result = {
				items: [
					{
						id: "portrait",
						text: stored.slice(stored.indexOf("### 1."), stored.indexOf("### 2.")),
						omitted: true,
					},
				],
				omittedIds: [],
			};
		else throw new Error(`unexpected ${req.op}`);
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
	nativeEssenceExtension(cwd, true, true, client, owners, home, () => clock)(pi);
	if (options.stopHook) {
		const hook = { type: "command", command: options.stopHook };
		const token = owners.declare("Stop", hook.command, hook.command)!;
		const imported = createClaudeHookExtension(
			{ Stop: [{ hooks: [hook] }] },
			{ PATH: process.env.PATH },
			{ enabled: new WeakMap([[hook, () => owners.compatibility(token)]]) },
		);
		imported!(pi);
	}
	const notices: string[] = [];
	const dialogs: string[] = [];
	const shown = Promise.withResolvers<void>();
	const off = Promise.withResolvers<void>();
	const skipped = Promise.withResolvers<void>();
	const cancelled = Promise.withResolvers<void>();
	const ctx = {
		agent: { kind: "main", id: "Main", name: "main", depth: 0 },
		hasUI: true,
		cwd,
		getContextUsage: () => ({ tokens: contextPercent, contextWindow: 100, percent: contextPercent }),
		mode: "tui",
		model: undefined as ExtensionContext["model"],
		modelRegistry: {},
		ui: {
			notify: (message: string) => {
				notices.push(message);
				if (message.startsWith("Essence is off")) off.resolve();
				if (message.startsWith("Your agent may discover")) skipped.resolve();
				if (message.startsWith("Identity interview cancelled")) cancelled.resolve();
			},
			select: async (title: string) => {
				dialogs.push(title);
				shown.resolve();
				if (replies.length) return replies.shift();
				return options.unanswered ? new Promise(() => {}) : (options.answer ?? "Got it");
			},
			input: async () => replies.shift(),
			confirm: async () => true,
			editor: async (_title: string, prefill: string) => {
				drafts.push(prefill);
				const reply = replies.shift();
				return typeof reply === "function" ? reply(prefill) : reply;
			},
		},
		sessionManager: {
			getSessionFile: () => path.join(temp, "session.jsonl"),
			getSessionId: () => "session",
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
	/** One turn that ends after `hours` of use on the fake clock. */
	const use = async (hours: number) => {
		clock += hours * 3_600_000;
		await fire("agent_end", { willContinue: false });
	};
	const essence = (args: string) => command!(args, ctx);
	/** A first chat model turns Essence on and the notice is answered. */
	const turnOn = async () => {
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
		use,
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
		profile,
		replies,
		drafts,
		/** The portrait as the store now holds it. */
		portrait: () => stored,
		shown: shown.promise,
		off: off.promise,
		/** "Got it" was answered and its follow-up shown. */
		skipped: skipped.promise,
		/** An interview was cancelled and said so. */
		cancelled: cancelled.promise,
	};
}

test("the first chat model turns everything on and says so once", async () => {
	const h = harness({ hooks: [["Stop", "bun ~/.claude/essence/hooks/stop-check.ts"]], identity: "who I am" });
	await h.start();
	// No model yet: nothing is created, bound or announced.
	expect(fs.existsSync(path.dirname(h.profile.file))).toBe(false);
	expect(h.dialogs).toEqual([]);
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
	expect(essenceOnNotice(false)).toContain("turn it off any time: /essence");
	// The prompt that triggered setup already carries the memory.
	expect(getPrivateChatReference(h.ctx.sessionManager)?.read()).toContain("who I am");
	// Later sessions are quiet.
	await h.start();
	expect(h.dialogs).toHaveLength(1);
});

test("a final Stop delivered during shutdown does not run an imported hook replaced by native checks", async () => {
	const h = harness({
		browse: true,
		check: true,
		stopHook: "IFS= read -r payload; printf '%s\\n' \"$payload\" >> stops.jsonl",
	});
	await h.turnOn();
	await h.skipped;
	const stop = (text: string) =>
		h.fire("agent_end", { messages: [{ role: "assistant", content: [{ type: "text", text }] }] });
	await stop("Before switching.");
	const log = path.join(cwd, "stops.jsonl");
	const before = fs.readFileSync(log);
	expect(Bun.JSONL.parse(before.toString("utf8"))).toEqual([
		expect.objectContaining({ hook_event_name: "Stop", last_assistant_message: "Before switching." }),
	]);
	h.replies.push("Checks", "Choose Stop owner…", "Essence hook: replace with native");
	await h.essence("");

	// session_shutdown bypasses queued agent_end delivery in the extension runner.
	await h.fire("session_shutdown");
	await stop("Final reply.");
	expect(fs.readFileSync(log)).toEqual(before);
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
		stopEvent(sessionId, timestamp, signal, "The trail is open. Good night!");
	const correction = expect.objectContaining({
		continue: true,
		additionalContext: expect.stringContaining('"id":"sign-off"'),
	});
	const first = stop("original", 1);
	expect(await h.fire("session_stop", first)).toEqual([correction]);
	await h.fire("session_stop", { ...first, stop_hook_active: true });
	const before = h.profile.read();
	expect(before).toMatchObject({ checks: { last: { id: "sign-off", outcome: "completed" } } });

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

test("a notice left unanswered shows on the next launch, and an answered one never again", async () => {
	// The first launch turns Essence on and quits on the notice; the consent outlives a reinstall.
	const first = harness({ browse: true, unanswered: true });
	first.ctx.model = model;
	await first.fire("session_start");
	await first.shown;
	expect(first.profile.read()?.mode).toBe("fresh");
	const next = harness({ browse: true });
	next.ctx.model = model;
	await next.start();
	expect(next.dialogs).toEqual([essenceOnNotice(false)]);
	// "Got it" is answered: its follow-up comes after the answer is saved.
	await next.skipped;
	const later = harness({ browse: true });
	later.ctx.model = model;
	await later.start();
	expect(later.dialogs).toEqual([]);
});

test("the notice's off switch turns Essence off and keeps the files", async () => {
	const h = harness({ answer: "Turn Essence off" });
	h.ctx.model = model;
	await h.fire("session_start");
	await h.off;
	expect(h.profile.read()).toEqual({ mode: "off" });
	expect(fs.existsSync(h.profile.freshPath)).toBe(true);
	expect(h.notices.at(-1)).toContain("Essence is off");
	await h.start();
	expect(h.dialogs).toHaveLength(1);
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

test.each(["missing", "match", "mismatch"])("startup portrait checksum: %s", async variant => {
	const first = harness();
	await first.turnOn();
	const body = "The portrait on disk.\n";
	const actual = new Bun.CryptoHasher("sha256").update(body).digest("hex");
	const recorded = variant === "match" ? actual.toUpperCase() : "a".repeat(64);
	await Bun.write(path.join(first.profile.freshPath, "portrait.md"), body);
	if (variant !== "missing") {
		await Bun.write(path.join(first.profile.freshPath, "portrait.md.sha256"), `${recorded}  portrait.md\n`);
	}
	const resumed = harness();
	resumed.ctx.model = model;
	await resumed.start();
	if (variant !== "mismatch") {
		expect(resumed.notices.some(message => message.includes("checksum"))).toBeFalse();
		expect(resumed.hidden).toEqual([]);
		return;
	}
	expect(resumed.notices).toContain(
		"Essence: the portrait does not match its recorded checksum. It may have been edited outside Essence. Check it before relying on it.",
	);
	expect(resumed.hidden).toEqual([
		{
			options: { deliverAs: "nextTurn" },
			message: {
				customType: "essence-portrait-integrity",
				content: expect.stringContaining(
					`recorded SHA-256: ${recorded.slice(0, 16)}; current SHA-256: ${actual.slice(0, 16)}`,
				),
				display: false,
			},
		},
	]);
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
/** Each question's first choice, in the order the screens ask them. */
const firstChoices = questions.flatMap(q => (q.multi ? [q.choices[0].label, "Done"] : [q.choices[0].label]));

test("the interview asks all 10 questions and saves the Identity drafted from the answers", async () => {
	const h = harness({ browse: true });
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
		`${noName} I am your counterpart. How I talk to you: "like a mate, no corporate speak".`,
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

test("the notice starts the interview, and Esc on a question saves nothing", async () => {
	const h = harness({ browse: true });
	h.replies.push("Start the interview: tell me who your agent should be (10 questions)", "A tool", undefined);
	h.ctx.model = model;
	await h.fire("session_start");
	await h.cancelled;
	expect(h.dialogs.slice(1)).toEqual([
		"Identity interview · 1 of 10\nWhat am I to you?",
		"Identity interview · 2 of 10\nHow should I talk to you?",
	]);
	expect(h.ops).not.toContain("browse.edit");
});

test.each([undefined, "Cancel"])("%p on the draft saves nothing", async reply => {
	const h = harness({ browse: true });
	await h.turnOn();
	h.replies.push(...firstChoices, reply);
	await h.essence("interview");
	expect(h.drafts).toEqual([]);
	expect(h.ops).not.toContain("browse.edit");
	expect(h.notices.at(-1)).toBe("Identity interview cancelled. Nothing was saved.");
});

test("Edit opens the editor, then the same three choices come back with the edited text", async () => {
	const h = harness({ browse: true });
	await h.turnOn();
	const first = identityDraft(questions.map(q => ({ picks: [q.choices[0].label] })));
	h.replies.push(
		...firstChoices,
		"Edit",
		// Esc in the editor keeps the draft as it was.
		undefined,
		"Edit",
		// A heading is refused and the editor opens again on what was typed.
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
	expect(h.notices).toContain("Leave out headings: the Identity is one section.");
	expect(h.portrait()).toBe(
		"## Essence Portrait\n\n### 1. IDENTITY\n\nI am Robin's agent.\n\nI keep it short.\n\n### 2. COMMUNICATION\n",
	);
});

test("a saved Identity is in the very next turn's memory for Ollama, with no portrait notice", async () => {
	const h = harness({ browse: true });
	h.ctx.model = ollama;
	await h.fire("session_start");
	await h.shown;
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

test("skipping shows Dan's text, then an empty Identity is reminded every 2 hours of use", async () => {
	const h = harness({ browse: true });
	h.ctx.model = model;
	await h.fire("session_start");
	await h.shown;
	await h.start();
	expect(h.notices).toContain(
		"Your agent may discover your Essence on its own. If you do not want Essence, uninstall the feature.",
	);
	const reminders = () => h.notices.filter(n => n === reminderText).length;
	await h.use(1.5);
	expect(reminders()).toBe(0);
	await h.use(0.5);
	expect(reminders()).toBe(1);
	expect(reminderText).toContain("/essence interview");
	await h.use(1);
	expect(reminders()).toBe(1);
	// Hours of use carry over to the next session.
	await h.start();
	await h.use(1);
	expect(reminders()).toBe(2);
});

test("/essence reminders off stops the reminder, and on brings it back", async () => {
	const h = harness({ browse: true });
	h.ctx.model = model;
	await h.fire("session_start");
	await h.shown;
	await h.essence("reminders off");
	await h.use(5);
	expect(h.notices.filter(n => n === reminderText)).toHaveLength(0);
	await h.essence("reminders on");
	await h.use(2);
	expect(h.notices.filter(n => n === reminderText)).toHaveLength(1);
});

test("a finished interview is never reminded", async () => {
	const h = harness({ browse: true, identity: "I am Alex's agent." });
	h.ctx.model = model;
	await h.fire("session_start");
	await h.shown;
	await h.use(2);
	await h.use(2);
	expect(h.notices.filter(n => n === reminderText)).toHaveLength(0);
});

test("a hooks-made store: rereads at start, comes back after off and on, and its migration undoes", async () => {
	const h = harness({ browse: true });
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
