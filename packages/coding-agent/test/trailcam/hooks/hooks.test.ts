import { afterEach, beforeEach, expect, test } from "bun:test";
import { ExtensionRuntime } from "@thesiclab/trailcam-coding-agent/extensibility/extensions/loader";
import type { ExtensionAPI } from "@thesiclab/trailcam-coding-agent/extensibility/extensions/types";
import { EventBus } from "@thesiclab/trailcam-coding-agent/utils/event-bus";
import { TempDir } from "@thesiclab/trailcam-utils";
import { bindToolHooks, enableHooks, sessionHooks } from "../../../src/trailcam/hooks";
import { hooksFilePath, readUserHooks } from "../../../src/trailcam/hooks/file";

type Handler = (event: object, ctx: object) => unknown;
let dir: TempDir;
beforeEach(() => {
	dir = TempDir.createSync("trailcam-hooks-");
	enableHooks(dir.path());
});
afterEach(async () => {
	enableHooks(undefined);
	await dir.remove();
});

const write = (text: string) => Bun.write(hooksFilePath(dir.path()), text);
const read = (name: string) => Bun.file(dir.join(name)).json();

/** The hooks as a main session or a started agent binds them. */
async function open(kind: "main" | "sub" = "main") {
	const handlers = new Map<string, Handler[]>();
	const add = (name: string, handler: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), handler]);
	const messages: { content: string }[] = [];
	const notices: string[] = [];
	const picks: ((options: string[]) => string | undefined)[] = [];
	const titles: string[] = [];
	const commands = new Map<string, (args: string, ctx: object) => Promise<void>>();
	const ctx = {
		cwd: dir.path(),
		hasUI: true,
		agent: { kind },
		ui: {
			notify: (text: string) => notices.push(text),
			select: async (title: string, options: string[]) => {
				titles.push(title);
				return picks.shift()?.(options);
			},
		},
		sessionManager: { getSessionId: () => "s", getSessionFile: () => undefined, getBranch: () => [] },
	};
	const runtime = new ExtensionRuntime();
	Object.assign(runtime, { sendMessage: (message: { content: string }) => messages.push(message) });
	for (const extension of await bindToolHooks(dir.path(), new EventBus(), runtime, async () => {})) {
		for (const [name, list] of extension.handlers) for (const handler of list) add(name, handler as Handler);
	}
	if (kind === "main") {
		await sessionHooks(dir.path(), { PATH: process.env.PATH })({
			on: add,
			logger: { info() {} },
			sendMessage: (message: { content: string }) => messages.push(message),
			registerCommand: (name: string, command: { handler: (args: string, ctx: object) => Promise<void> }) =>
				commands.set(name, command.handler),
		} as unknown as ExtensionAPI);
	}
	async function emit(name: string, event: object = {}) {
		let answer: unknown;
		for (const handler of handlers.get(name) ?? []) answer = (await handler(event, ctx)) ?? answer;
		return answer as { block?: boolean; reason?: string; handled?: boolean } | undefined;
	}
	return {
		emit,
		messages,
		notices,
		titles,
		bash: (command: string) => emit("tool_call", { toolName: "bash", toolCallId: "t", input: { command } }),
		hooks: (...choices: ((options: string[]) => string | undefined)[]) => {
			picks.push(...choices);
			return commands.get("hooks")!("", ctx);
		},
	};
}

const reply = { role: "assistant", timestamp: 1, content: [{ type: "text", text: "Done." }] };
const events: [when: string, emit: string, event: object, seen: object][] = [
	["session-start", "session_start", {}, { hook_event_name: "SessionStart", source: "startup" }],
	["message", "input", { source: "interactive", text: "hi" }, { hook_event_name: "UserPromptSubmit", prompt: "hi" }],
	[
		"before-tool",
		"tool_call",
		{ toolName: "bash", toolCallId: "t", input: { command: "ls" } },
		{ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } },
	],
	[
		"after-tool",
		"tool_result",
		{ toolName: "bash", toolCallId: "t", input: {}, content: [], isError: false },
		{ hook_event_name: "PostToolUse", tool_name: "Bash" },
	],
	[
		"reply",
		"agent_end",
		{ messages: [{ role: "user", content: "go" }, reply] },
		{ hook_event_name: "Stop", last_assistant_message: "Done." },
	],
	["before-compact", "auto_compaction_start", {}, { hook_event_name: "PreCompact", trigger: "auto" }],
	["session-end", "session_shutdown", {}, { hook_event_name: "SessionEnd" }],
];

test.each(events)(
	"a %s hook reads its event and its settings; only tool hooks reach a started agent",
	async (...row) => {
		const [when, name, event, seen] = row;
		await write(
			`hooks:\n  - name: mine\n    when: ${when}\n    run: cat > seen.json\n    settings:\n      keep: [a, 2]\n`,
		);
		await (await open("sub")).emit(name, event);
		expect(await Bun.file(dir.join("seen.json")).exists()).toBe(when === "before-tool" || when === "after-tool");
		await (await open()).emit(name, event);
		expect(await read("seen.json")).toMatchObject({ ...seen, settings: { keep: ["a", 2] } });
	},
);

