import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "../../src/config/settings";
import type { ExtensionUIContext } from "../../src/extensibility/extensions/types";
import type { ExtensionRows } from "../../src/extensibility/extensions/render-types";
import type { SessionStopEvent } from "../../src/extensibility/shared-events";
import { NativeChecks, onNewCheckInput } from "../../src/trailcam/essence/checks";
import { EssenceClient, type WireRequest } from "../../src/trailcam/essence/client";
import { EssenceProfile } from "../../src/trailcam/essence/consent";
import { LearningOwners } from "../../src/trailcam/essence/learning-owners";
import { LearningRuntime } from "../../src/trailcam/essence/learning";
import { cfgEssenceBuiltinOff } from "../../src/trailcam/essence/settings";
import { LearningQueue } from "../../src/trailcam/essence/learning-queue";
import type { ExtensionContext } from "../../src/extensibility/extensions/types";
import { recoverOwnedChange, reviewChanges, sourceConversation, type Bound } from "../../src/trailcam/essence/review";
import { Content } from "../../src/trailcam/essence/content";
import { essenceTools } from "../../src/trailcam/essence/tools";
import { companion as realEntry, realCompanion } from "./fixtures/real-companion";
import { SessionManager } from "../../src/session/session-manager";
import { stubTool, useSessionHarness } from "../helpers/agent-session-9";

const harness = useSessionHarness();

