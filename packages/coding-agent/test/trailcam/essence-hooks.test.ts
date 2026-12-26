import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "../../src/config/settings";
import type { ExtensionUIContext, ToolResultEvent } from "../../src/extensibility/extensions/types";
import type { SessionStopEvent } from "../../src/extensibility/shared-events";
import { NativeChecks } from "../../src/trailcam/essence/checks";
import { EssenceClient, type WireRequest } from "../../src/trailcam/essence/client";
import { EssenceProfile } from "../../src/trailcam/essence/consent";
import { LearningOwners } from "../../src/trailcam/essence/learning-owners";
import type { Bound } from "../../src/trailcam/essence/review";
import { cfgEssenceBuiltinOff } from "../../src/trailcam/essence/settings";
import { hooksFilePath } from "../../src/trailcam/hooks/file";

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

function checks(client: EssenceClient) {
	const rules = new NativeChecks(profile, client, new LearningOwners(), Settings.isolated(), root);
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
					: hit(String(r.args.id), /tea/.test(String(facts.document)));
		return { v: 1, id: r.id, ok: true, result };
	});
}
const job = (id: string, status: "completed" | "failed" | "cancelled", over: Record<string, unknown> = {}) =>
	({ id, status, type: "task", label: id, startTime: 2050, endTime: 2100, ...over }) as Parameters<
		NativeChecks["jobEnded"]
	>[0];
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
	const rules = checks(newer({ "unfinished-work": true }));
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
	const rules = checks(newer({ "unfinished-work": true }));
	rules.jobEnded(job("bun-test", "completed", { type: "bash" }));
	rules.jobEnded(job("Late", "failed", { endTime: 3500 }));
	expect(await rules.settle(claim("Fixed, tests pass.", 3000), ui)).toBeUndefined();
	// The result woke the agent, and that reply, still to the same message, named it.
	expect(await rules.settle(claim("Late failed, so it is not finished.", 3000, 3600), ui)).toBeUndefined();
	expect(await rules.settle(claim("Next.", 4000), ui)).toBeUndefined();
	expect(requests.some(r => (r.args.facts as Record<string, unknown> | undefined)?.ended)).toBe(false);
});

