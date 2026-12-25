import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionFactory } from "../src/extensibility/extensions/types";
import { createEssenceExtension } from "../src/trailcam/essence";
import { createClaudeHookExtension } from "../src/trailcam/hooks/runner";

let root: string;
let home: string;
let cwd: string;
let data: string;
let settings: string;
const env = { PATH: process.env.PATH };

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "trailcam-essence-test-"));
	home = path.join(root, "home");
	cwd = path.join(root, "project");
	data = path.join(home, ".trailcam", "essence");
	settings = path.join(home, ".trailcam", "essence-hooks.json");
	await fs.mkdir(path.dirname(settings), { recursive: true, mode: 0o700 });
	await fs.mkdir(path.join(cwd, ".git"), { recursive: true });
});

afterEach(async () => {
	await fs.rm(root, { recursive: true, force: true });
});

async function writeHooks(event: string, hooks: object[], file = settings) {
	await fs.writeFile(file, JSON.stringify({ hooks: { [event]: [{ hooks }] } }), { mode: 0o600 });
}

function bind(factory: ExtensionFactory | undefined) {
	if (!factory) throw new Error("Essence did not load");
	const handlers = new Map<string, (event: object, ctx: object) => unknown>();
	const messages: object[] = [];
	const notices: string[] = [];
	const logs: object[] = [];
	const branch: object[] = [];
	const sessionFile = path.join(cwd, "session.jsonl");
	const sidecar = `${sessionFile}.essence-hooks`;
	const context = {
		cwd,
		ui: { notify: (message: string) => notices.push(message) },
		sessionManager: {
			getSessionId: () => "local-session",
			getSessionFile: () => sessionFile,
			getBranch: () => branch,
		},
	};
	const api = {
		on: (event: string, handler: (event: object, ctx: object) => unknown) => handlers.set(event, handler),
		sendMessage: (message: object, options: object) => messages.push({ message, options }),
		logger: { info: (_message: string, fields: object) => logs.push(fields) },
	};
	return {
		messages,
		notices,
		logs,
		branch,
		sidecar,
		sessionFile,
		async start() {
			handlers.clear();
			await factory(api as unknown as ExtensionAPI);
		},
		async emit(event: string, fields: object = {}) {
			return await handlers.get(event)?.({ type: event, ...fields }, context);
		},
	};
}

test("PostToolUse preserves an empty last replacement, additional context, and block notices", async () => {
	const hook = (output: object) => ({ type: "command", command: `printf '%s' '${JSON.stringify(output)}'` });
	const replace = (updatedToolOutput: string | object) =>
		hook({ hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput } });
	const runtime = bind(
		createClaudeHookExtension(
			{
				PostToolUse: [
					{
						matcher: "Bash",
						hooks: [
							replace("earlier output"),
							replace(""),
							hook({ decision: "block", reason: "Review this result." }),
							hook({
								hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "Result withheld." },
							}),
						],
					},
					{ matcher: "Read", hooks: [replace({ sanitized: true })] },
				],
			},
			env,
			{ project: cwd },
		),
	);
	await runtime.start();
	const result = { toolName: "bash", toolCallId: "call-1", input: {}, content: [{ type: "text", text: "original" }] };

	expect(await runtime.emit("tool_result", { ...result, isError: false })).toEqual({
		content: [{ type: "text", text: "" }],
		additionalContext: "Result withheld.",
	});
	expect(runtime.messages).toEqual([
		{
			message: { customType: "essence-hooks:post-tool", content: "Review this result.", display: true },
			options: { deliverAs: "followUp" },
		},
	]);
	expect(await runtime.emit("tool_result", { ...result, isError: true })).toBeUndefined();
	expect(await runtime.emit("tool_result", { ...result, toolName: "read", isError: false })).toMatchObject({
		content: [{ type: "text", text: '{"sanitized":true}' }],
	});
});

const sessionStart = "IFS= read -r payload; printf '%s\\n' \"$payload\" > start.json; printf '%s' \"$ESSENCE_DIR\"";

test("the default local install contributes hidden startup context without starting a turn", async () => {
	await fs.mkdir(data, { mode: 0o700 });
	await writeHooks("SessionStart", [{ type: "command", command: sessionStart }]);
	const adapter = bind(createEssenceExtension(cwd, env, home));
	await adapter.start();
	await adapter.emit("session_start");
	expect(await Bun.file(path.join(cwd, "start.json")).json()).toEqual({
		cwd,
		session_id: "local-session",
		hook_event_name: "SessionStart",
		source: "startup",
	});
	expect(adapter.messages).toEqual([
		{
			message: { customType: "essence-hooks:start", display: false, content: data },
			options: { deliverAs: "nextTurn" },
		},
	]);
});

