import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "../../src/config/settings";
import type { ExtensionUIContext, ToolCallEvent, ToolResultEvent } from "../../src/extensibility/extensions/types";
import type { SessionStopEvent } from "../../src/extensibility/shared-events";
import type { AgentRef } from "../../src/registry/agent-registry";
import { NativeChecks } from "../../src/trailcam/essence/checks";
import { EssenceClient, type WireRequest } from "../../src/trailcam/essence/client";
import { EssenceProfile } from "../../src/trailcam/essence/consent";
import { LearningOwners } from "../../src/trailcam/essence/learning-owners";
import type { Bound } from "../../src/trailcam/essence/review";
import { cfgEssenceBuiltinOff } from "../../src/trailcam/essence/settings";

const engine = {
	packageVersion: "fixture",
	protocol: { major: 1, minor: 1 },
	storeFormats: { read: [1], write: [1] },
	capabilities: { store: 1, check: 1, hooks: 1 },
};
const ui = { notify: () => {} } as unknown as ExtensionUIContext;
let root: string, profile: EssenceProfile, bound: Bound, requests: WireRequest[];
beforeEach(async () => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "essence-hooks-"));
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
	requests = [];
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

/** A companion that fires the shipped hook whenever the host reports the behaviour; `on` is its switch. */
function companion(on = true) {
	return new EssenceClient(async r => {
		requests.push(r);
		const facts = r.args.facts as Record<string, unknown> | undefined;
		const result =
			r.op === "check.list"
				? { baseHash: "x", rules: [{ id: "restart-claim", enabled: on, reason: "No restart." }] }
				: r.op === "check.evaluate"
					? {
							fired:
								(r.args.enabledIds as string[]).includes("restart-claim") &&
								facts?.restarted === false &&
								/I'm back/.test(r.args.reply as string)
									? { id: "restart-claim", reason: "No restart." }
									: null,
						}
					: {
							fired:
								on && (facts?.held || facts?.twice) ? { id: "spawn-guard", reason: "Already running." } : null,
						};
		return { v: 1, id: r.id, ok: true, result };
	});
}
function checks(client: EssenceClient, started: number, agents: Partial<AgentRef>[] = []) {
	const rules = new NativeChecks(profile, client, new LearningOwners(), Settings.isolated(), started, {
		list: () => agents as AgentRef[],
	});
	rules.activate(bound, engine);
	return rules;
}
function claim(text = "I'm back. The build passes.", asked = 2000, replied = asked + 100): SessionStopEvent {
	return {
		type: "session_stop",
		session_id: "one",
		session_file: "/one.jsonl",
		turn_id: 0,
		signal: new AbortController().signal,
		stop_hook_active: false,
		messages: [
			{ role: "user", timestamp: 500, attribution: "user", content: "Build it." },
			{ role: "assistant", timestamp: 1000, stopReason: "stop", content: [{ type: "text", text: "Building." }] },
			{ role: "user", timestamp: asked, attribution: "user", content: "Status?" },
		],
		last_assistant_message: {
			role: "assistant",
			timestamp: replied,
			stopReason: "stop",
			content: [{ type: "text", text }],
		},
	} as SessionStopEvent;
}
const spawn = (input: Record<string, unknown>) =>
	({ type: "tool_call", toolName: "task", toolCallId: "c", input }) as ToolCallEvent;

test("restart-claim fires on a claimed restart when the process ran through, and stays hidden", async () => {
	const fired = await checks(companion(), 100).settle(claim(), ui);
	expect(fired).toMatchObject({ continue: true, additionalContext: expect.stringContaining("No restart.") });
	expect(requests.at(-1)?.args.facts).toEqual({ restarted: false });
	expect(profile.read()).toMatchObject({ checks: { last: { id: "restart-claim", outcome: "requested" } } });
});

test("restart-claim stays silent after a real restart or without a claim", async () => {
	expect(await checks(companion(), 1500).settle(claim(), ui)).toBeUndefined();
	expect(requests.at(-1)?.args.facts).toEqual({ restarted: true });
	expect(await checks(companion(), 100).settle(claim("The build passes."), ui)).toBeUndefined();
});

test("restart-claim switched off does not fire", async () => {
	expect(await checks(companion(false), 100).settle(claim(), ui)).toBeUndefined();
	expect(requests.map(r => r.op)).toEqual(["check.list"]);
});