test("the reminder keeps work that ended short and open todos until done", async () => {
	const rules = checks(newer({ "unfinished-work": true }));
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

test("an unreadable store raises nothing after a tool that does not edit files", async () => {
	const rules = checks(newer({ "brush-rules": true }));
	fs.rmSync(bound.path, { recursive: true });
	expect(await rules.edited(wrote("/x.md", { toolName: "read" }), root)).toBeUndefined();
	expect(await rules.edited(wrote("/x.md", { toolName: "bash" }), root)).toBeUndefined();
});

test("brush-rules adds the finding after an edit under landscapes or brushes and ignores other files", async () => {
	const rules = checks(newer({ "brush-rules": true }));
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

test("brush-rules is told only the long lines an edit wrote, in full and within the companion's limit", async () => {
	const rules = checks(newer({ "brush-rules": true }));
	const tea = path.join(bound.path, "landscapes/tea.md");
	const [kept, added, wide] = ["k".repeat(700), `- ${"a|".repeat(350)}`, "é".repeat(2_000)];
	const written = () => (requests.at(-1)!.args.facts as { written?: string }).written;
	const edit = (diff: string) =>
		rules.edited(wrote("", { toolName: "edit", input: {}, details: { path: tea, diff } }), root);
	await edit(`@@ -1,3 +1,3 @@\n 1|${kept}\n-2|${kept}\n+2|${added}\n+3|short`);
	expect(written()).toBe(added);
	await edit("+2|short");
	expect(written()).toBeUndefined();
	await rules.edited(wrote(tea, { input: { path: tea, content: `# Tea\n${added}\n${kept}\n` } }), root);
	expect(written()).toBe(`${added}\n${kept}`);
	// Each é takes six bytes in the companion's count, so only one of these lines fits beside the short ones.
	const content = [wide, wide, added].join("\n");
	await rules.edited(wrote(tea, { input: { path: tea, content } }), root);
	expect(written()).toBe(`${wide}\n${added}`);
});

test("essence-brush-rules switched off in hooks.yml asks the companion nothing", async () => {
	await Bun.write(hooksFilePath(root), "trailcam:\n  essence-brush-rules: off\n");
	const rules = checks(newer({ "brush-rules": true }));
	expect(await rules.edited(wrote(path.join(bound.path, "landscapes/tea.md")), root)).toBeUndefined();
	expect(requests).toEqual([]);
});

test.each([
	["switched off", { "unfinished-work": false, "brush-rules": false }],
	["not listed by the companion", {}],
])("the companion's hooks stay silent when %s", async (_name, listed) => {
	const rules = checks(newer(listed as Record<string, boolean>));
	rules.jobEnded(job("Builder", "failed"));
	expect(await rules.settle(claim("Moving on.", 3000), ui)).toBeUndefined();
	expect(requests.some(r => (r.args.facts as Record<string, unknown> | undefined)?.ended)).toBe(false);
	expect(await rules.reminder(() => ["Write the docs"])).not.toContain("Not finished");
	expect(await rules.edited(wrote(path.join(bound.path, "landscapes/tea.md")), root)).toBeUndefined();
	expect(requests.some(r => r.op === "hook.evaluate")).toBe(false);
});

test("the Checks list has a switch for each built-in, companion hook and own rule, and none for what /hooks switches", async () => {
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
							{ id: "spawn-guard", enabled: true, reason: "Running.", shipped: true },
							{ id: "unfinished-work", enabled: true, reason: "Not named.", shipped: true },
							{ id: "repo-delete", enabled: true, reason: "No.", shipped: true },
							{ id: "brush-rules", enabled: true, reason: "Problems.", shipped: true },
							{ id: "no-recap", enabled: false, reason: "Skip recaps." },
						],
					}
				: { id: "unfinished-work", enabled: false, baseHash: "y" };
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
	await rules.menu(pick("unfinished-work (hook)"), bound, engine);
	expect(shown.slice(-5)).toEqual([
		"1. On · unsourced-settings (built-in)",
		"2. On · unfinished-work (hook)",
		"3. On · brush-rules (hook)",
		"4. Off · no-recap",
		"Back",
	]);
	expect(switched).toEqual([{ path: bound.path, id: "unfinished-work", enabled: false, baseHash: "x" }]);
	await rules.menu(pick("unsourced-settings (built-in)"), bound, engine);
	expect(cfgEssenceBuiltinOff.get(settings)).toEqual(["unsourced-settings"]);
});

test("a fired check shows the person nothing and leaves the agent no instruction to announce it", async () => {
	const notices: string[] = [];
	const quiet = { notify: (m: string) => notices.push(m) } as unknown as ExtensionUIContext;
	const sent = await checks(newer({})).settle(claim("- **Read-only:** Contents, Metadata"), quiet);
	expect(sent?.additionalContext).toContain("unsourced-settings");
	expect(sent?.additionalContext).toContain("Do not mention the check unless the person asks");
	expect(sent?.additionalContext).not.toContain("caught you");
	expect(notices).toEqual([]);
	expect(profile.read()).toMatchObject({ checks: { last: { id: "unsourced-settings" } } });
});

test("the reminder names the rule broken last first, then every rule and hook that is on", async () => {
	const settings = Settings.isolated();
	const listed = { "restart-claim": true, "unfinished-work": true, "brush-rules": true };
	const rules = new NativeChecks(profile, newer(listed), new LearningOwners(), settings, root);
	rules.activate(bound, engine);
	rules.jobEnded(job("Builder", "failed"));
	await rules.settle(claim("Moving on.", 3000), ui);
	const lines = async () => (await rules.reminder())!.split("\n").slice(1, 3);
	expect(await lines()).toEqual([
		"Broken last: unfinished-work: unfinished-work broken.",
		"Rules on: unsourced-settings, unfinished-work, brush-rules.",
	]);
	expect(requests.filter(r => r.op === "check.list")).toHaveLength(1);
	await Bun.write(hooksFilePath(root), "trailcam:\n  essence-brush-rules: off\n");
	expect((await lines())[1]).not.toContain("brush-rules");
});

test("the reminder does not repeat a check that no longer exists", async () => {
	const last = { token: "t", id: "sign-off", reason: "You signed off.", outcome: "completed" } as const;
	await profile.save(bound, { ...bound, checks: { enabled: true, owners: {}, last } } as Bound);
	expect(await checks(newer({})).reminder()).not.toContain("sign-off");
});

test("the reminder leaves out a switched-off hook and stops when checks are off", async () => {
	const rules = checks(newer({ "unfinished-work": false }));
	expect(await rules.reminder()).toContain("Rules on: unsourced-settings.");
	await profile.save(bound, { ...bound, checks: { enabled: false, owners: {} } });
	expect(await rules.reminder()).toBeUndefined();
});