test("hook settings alone do not enable Essence when its data directory is absent", async () => {
	await writeHooks("SessionStart", [{ type: "command", command: sessionStart }]);
	expect(createEssenceExtension(cwd, env, home)).toBeUndefined();
});

test("TRAILCAM_NO_ESSENCE suppresses a configured install", async () => {
	await fs.mkdir(data, { mode: 0o700 });
	await writeHooks("SessionStart", [{ type: "command", command: sessionStart }]);
	expect(createEssenceExtension(cwd, { ...env, TRAILCAM_NO_ESSENCE: "1" }, home)).toBeUndefined();
});

test("explicit data and hook paths select the existing install instead of the home defaults", async () => {
	const existing = path.join(cwd, "fork data");
	await fs.mkdir(existing);
	await writeHooks("SessionStart", [{ type: "command", command: "printf 'wrong install'" }]);
	await writeHooks("SessionStart", [{ type: "command", command: sessionStart }], path.join(cwd, "hooks.json"));
	const adapter = bind(
		createEssenceExtension(cwd, { ...env, ESSENCE_DIR: "fork data", ESSENCE_HOOKS_FILE: "hooks.json" }, home),
	);
	await adapter.start();
	await adapter.emit("session_start");
	expect(adapter.messages).toMatchObject([{ message: { content: existing } }]);
	expect(
		createEssenceExtension(cwd, { ...env, ESSENCE_DIR: "missing", ESSENCE_HOOKS_FILE: "hooks.json" }, home),
	).toBeUndefined();
});

test.skipIf(process.platform === "win32")(
	"the implicit settings path cannot redirect execution to a project file",
	async () => {
		await fs.mkdir(data, { mode: 0o700 });
		const projectFile = path.join(cwd, "hooks.json");
		await writeHooks("SessionStart", [{ type: "command", command: sessionStart }], projectFile);
		await fs.symlink(projectFile, settings);
		expect(createEssenceExtension(cwd, env, home)).toBeUndefined();
	},
);

test("command hook dispatch works without fetch and ignores HTTP hook entries", async () => {
	await fs.mkdir(data, { mode: 0o700 });
	await writeHooks("UserPromptSubmit", [
		{ type: "http", url: "https://example.invalid/hook" },
		{ type: "command", command: "printf 'Remember the sketchbook'" },
	]);
	const adapter = bind(createEssenceExtension(cwd, env, home));
	const fetch = spyOn(globalThis, "fetch").mockRejectedValue(new Error("network disabled"));
	try {
		await adapter.start();
		expect(await adapter.emit("input", { source: "rpc", text: "Read the portrait." })).toBeUndefined();
		expect(adapter.messages).toEqual([
			{
				message: { customType: "essence-hooks:prompt", content: "Remember the sketchbook", display: false },
				options: { deliverAs: "nextTurn" },
			},
		]);
		expect(fetch).not.toHaveBeenCalled();
	} finally {
		fetch.mockRestore();
	}
});

test("Stop runs once for a reply that waits on background work, and not for an agent-owned continuation", async () => {
	const runtime = bind(
		createClaudeHookExtension({ Stop: [{ hooks: [{ type: "command", command: "cat >> stop.jsonl" }] }] }, env, {
			project: cwd,
		}),
	);
	await runtime.start();
	const reply = {
		role: "assistant",
		timestamp: 1,
		content: [{ type: "text", text: "Started the build; I'll report back." }],
	};
	const messages = [{ role: "user", content: "Build it." }, reply];
	const stops = async () =>
		Bun.JSONL.parse(await Bun.file(path.join(cwd, "stop.jsonl")).text()) as { last_assistant_message: string }[];

	await runtime.emit("agent_end", { messages, willContinue: true });
	expect(await Bun.file(path.join(cwd, "stop.jsonl")).exists()).toBe(false);
	// Only a background job or child agent can resume the run: the reply is finished.
	await runtime.emit("agent_end", { messages, willContinue: true, awaitingAsyncWork: true });
	expect(await stops()).toMatchObject([{ last_assistant_message: "Started the build; I'll report back." }]);
	// Nothing woke the run, so it ends on the same reply.
	await runtime.emit("agent_end", { messages });
	expect(await stops()).toHaveLength(1);

	const next = { role: "assistant", timestamp: 2, content: [{ type: "text", text: "The build passed." }] };
	await runtime.emit("agent_end", { messages: [...messages, { role: "user", content: "Done?" }, next] });
	expect((await stops()).map(stop => stop.last_assistant_message)).toEqual([
		"Started the build; I'll report back.",
		"The build passed.",
	]);
});