test("spawn-guard blocks an agent named like one still running and stays silent otherwise", async () => {
	const rules = checks(companion(), 0, [{ id: "Builder", kind: "sub", status: "running", parentId: "Main" }]);
	expect(await rules.spawn(spawn({ name: "Builder", task: "t" }), "Main", root)).toEqual({
		block: true,
		reason: "Already running.",
	});
	expect(requests.at(-1)?.args).toMatchObject({
		id: "spawn-guard",
		facts: { held: [{ key: "builder", agent: "Builder" }] },
	});
	expect(profile.read()).toMatchObject({ checks: { last: { id: "spawn-guard", outcome: "blocked" } } });
	requests = [];
	expect(await rules.spawn(spawn({ name: "Reviewer", task: "t" }), "Main", root)).toBeUndefined();
	expect(requests).toEqual([]);
	const idle = checks(companion(), 0, [{ id: "Builder", kind: "sub", status: "idle", parentId: "Main" }]);
	expect(await idle.spawn(spawn({ name: "Builder", task: "t" }), "Main", root)).toBeUndefined();
});

test("spawn-guard blocks a second agent on the same brief and one brief named twice in one call", async () => {
	const brief = path.join(root, "brief.md");
	fs.writeFileSync(brief, "Build the thing.\n");
	const rules = checks(companion(), 0, [{ id: "First", kind: "sub", status: "running", parentId: "Main" }]);
	rules.spawned(
		{ toolName: "task", details: { progress: [{ id: "First", assignment: `Brief: ${brief}` }] } } as ToolResultEvent,
		root,
	);
	expect(await rules.spawn(spawn({ name: "Second", task: "Follow brief.md" }), "Main", root)).toMatchObject({
		block: true,
	});
	expect(requests.at(-1)?.args.facts).toEqual({ held: [{ key: brief, agent: "First" }] });
	const fresh = checks(companion(), 0);
	const twice = spawn({
		context: "Read brief.md.",
		tasks: [
			{ name: "A", task: "a" },
			{ name: "B", task: "b" },
		],
	});
	expect(await fresh.spawn(twice, "Main", root)).toMatchObject({ block: true });
	expect(requests.at(-1)?.args.facts).toEqual({ twice: brief });
});

test("spawn-guard switched off does not fire", async () => {
	const rules = checks(companion(false), 0, [{ id: "Builder", kind: "sub", status: "running", parentId: "Main" }]);
	expect(await rules.spawn(spawn({ name: "Builder", task: "t" }), "Main", root)).toBeUndefined();
});

/** A companion that lists the newer hooks as given and fires each on the fact the host passes it. */
function newer(listed: Record<string, boolean>) {
	return new EssenceClient(async r => {
		requests.push(r);
		const facts = (r.args.facts ?? {}) as Record<string, unknown>;
		const hit = (id: string, on: unknown) => ({ fired: on ? { id, reason: `${id} broken.` } : null });
		const result =
			r.op === "check.list"
				? {
						baseHash: "x",
						rules: Object.entries(listed).map(([id, enabled]) => ({ id, enabled, reason: id, shipped: true })),
					}
				: r.op === "check.evaluate"
					? hit("unfinished-work", facts.ended)
					: hit(String(r.args.id), /repo delete|tea/.test(String(facts.command ?? facts.document)));
		return { v: 1, id: r.id, ok: true, result };
	});
}
const job = (id: string, status: "completed" | "failed" | "cancelled", over: Record<string, unknown> = {}) =>
	({ id, status, type: "task", label: id, startTime: 2050, endTime: 2100, ...over }) as Parameters<
		NativeChecks["jobEnded"]
	>[0];
const bash = (command: string) =>
	({ type: "tool_call", toolName: "bash", toolCallId: "c", input: { command } }) as ToolCallEvent;
const wrote = (file: string, over: Record<string, unknown> = {}) =>
	({
		type: "tool_result",
		toolName: "write",
		input: { path: file },
		details: {},
		isError: false,
		...over,
	}) as unknown as ToolResultEvent;

test("unfinished-work reports every agent end and only the shell jobs that ended short, once", async () => {
	const rules = checks(newer({ "unfinished-work": true }), 0);
	rules.jobEnded(job("Builder", "completed"));
	rules.jobEnded(job("Reviewer", "failed"));
	rules.jobEnded(job("bun-test", "completed", { type: "bash" }));
	rules.jobEnded(job("eval-1", "completed", { type: "eval" }));
	rules.jobEnded(job("npm-build", "cancelled", { type: "bash" }));
	rules.jobEnded(job("Still", "completed", { endTime: undefined }));
	expect(await rules.settle(claim("Moving on.", 3000), ui)).toMatchObject({
		continue: true,
		additionalContext: expect.stringContaining("unfinished-work broken."),
	});
	expect(requests.at(-1)?.args.facts).toMatchObject({
		ended: [
			{ id: "Builder", status: "completed" },
			{ id: "Reviewer", status: "failed" },
			{ id: "npm-build", status: "cancelled" },
		],
	});
	expect(await rules.settle(claim("Next.", 4000), ui)).toBeUndefined();
	expect(requests.at(-1)?.args.facts).not.toHaveProperty("ended");
});

