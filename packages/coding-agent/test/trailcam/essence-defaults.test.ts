import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "../../src/extensibility/extensions/types";
import { getPrivateChatReference } from "../../src/session/private-chat-reference";
import { EssenceClient } from "../../src/trailcam/essence/client";
import { EssenceProfile } from "../../src/trailcam/essence/consent";
import { LearningOwners } from "../../src/trailcam/essence/learning-owners";
import {
	essenceOnNotice,
	interviewPrompt,
	nativeEssenceExtension,
	reminderText,
} from "../../src/trailcam/essence/native";

const model = {
	provider: "openai-codex",
	api: "openai-codex-responses",
	id: "chat",
	baseUrl: "http://127.0.0.1:1/v1",
} as unknown as NonNullable<ExtensionContext["model"]>;
const portrait = "## Essence Portrait\n\n### 1. IDENTITY\n\n<!-- Who the agent is. -->\n\n### 2. COMMUNICATION\n";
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
		answer?: string;
		hooks?: [string, string][];
		browse?: boolean;
		identity?: string;
		/** The notice is never answered, like a session that froze or quit on it. */
		unanswered?: boolean;
	} = {},
) {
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
				capabilities: { store: 1, context: 1, ...(options.browse && { browse: 1 }) },
			};
		else if (req.op === "store.create") {
			fs.mkdirSync(req.args.path as string, { mode: 0o700 });
			result = { ...store, documents: { portrait: 1, landscapes: 0, months: 0 } };
		} else if (req.op === "store.inspect")
			result = { ...store, documents: { portrait: 1, landscapes: 0, months: 0 } };
		else if (req.op === "browse.read")
			result = {
				id: "portrait",
				text: portrait.replace("<!-- Who the agent is. -->", options.identity ?? "<!-- Who the agent is. -->"),
				baseHash: "a".repeat(64),
				nextCursor: null,
			};
		else if (req.op === "context.select")
			result = { items: [{ id: "portrait", text: "who I am", omitted: false }], omittedIds: [] };
		else throw new Error(`unexpected ${req.op}`);
		return { v: 1, id: req.id, ok: true, result };
	});
	const owners = new LearningOwners();
	for (const [event, label] of options.hooks ?? []) owners.declare(event, label, label);
	const listeners = new Map<string, Function[]>();
	let command: Function | undefined;
	const pi = {
		on: (name: string, f: Function) => listeners.set(name, [...(listeners.get(name) ?? []), f]),
		registerCommand(_name: string, options: { handler: Function }) {
			command = options.handler;
		},
		sendUserMessage: async (text: string) => {
			sent.push(text);
		},
		registerTool() {},
		getActiveTools: () => [],
		async setActiveTools() {},
	} as unknown as ExtensionAPI;
	let clock = 0;
	nativeEssenceExtension(cwd, true, true, client, owners, home, () => clock)(pi);
	const notices: string[] = [];
	const dialogs: string[] = [];
	const shown = Promise.withResolvers<void>();
	const sent: string[] = [];
	const off = Promise.withResolvers<void>();
	const skipped = Promise.withResolvers<void>();
	const ctx = {
		hasUI: true,
		mode: "tui",
		model: undefined as ExtensionContext["model"],
		modelRegistry: {},
		ui: {
			notify: (message: string) => {
				notices.push(message);
				if (message.startsWith("Essence is off")) off.resolve();
				if (message.startsWith("Your agent may discover")) skipped.resolve();
			},
			select: async (title: string) => {
				dialogs.push(title);
				shown.resolve();
				return options.unanswered ? new Promise(() => {}) : (options.answer ?? "Got it");
			},
		},
		sessionManager: {
			getSessionFile: () => path.join(temp, "session.jsonl"),
			getSessionId: () => "session",
			getHeader: () => ({}),
			getBranch: () => [],
			getEntries: () => [],
		},
	} as unknown as ExtensionContext;
	const fire = async (name: string, event: object = {}) => {
		for (const f of listeners.get(name) ?? []) await f(event, ctx);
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
	return {
		ctx,
		fire,
		start,
		use,
		essence,
		ops,
		notices,
		dialogs,
		sent,
		profile,
		shown: shown.promise,
		off: off.promise,
		/** "Got it" was answered and its follow-up shown. */
		skipped: skipped.promise,
	};
}

test("the first chat model turns everything on and says so once", async () => {
	const h = harness({ hooks: [["Stop", "bun ~/.claude/essence/hooks/stop-check.ts"]] });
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

test("automatic owners replace only hooks that name Essence", () => {
	const owners = new LearningOwners();
	const essence = owners.declare("PreCompact", "a", "python3 ~/.claude/essence/hooks/pre-compact.py")!;
	const other = owners.declare("PreCompact", "b", "./scripts/backup.sh")!;
	const start = owners.declare("SessionStart", "c", "essence-hooks session-start")!;
	expect(owners.auto()).toEqual({ [essence]: "replace", [other]: "unrelated" });
	owners.activate({ owners: owners.auto() } as never);
	expect(owners.native("PreCompact")).toBe(true);
	expect(owners.compatibility(essence)).toBe(false);
	expect(owners.compatibility(other)).toBe(true);
	expect(owners.auto(["SessionStart"])).toEqual({ [start]: "replace" });
});

test("the notice offers the identity interview", async () => {
	const h = harness({
		browse: true,
		answer: "Start the interview: tell me who your agent should be (about 10 minutes)",
	});
	h.ctx.model = model;
	await h.fire("session_start");
	await h.shown;
	await h.start();
	expect(h.sent).toEqual([interviewPrompt]);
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