test("a Stop hook that blocks names the reply it judged", async () => {
	const runtime = bind(
		createClaudeHookExtension(
			{ Stop: [{ hooks: [{ type: "command", command: "echo 'Say why.' >&2; exit 2" }] }] },
			env,
			{ project: cwd },
		),
	);
	await runtime.start();
	const reply = { role: "assistant", timestamp: 7, content: [{ type: "text", text: "Done." }] };
	await runtime.emit("agent_end", { messages: [{ role: "user", content: "Build it." }, reply] });
	expect(runtime.messages).toMatchObject([
		{ message: { customType: "essence-hooks:stop", content: "Say why.", details: { rejectedReply: 7 } } },
	]);
});

test("a denied prompt reports its reason instead of adding hidden context or forwarding input", async () => {
	await fs.mkdir(data, { mode: 0o700 });
	await writeHooks("UserPromptSubmit", [
		{ type: "command", command: "printf 'Unsent context'" },
		{ type: "command", command: "printf 'Prompt refused' >&2; exit 2" },
	]);
	const adapter = bind(createEssenceExtension(cwd, env, home));
	await adapter.start();
	expect(await adapter.emit("input", { source: "interactive", text: "User input" })).toEqual({ handled: true });
	expect(adapter.notices).toEqual(["Prompt refused"]);
	expect(adapter.messages).toEqual([]);
});

test.skipIf(process.platform === "win32")(
	"a timed-out hook cannot keep a Bash child running or inject output",
	async () => {
		await fs.mkdir(data, { mode: 0o700 });
		await writeHooks("SessionStart", [
			{
				type: "command",
				command: "printf 'partial identity'; (sleep 0.4; touch escaped-child) & wait",
				timeout: 0.1,
			},
		]);
		const adapter = bind(createEssenceExtension(cwd, env, home));
		await adapter.start();
		await adapter.emit("session_start");
		expect(adapter.logs).toMatchObject([{ event: "SessionStart", exitCode: 124 }]);
		expect(adapter.messages).toEqual([]);
		// Let a real OS child reach its write if the deadline failed to kill its group.
		await Bun.sleep(450);
		expect(await Bun.file(path.join(cwd, "escaped-child")).exists()).toBe(false);
	},
);

test("Essence's byte offsets survive rebind; the private transcript omits reasoning and exposes compaction", async () => {
	await fs.mkdir(data, { mode: 0o700 });
	await writeHooks("SessionEnd", [
		{ type: "command", command: "IFS= read -r payload; printf '%s\\n' \"$payload\" > end.json" },
	]);
	const adapter = bind(createEssenceExtension(cwd, env, home));
	await Bun.write(adapter.sessionFile, '{"type":"session"}\n');
	adapter.branch.push({
		id: "answer",
		timestamp: "2026-01-01T00:00:00Z",
		type: "message",
		message: {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "private reasoning" },
				{ type: "toolCall", id: "call-id", name: "read", arguments: { path: "portrait.md" } },
			],
			usage: { input: 10, cacheRead: 4, cacheWrite: 2 },
		},
	});
	await adapter.start();
	await adapter.emit("session_shutdown");
	expect(await Bun.file(path.join(cwd, "end.json")).json()).toMatchObject({ transcript_path: adapter.sidecar });
	const before = await Bun.file(adapter.sidecar).text();
	if (process.platform !== "win32") expect((await fs.stat(adapter.sidecar)).mode & 0o777).toBe(0o600);
	expect(Bun.JSONL.parse(before)).toMatchObject([
		{
			type: "assistant",
			message: {
				content: [{ type: "tool_use", id: "call-id", name: "Read", input: { file_path: "portrait.md" } }],
				usage: { input_tokens: 10, cache_read_input_tokens: 4, cache_creation_input_tokens: 2 },
			},
		},
	]);
	expect(before).not.toContain("private reasoning");
	adapter.branch.push({ id: "compact", type: "compaction" });
	await adapter.start();
	await adapter.emit("session_shutdown");
	const after = await Bun.file(adapter.sidecar).text();
	expect(after.slice(0, before.length)).toBe(before);
	expect(Bun.JSONL.parse(after.slice(before.length))).toMatchObject([{ type: "user", isCompactSummary: true }]);
});