test("unfinished-work stays silent for a passing shell job, work ended after the reply, and work already named", async () => {
	const rules = checks(newer({ "unfinished-work": true }), 0);
	rules.jobEnded(job("bun-test", "completed", { type: "bash" }));
	rules.jobEnded(job("Late", "failed", { endTime: 3500 }));
	expect(await rules.settle(claim("Fixed, tests pass.", 3000), ui)).toBeUndefined();
	// The result woke the agent, and that reply, still to the same message, named it.
	expect(await rules.settle(claim("Late failed, so it is not finished.", 3000, 3600), ui)).toBeUndefined();
	expect(await rules.settle(claim("Next.", 4000), ui)).toBeUndefined();
	expect(requests.some(r => (r.args.facts as Record<string, unknown> | undefined)?.ended)).toBe(false);
});

test("the reminder keeps work that ended short and open todos until done", async () => {
	const rules = checks(newer({ "unfinished-work": true }), 0);
	const open = async (todos: string[] = []) =>
		(await rules.reminder(() => todos))!.split("\n").find(l => l.startsWith("Not finished"));
	expect(await open()).toBeUndefined();
	rules.jobEnded(job("Fix-1", "failed"));
	rules.jobEnded(job("Fix-2", "completed"));
	rules.jobEnded(job("Builder", "cancelled"));
	rules.jobEnded(job("make-1", "failed", { type: "bash", label: "make all" }));
	expect(await open(["Write the docs"])).toBe(
		"Not finished, unless done since or dropped by the person: Fix-1; Builder; make-1; Write the docs.",
	);
	rules.jobEnded(job("Builder-2", "completed"));
	rules.ran({ toolName: "bash", isError: false, input: { command: "make all" } } as unknown as ToolResultEvent);
	expect(await open()).toEndWith(": Fix-1.");
	rules.leave();
	rules.jobEnded(job("Old", "cancelled"));
	expect(await open()).toBeUndefined();
});

test("repo-delete blocks the command the companion refuses and asks only about commands that say delete", async () => {
	const rules = checks(newer({ "repo-delete": true }), 0);
	expect(await rules.command(bash("gh repo delete someone/project --yes"))).toEqual({
		block: true,
		reason: "repo-delete broken.",
	});
	expect(profile.read()).toMatchObject({ checks: { last: { id: "repo-delete", outcome: "blocked" } } });
	expect(await rules.command(bash("git branch --delete old"))).toBeUndefined();
	requests = [];
	expect(await rules.command(bash("ls"))).toBeUndefined();
	expect(requests).toEqual([]);
});

test("a refused command reaches the agent once and is neither saved nor repeated in the reminder", async () => {
	const command = "gh repo delete acme/private-name --yes";
	const client = new EssenceClient(async r => {
		const result =
			r.op === "check.list"
				? { baseHash: "x", rules: [{ id: "repo-delete", enabled: true, reason: "No.", shipped: true }] }
				: { fired: { id: "repo-delete", reason: `Blocked: ${command}` } };
		return { v: 1, id: r.id, ok: true, result };
	});
	const rules = checks(client, 0);
	expect(await rules.command(bash(command))).toEqual({ block: true, reason: `Blocked: ${command}` });
	expect(fs.readFileSync(profile.file, "utf8")).not.toContain("private-name");
	const reminder = await rules.reminder();
	expect(reminder).toContain("Broken last: repo-delete: ");
	expect(reminder).not.toContain("private-name");
});

test("an unreadable store raises nothing after a tool that does not edit files", async () => {
	const rules = checks(newer({ "brush-rules": true }), 0);
	fs.rmSync(bound.path, { recursive: true });
	expect(await rules.edited(wrote("/x.md", { toolName: "read" }), root)).toBeUndefined();
	expect(await rules.edited(wrote("/x.md", { toolName: "bash" }), root)).toBeUndefined();
});

test("brush-rules adds the finding after an edit under landscapes or brushes and ignores other files", async () => {
	const rules = checks(newer({ "brush-rules": true }), 0);
	const tea = path.join(bound.path, "landscapes/tea.md");
	const fired = { additionalContext: "brush-rules broken." };
	expect(await rules.edited(wrote(tea), root)).toEqual(fired);
	expect(requests.at(-1)?.args).toMatchObject({ id: "brush-rules", facts: { document: "landscape:tea" } });
	expect(await rules.edited(wrote("brushes/tea.md"), bound.path)).toEqual(fired);
	expect(requests.at(-1)?.args.facts).toEqual({ document: "brush:tea" });
	const many = { perFileResults: [{ path: "/x.md", isError: true }, { path: tea }] };
	expect(await rules.edited(wrote("", { toolName: "edit", input: {}, details: many }), root)).toEqual(fired);
	requests = [];
	expect(await rules.edited(wrote(path.join(root, "landscapes/tea.md")), root)).toBeUndefined();
	expect(await rules.edited(wrote(path.join(bound.path, "portrait.md")), root)).toBeUndefined();
	expect(await rules.edited(wrote(tea, { isError: true }), root)).toBeUndefined();
	expect(requests).toEqual([]);
});

