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
function claim(text = "I'm back. The build passes."): SessionStopEvent {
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
			{ role: "user", timestamp: 2000, attribution: "user", content: "Status?" },
		],
		last_assistant_message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] },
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