test("after-tool stays quiet after a tool that failed", async () => {
	await write("hooks:\n  - name: mine\n    when: after-tool\n    run: touch ran\n");
	const { emit } = await open();
	await emit("tool_result", { toolName: "bash", toolCallId: "t", input: {}, content: [], isError: true });
	expect(await Bun.file(dir.join("ran")).exists()).toBe(false);
});

test("match picks the tool, by either spelling of its name", async () => {
	await write("hooks:\n  - name: mine\n    when: before-tool\n    match: bash|^Ed\n    run: echo no >&2; exit 2\n");
	const { emit, bash } = await open();
	const call = (toolName: string) => emit("tool_call", { toolName, toolCallId: "t", input: {} });
	expect(await bash("ls")).toEqual({ block: true, reason: "no" });
	expect(await call("edit")).toMatchObject({ block: true });
	expect(await call("read")).toBeUndefined();
});

test("a hook that fails or runs out of time lets the tool run, unless if-it-fails is block", async () => {
	const hook = (run: string, rest = "") =>
		write(`hooks:\n  - name: slow\n    when: before-tool\n    run: ${run}\n    timeout: 0.2\n${rest}`);
	const { bash } = await open();
	const block = "    if-it-fails: block\n";
	await hook("exit 1");
	expect(await bash("ls")).toBeUndefined();
	await hook("exit 1", block);
	expect((await bash("ls"))?.reason).toContain('slow failed; blocking because if-it-fails is "block"');
	await hook("sleep 5");
	expect(await bash("ls")).toBeUndefined();
	await hook("sleep 5", block);
	expect((await bash("ls"))?.reason).toContain("slow timed out");
});

test("a module hook loads as an extension, sees only tools in a started agent, and stops when switched off", async () => {
	await Bun.write(
		dir.join("mine.ts"),
		`export default pi => {
	pi.on("tool_call", () => ({ block: true, reason: "module says no" }));
	pi.on("session_start", (_event, ctx) => ctx.ui.notify("module started"));
};`,
	);
	const source = "hooks:\n  - name: mine\n    file: mine.ts\n";
	await write(source);
	const main = await open();
	const started = await open("sub");
	for (const session of [main, started]) {
		await session.emit("session_start");
		expect(await session.bash("ls")).toEqual({ block: true, reason: "module says no" });
	}
	expect([main.notices, started.notices]).toEqual([["module started"], []]);
	await write(`${source}    switch: off\n`);
	expect(await started.bash("ls")).toBeUndefined();
});

test("while hooks.yml is broken, guards keep the last good switches, own hooks stop, and a notice names the line", async () => {
	const good =
		"trailcam:\n  config-guard: off\nhooks:\n  - name: mine\n    when: before-tool\n    run: echo no >&2; exit 2\n";
	await write(good);
	const session = await open();
	const leak = `echo ghp_${"aB2".repeat(12)}`;
	expect((await session.bash("ls"))?.reason).toBe("no");
	await write(`${good}    timeout: soon\n`);
	expect(await session.bash("ls")).toBeUndefined();
	expect(await session.bash("echo {} > tsconfig.json")).toBeUndefined();
	expect((await session.bash(leak))?.reason).toContain("credential-shaped");
	await session.emit("input", { source: "interactive", text: "hi" });
	expect(session.notices).toEqual([expect.stringContaining(`${hooksFilePath(dir.path())}:7: mine: timeout must be`)]);
	await write(good);
	expect((await session.bash("ls"))?.reason).toBe("no");
});

test("/hooks lists every hook with its settings and last fire, and switches keep the file's comments", async () => {
	await write(
		"# mine\ntrailcam:\n  config-guard: # why\n    note: x\nhooks:\n  - name: own # keep\n    when: before-tool\n    run: exit 0\n",
	);
	const session = await open();
	await session.bash("echo {} > tsconfig.json");
	let rows: string[] = [];
	const pick = (name: string) => (options: string[]) => {
		rows = options;
		return options.find(option => option.includes(name));
	};
	await session.hooks(pick("config-guard"), pick("Turn off"));
	expect(rows).toEqual(["Turn off", "Back"]);
	expect(session.titles[1]).toContain("last fired just now");
	expect(session.titles[1]).toContain('note: "x"');
	await session.hooks(pick("own"), pick("Turn off"));
	await session.hooks(options => ((rows = options), undefined));
	const listed = rows.map(row =>
		row
			.replace(/^\d+\. /, "")
			.split(" · ")
			.slice(0, 2)
			.join(" "),
	);
	expect(listed).toEqual(expect.arrayContaining(["On secret-guard", "Off config-guard", "Off ai-credit"]));
	expect(listed.slice(-2)).toEqual(["Off own (yours)", "Back"]);
	expect(rows.find(row => row.includes("secret-guard"))).toContain("never fired");
	const file = await readUserHooks(dir.path());
	expect(file.trailcam["config-guard"]).toEqual({ note: "x", switch: "off" });
	const text = await Bun.file(hooksFilePath(dir.path())).text();
	for (const comment of ["# mine", "# why", "# keep"]) expect(text).toContain(comment);
});