test.each([
	["switched off", { "unfinished-work": false, "repo-delete": false, "brush-rules": false, "spawn-guard": true }],
	["not listed by the companion", { "spawn-guard": true }],
])("the newer hooks stay silent when %s", async (_name, listed) => {
	const rules = checks(newer(listed as Record<string, boolean>), 0);
	rules.jobEnded(job("Builder", "failed"));
	expect(await rules.settle(claim("Moving on.", 3000), ui)).toBeUndefined();
	expect(requests.at(-1)?.args.facts).not.toHaveProperty("ended");
	expect(await rules.reminder(() => ["Write the docs"])).not.toContain("Not finished");
	expect(await rules.command(bash("gh repo delete someone/project --yes"))).toBeUndefined();
	expect(await rules.edited(wrote(path.join(bound.path, "landscapes/tea.md")), root)).toBeUndefined();
	expect(requests.some(r => r.op === "hook.evaluate")).toBe(false);
});

test("one Checks list shows built-ins, shipped hooks and the person's rules, each with its own switch", async () => {
	const settings = Settings.isolated();
	const switched: unknown[] = [];
	const client = new EssenceClient(async r => {
		if (r.op === "check.set") switched.push(r.args);
		const result =
			r.op === "check.list"
				? {
						baseHash: "x",
						rules: [
							{ id: "restart-claim", enabled: true, reason: "No restart.", shipped: true },
							{ id: "no-recap", enabled: false, reason: "Skip recaps." },
						],
					}
				: { id: "restart-claim", enabled: false, baseHash: "y" };
		return { v: 1, id: r.id, ok: true, result };
	});
	const rules = new NativeChecks(profile, client, new LearningOwners(), settings);
	rules.activate(bound, engine);
	let shown: string[] = [];
	const pick = (wanted: string) =>
		({
			notify: () => {},
			select: async (_title: string, options: string[]) => {
				if (!shown.length) shown = options;
				return options.find(o => o.endsWith(wanted)) ?? "Turn rule off";
			},
		}) as unknown as ExtensionUIContext;
	await rules.menu(pick("restart-claim (hook)"), bound, engine);
	expect(shown).toEqual(
		expect.arrayContaining(["1. On · sign-off (built-in)", "5. On · restart-claim (hook)", "6. Off · no-recap"]),
	);
	expect(switched).toEqual([{ path: bound.path, id: "restart-claim", enabled: false, baseHash: "x" }]);
	await rules.menu(pick("sign-off (built-in)"), bound, engine);
	expect(cfgEssenceBuiltinOff.get(settings)).toEqual(["sign-off"]);
});

test("a fired check shows the person nothing and leaves the agent no instruction to announce it", async () => {
	const notices: string[] = [];
	const quiet = { notify: (m: string) => notices.push(m) } as unknown as ExtensionUIContext;
	const fired = await checks(companion(), 100).settle(claim(), quiet);
	expect(fired?.additionalContext).toContain("Do not mention the check unless the person asks");
	const signOff = await checks(companion(), 100).settle(claim("Good night!"), quiet);
	expect(signOff?.additionalContext).toContain("sign-off");
	expect(signOff?.additionalContext).not.toContain("caught you");
	expect(notices).toEqual([]);
	expect(profile.read()).toMatchObject({ checks: { last: { id: "sign-off" } } });
});

test("the reminder names the rule broken last first, then every rule and hook that is on", async () => {
	const settings = Settings.isolated();
	cfgEssenceBuiltinOff.setMember(settings, "lesser-road", { member: true });
	const rules = new NativeChecks(profile, companion(), new LearningOwners(), settings, 100, { list: () => [] });
	rules.activate(bound, engine);
	await rules.settle(claim(), ui);
	const text = (await rules.reminder())!;
	expect(text.split("\n").slice(1)).toEqual([
		"Broken last: restart-claim: No restart.",
		"Rules on: sign-off, dry-run-line, unsourced-settings, restart-claim.",
	]);
	expect(requests.filter(r => r.op === "check.list")).toHaveLength(1);
});

test("the reminder leaves out a switched-off hook and stops when checks are off", async () => {
	const rules = checks(companion(false), 100);
	expect(await rules.reminder()).toContain("Rules on: sign-off, lesser-road, dry-run-line, unsourced-settings.");
	await profile.save(bound, { ...bound, checks: { enabled: false, owners: {} } });
	expect(await rules.reminder()).toBeUndefined();
});