const engine = {
	packageVersion: "fixture",
	protocol: { major: 1, minor: 0 },
	storeFormats: { read: [1], write: [1] },
	capabilities: { store: 1, proposal: 1, history: 1, check: 1 },
};
let root: string, profile: EssenceProfile, bound: Bound;
beforeEach(async () => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "review-checks-"));
	profile = new EssenceProfile(root, "work", path.join(root, "workspace"));
	fs.mkdirSync(profile.freshPath, { recursive: true, mode: 0o700 });
	bound = {
		mode: "fresh",
		path: profile.freshPath,
		scope: "work",
		learning: false,
		checks: { enabled: true, owners: {} },
	};
	await profile.save(undefined, bound);
});
test("journal repair requires local confirmation of the same profile-owned store", async () => {
	const operations: string[] = [];
	const client = companion(r => {
		operations.push(r.op);
		return { recovered: true };
	});
	const repair = (saved: Bound, confirm: () => Promise<boolean>) =>
		recoverOwnedChange({ confirm }, profile, saved, client, engine, () => true);
	const noPrompt = async () => {
		throw new Error("Unexpected recovery prompt");
	};
	expect(await repair({ mode: "read-only", scope: "work", path: bound.path, learning: false }, noPrompt)).toBeFalse();
	expect(await repair({ ...bound, path: root }, noPrompt)).toBeFalse();
	expect(await repair(bound, async () => false)).toBeFalse();
	expect(await repair(bound, async () => true)).toBeTrue();
	await expect(
		repair(bound, async () => {
			fs.renameSync(bound.path, `${bound.path}.original`);
			fs.mkdirSync(bound.path, { mode: 0o700 });
			return true;
		}),
	).rejects.toThrow();
	expect(operations).toEqual(["proposal.recover"]);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
function companion(handle: (r: WireRequest) => unknown) {
	return new EssenceClient(async r => ({
		v: 1,
		id: r.id,
		ok: true,
		result: await handle(r),
	}));
}
const row = {
	proposalId: "p",
	status: "pending",
	source: {
		profileId: "work",
		sessionId: "july-session",
		branchId: "main",
		firstId: "first",
		lastId: "last",
		start: 3,
		end: 5,
	},
	model: { provider: "offline", id: "neutral" },
};
const change = {
	documentId: "portrait",
	sectionId: "communication",
	before: "",
	after: "- Short replies.",
	reason: "Requested brevity.",
};
function operator(section: string, key: string) {
	let text = "";
	const notices: string[] = [];
	const ui = {
		select: async (title: string, items: string[]) => (title === "Essence • Changes" ? section : items[0]),
		notify: (message: string) => notices.push(message),
		custom: async (make: Function) => {
			let answer: unknown;
			const view: ExtensionRows = make(
				{ size: () => ({ rows: 40, columns: 100 }), requestRender() {} },
				{ bold: (s: string) => s },
				{},
				(s: unknown) => {
					answer = s;
				},
			);
			text = view.render(100).join("\n");
			view.handleInput!(key);
			return answer;
		},
	} as unknown as ExtensionUIContext;
	return { ui, notices, text: () => text };
}
for (const [key, op, status] of [
	["a", "proposal.approve", "approved"],
	["r", "proposal.reject", "rejected"],
] as const) {
	test(`show exact scope and delta before change is ${status}`, async () => {
		const user = operator("Learned changes", key);
		let decided = false;
		const client = companion(r => {
			if (r.op === "proposal.list") return { items: [row], nextOffset: null };
			if (r.op === "proposal.review") return { ...row, changes: [change] };
			expect(r.op).toBe(op);
			expect(r.args).toEqual({ path: bound.path, proposalId: row.proposalId });
			for (const s of [
				"july-session / main",
				"3–5 (first → last)",
				"offline/neutral",
				"Outcome: pending (proposed)",
				"What was learned, and why:",
				"Reason: Requested brevity.",
				"portrait / communication",
				"+ - Short replies.",
				"Source conversation: no longer on disk.",
			])
				expect(user.text()).toContain(s);
			decided = true;
			return { proposalId: "p", status };
		});
		await reviewChanges(user.ui, profile, bound, client, engine, async () => {
			throw Error();
		});
		expect(decided).toBe(true);
		expect(user.notices).toContain(`Change ${status}.`);
	});
}
test("the source conversation is the exact range on its branch while the session file still holds it", async () => {
	const sessions = path.join(root, "sessions");
	fs.mkdirSync(path.join(sessions, "--project--"), { recursive: true });
	const message = (id: string, parentId: string | null, role: "user" | "assistant", text: string) => ({
		type: "message",
		id,
		parentId,
		timestamp: new Date(0).toISOString(),
		message:
			role === "user"
				? { role, attribution: "user", content: text, timestamp: 0 }
				: { role, stopReason: "stop", content: [{ type: "text", text }], timestamp: 0 },
	});
	const lines = [
		{ type: "session", version: 3, id: "july-session", cwd: root, timestamp: new Date(0).toISOString() },
		message("a", null, "user", "Earlier, outside the range."),
		message("first", "a", "user", "Please keep replies short."),
		message("mid", "first", "assistant", "Understood."),
		message("other", "first", "assistant", "A sibling branch, never shown."),
		message("last", "mid", "user", "Thanks."),
	];
	fs.writeFileSync(
		path.join(sessions, "--project--", "2026-07-01T00-00-00-000Z_july-session.jsonl"),
		lines.map(l => JSON.stringify(l)).join("\n") + "\n",
	);
	const origin = { sessionId: "july-session", branchId: "main", firstId: "first", lastId: "last", length: 3 };
	expect(await sourceConversation(origin, sessions)).toEqual([
		"Source conversation (read from this computer):",
		"You: Please keep replies short.",
		"Agent: Understood.",
		"You: Thanks.",
	]);
	// The range no longer matches what is on disk (a different length or first entry): never show a near miss.
	expect(await sourceConversation({ ...origin, length: 2 }, sessions)).toEqual([
		"Source conversation: no longer on disk.",
	]);
	expect(await sourceConversation({ ...origin, sessionId: "gone" }, sessions)).toEqual([
		"Source conversation: no longer on disk.",
	]);
	expect(await sourceConversation({ ...origin, branchId: "model-tool" }, sessions)).toEqual([
		"Source conversation: the model proposed this itself with essence_save; there is no range.",
	]);
});
test("a landscape without a section can be reviewed and approved", async () => {
	const user = operator("Learned changes", "a");
	const client = companion(r => {
		if (r.op === "proposal.list") return { items: [row], nextOffset: null };
		if (r.op === "proposal.review")
			return {
				...row,
				changes: [{ documentId: "landscape:orchard", before: "", after: "Prune in March.", reason: "Observed." }],
			};
		expect(r.op).toBe("proposal.approve");
		expect(user.text()).toContain("Target: landscape:orchard");
		expect(user.text()).toContain("+ Prune in March.");
		return { proposalId: row.proposalId, status: "approved" };
	});
	await reviewChanges(user.ui, profile, bound, client, engine, async () => {
		throw Error();
	});
	expect(user.notices).toContain("Change approved.");
});

test.skipIf(!realEntry)(
	"the real companion creates, changes and removes pages, and Undo history undoes each",
	async () => {
		fs.rmSync(bound.path, { recursive: true });
		const client = new EssenceClient(realCompanion);
		await client.create(bound.path, "work");
		const real = await client.describe();
		const user = operator("Undo history", "u");
		let agrees = true;
		const ctx = {
			hasUI: true,
			ui: { select: async (_title: string, options: string[]) => options[agrees ? 0 : 1] },
		} as unknown as ExtensionContext;
		const tool = essenceTools(() => ({
			store: new Content(client, bound.path, profile.file, () => {}),
			engine: real,
			writable: true,
			automatic: true,
			profileId: profile.name,
			sessionId: "one",
			model: row.model,
			nameEdit: () => Promise.reject(new Error("unused")),
			scrapbookNote: () => Promise.reject(new Error("unused")),
		})).find(t => t.name === "essence_save")!;
		const save = (params: object) =>
			tool.execute("call", { reason: "The person asked for it.", ...params } as never, undefined, undefined, ctx);
		const undo = () => reviewChanges(user.ui, profile, bound, client, real, async () => {});
		const file = (name: string) => path.join(bound.path, name);
		const read = (name: string) => fs.readFileSync(file(name), "utf8");

		const id = "stroke:water-the-pears";
		const create = "# Stroke: Water the pears\n\n1. Wait ten minutes.\n";
		await save({ id, create });
		await expect(save({ id, create })).rejects.toThrow("an id that is not taken");
		await save({ id, replace: { old: "ten", new: "five" } });
		expect(read("strokes/water-the-pears.md")).toBe(create.replace("ten", "five"));
		await undo();
		expect(user.text()).toContain("+ 1. Wait ten minutes.");
		expect(user.notices).toEqual(["Undone."]);
		expect(read("strokes/water-the-pears.md")).toBe(create);

		await save({ id: "brush:pump", create: "# Brush: Pump\n\nManual: https://docs.example/pump\n" });
		expect(read("brushes/pump.md")).toContain("docs.example");

		const orchard = { id: "landscape:orchard" };
		const text =
			"# Orchard\nLast updated: 2026-12-28\nTriggers: pears\n\n## What it is\n\nA few trees.\n\n## Now\n\nAll is well.\n";
		await save({ ...orchard, create: text });
		const page = read("landscapes/orchard.md");
		agrees = false;
		await save({ ...orchard, remove: true });
		expect(read("landscapes/orchard.md")).toBe(page);
		agrees = true;
		await save({ ...orchard, remove: true });
		expect(fs.existsSync(file("landscapes/orchard.md"))).toBeFalse();
		await expect(save({ ...orchard, remove: true })).rejects.toThrow("remove one that exists");
		await undo();
		expect(read("landscapes/orchard.md")).toBe(page);
	},
	30_000,
);

test("stale undo preview never retries, and reports the conflict rather than success", async () => {
	const user = operator("Undo history", "u"),
		ops: string[] = [];
	const client = new EssenceClient(async r => {
		ops.push(r.op);
		if (r.op === "history.undo")
			return {
				v: 1,
				id: r.id,
				ok: false,
				error: { code: "conflict", message: "changed" },
			};
		const result =
			r.op === "history.list"
				? {
						items: [
							{
								...row,
								status: "approved",
								transactionId: "old",
								kind: "approve",
							},
						],
						nextOffset: null,
					}
				: {
						transactionId: "old",
						changes: [{ ...change, before: change.after, after: "" }],
					};
		return { v: 1, id: r.id, ok: true, result };
	});
	await reviewChanges(user.ui, profile, bound, client, engine, async () => {
		throw Error();
	});
	expect(ops).toEqual(["history.list", "history.previewUndo", "history.undo"]);
	expect(user.text()).toContain("− - Short replies.");
	expect(user.notices.join(" ")).toContain("No files were overwritten");
});
function turn(signal: AbortSignal, timestamp = 1): SessionStopEvent {
	return {
		type: "session_stop",
		session_id: "one",
		session_file: "/one.jsonl",
		turn_id: 0,
		signal,
		stop_hook_active: false,
		messages: [{ role: "user", timestamp, attribution: "user", content: "Hello" }],
		last_assistant_message: {
			role: "assistant",
			stopReason: "stop",
			content: [{ type: "text", text: "Here is the report." }],
		},
	} as SessionStopEvent;
}
test("a visible correction happens once; disabled and compatibility-owned checks cannot continue", async () => {
	let enabled = true,
		evaluations = 0;
	const c = companion(r => {
		if (r.op === "check.list")
			return {
				baseHash: "x",
				rules: [{ id: "no-farewell", reason: "Omit farewell.", enabled }],
			};
		expect(r.op).toBe("check.evaluate");
		expect(r.args.enabledIds).toEqual(["no-farewell"]);
		evaluations++;
		return { fired: { id: "no-farewell", reason: "Omit farewell." } };
	});
	const owners = new LearningOwners(),
		checks = new NativeChecks(profile, c, owners, Settings.isolated()),
		user = operator("", "");
	checks.activate(bound, engine);
	const e = turn(new AbortController().signal);
	expect(await checks.settle(e, user.ui)).toMatchObject({
		continue: true,
		additionalContext: expect.stringContaining("Omit farewell."),
	});
	expect(await checks.settle({ ...e, stop_hook_active: true }, user.ui)).toBeUndefined();
	expect(await checks.settle(e, user.ui)).toBeUndefined();
	expect(user.notices).toEqual([]);
	expect(profile.read()).toMatchObject({
		checks: { last: { id: "no-farewell", outcome: "completed" } },
	});
	enabled = false;
	expect(await checks.settle(turn(e.signal, 2), user.ui)).toBeUndefined();
	enabled = true;
	owners.declare("Stop", "trusted:one", "Imported stop");
	expect(await checks.settle(turn(e.signal, 3), user.ui)).toBeUndefined();
	checks.activate();
	expect(await checks.settle(turn(e.signal, 4), user.ui)).toBeUndefined();
	expect(evaluations).toBe(1);
});
test("interrupt during evaluation does not request or record a correction", async () => {
	const abort = new AbortController();
	const checks = new NativeChecks(
		profile,
		companion(r => {
			if (r.op === "check.list")
				return {
					baseHash: "x",
					rules: [{ id: "no-farewell", reason: "Omit farewell.", enabled: true }],
				};
			abort.abort();
			return { fired: { id: "no-farewell", reason: "Omit farewell." } };
		}),
		new LearningOwners(),
		Settings.isolated(),
	);
	checks.activate(bound, engine);
	expect(await checks.settle(turn(abort.signal), operator("", "").ui)).toBeUndefined();
	expect(profile.read()).toEqual(bound);
});

test("main-session settlement actually streams one corrected reply, then none after disabling the rule", async () => {
	let enabled = true;
	const checks = new NativeChecks(
		profile,
		companion(r =>
			r.op === "check.list"
				? {
						baseHash: "x",
						rules: [{ id: "no-recap", enabled, reason: "Skip recaps." }],
					}
				: { fired: { id: "no-recap", reason: "Skip recaps." } },
		),
		new LearningOwners(),
		Settings.isolated(),
	);
	checks.activate(bound, engine);
	const ui = operator("", "");
	const manager = SessionManager.create(root, path.join(root, "sessions"));
	const runner = await harness.extensions(pi => {
		onNewCheckInput(pi, () => checks);
		pi.on("session_stop", e => checks.settle(e, ui.ui));
	}, manager);
	const { session, mock } = harness.create({
		sessionManager: manager,
		extensionRunner: runner,
		defaultRole: true,
		tools: [stubTool("orchard")],
		mock: {
			responses: [
				{ content: ["First reply"], stopReason: "stop" },
				{ content: ["Revised reply"], stopReason: "stop" },
				{ content: ["Next reply"], stopReason: "stop" },
			],
		},
	});
	await session.prompt("First turn");
	await session.waitForIdle();
	expect(session.getLastAssistantMessage()?.content).toContainEqual(
		expect.objectContaining({ type: "text", text: "Revised reply" }),
	);
	expect(profile.read()).toMatchObject({
		checks: { last: { id: "no-recap", outcome: "completed" } },
	});
	enabled = false;
	await session.prompt("Next turn");
	await session.waitForIdle();
	expect(mock.calls).toHaveLength(3);
	expect(mock.calls.map(c => c.context.tools?.map(t => t.name) ?? [])).toEqual([["orchard"], [], ["orchard"]]);
	expect(session.getLastAssistantMessage()?.content).toContainEqual(
		expect.objectContaining({ type: "text", text: "Next reply" }),
	);
});

test("canceling a retry sends nothing; confirming requeues only the selected failed range", async () => {
	const stat = fs.statSync(bound.path, { bigint: true });
	const grant = {
		revision: "generation",
		provider: "offline",
		id: "fixture",
		origin: "http://localhost",
		baseUrl: "http://localhost/v1",
		scope: "work",
		storeId: `${stat.dev}:${stat.ino}`,
		owners: {},
		policy: "review",
		route: {
			api: "openai-completions",
			endpoint: "http://localhost/v1/chat/completions",
			wireModel: "fixture",
			headerHash: "0".repeat(64),
		},
	} as const;
	const saved = { ...bound, mode: "fresh", learning: grant } as const;
	await profile.save(bound, saved);
	let confirm = false;
	const ctx = {
		mode: "tui",
		hasUI: true,
		isIdle: () => false,
		sessionManager: SessionManager.create(root, path.join(root, "retry-sessions")),
		ui: {
			select: async (_title: string, options: string[]) => options.find(o => o.includes("second-session")),
			confirm: async (title: string, message: string) => {
				expect(title).toContain("second-session");
				expect(message).toContain("offline/fixture");
				return confirm;
			},
			notify() {},
		},
	} as unknown as ExtensionContext;
	const runtime = new LearningRuntime(
		profile,
		companion(() => {
			throw Error("No provider calls during review");
		}),
		new LearningOwners(),
	);
	await runtime.start(ctx, saved, {
		...engine,
		capabilities: { ...engine.capabilities, synthesis: 3 },
	});
	try {
		const queue = new LearningQueue(path.dirname(profile.file), profile.learningKey());
		for (const sessionId of ["first-session", "second-session"]) {
			queue.enqueue(
				{
					sessionId,
					branchId: "main",
					profileId: profile.name,
					storeId: grant.storeId,
					revision: grant.revision,
					locator: path.join(root, "journal.jsonl"),
					sourceId: "1:2",
					proof: "a".repeat(64),
					start: 0,
					end: 0,
					firstId: "msg",
					lastId: "msg",
				},
				() => "msg",
			);
			expect(queue.finish(queue.next(grant.revision)!, "ready", "provider_failure")).toBeTrue();
		}
		await runtime.retry(ctx, saved);
		expect(queue.next(grant.revision)).toBeNull();
		confirm = true;
		await runtime.retry(ctx, saved);
		expect(queue.next(grant.revision)?.sessionId).toBe("second-session");
		const retry = queue.next(grant.revision)!;
		queue.enqueue({ ...retry, start: 1, end: 1, firstId: "later", lastId: "later" }, () => "later");
		expect(queue.list(grant.revision).map(w => [w.start, w.end])).toEqual([
			[0, 0],
			[1, 1],
		]);
		expect(queue.list(grant.revision, "failed").map(w => w.sessionId)).toEqual(["first-session"]);
	} finally {
		runtime.stop();
	}
});

test("a consent revocation during rule listing prevents delivery of reply text", async () => {
	const ops: string[] = [];
	const client = companion(async r => {
		ops.push(r.op);
		await profile.save(bound, { mode: "off" });
		return {
			baseHash: "x",
			rules: [{ id: "rule", reason: "Change.", enabled: true }],
		};
	});
	const checks = new NativeChecks(profile, client, new LearningOwners(), Settings.isolated());
	checks.activate(bound, engine);
	await expect(checks.settle(turn(new AbortController().signal), operator("", "").ui)).rejects.toThrow(
		"Profile changed",
	);
	expect(ops).toEqual(["check.list"]);
});

test("local checks correct first without calling the companion; the menu can turn them off", async () => {
	const ops: string[] = [];
	const settings = Settings.isolated();
	const checks = new NativeChecks(
		profile,
		companion(r => {
			ops.push(r.op);
			expect(r.op).toBe("check.list");
			return { baseHash: "x", rules: [] };
		}),
		new LearningOwners(),
		settings,
	);
	checks.activate(bound, engine);
	const e = turn(new AbortController().signal);
	const reply = {
		...e,
		last_assistant_message: {
			...e.last_assistant_message!,
			content: [{ type: "text", text: "- **Read-only:** Contents, Metadata" }],
		},
	} as SessionStopEvent;
	const ui = operator("", "").ui;
	expect(await checks.settle(reply, ui)).toMatchObject({
		continue: true,
		textOnly: true,
		caughtBy: "unsourced-settings",
	});
	expect(ops).toEqual([]);
	await checks.settle({ ...reply, stop_hook_active: true }, ui);
	const select = (async (_title: string, options: string[]) =>
		options.find(option => option.endsWith("unsourced-settings (built-in)")) ??
		"Turn rule off") as ExtensionUIContext["select"];
	await checks.menu({ ...ui, select }, profile.read() as Bound, engine);
	expect(cfgEssenceBuiltinOff.get(settings)).toEqual(["unsourced-settings"]);
	expect(await checks.settle({ ...reply, messages: turn(e.signal, 2).messages }, ui)).toBeUndefined();
	expect(ops).toEqual(["check.list", "check.list"]);
});

test("an unsolicited tool call cannot execute or extend a text-only correction", async () => {
	const manager = SessionManager.create(root, path.join(root, "no-tools"));
	let requested = false;
	const runner = await harness.extensions(pi => {
		pi.on("session_stop", () => {
			if (requested) return;
			requested = true;
			return {
				continue: true,
				textOnly: true,
				additionalContext: "Revise once.",
			};
		});
	}, manager);
	let executed = false;
	const { session, mock } = harness.create({
		sessionManager: manager,
		extensionRunner: runner,
		defaultRole: true,
		tools: [
			stubTool("orchard", async () => {
				executed = true;
				return { content: [{ type: "text", text: "ran" }] };
			}),
		],
		mock: {
			responses: [
				{ content: ["First answer"] },
				{ content: [{ type: "toolCall", name: "orchard", arguments: {} }] },
			],
		},
	});
	await session.prompt("Finished?");
	await session.waitForIdle();
	expect(mock.calls).toHaveLength(2);
	expect(executed).toBeFalse();
});
