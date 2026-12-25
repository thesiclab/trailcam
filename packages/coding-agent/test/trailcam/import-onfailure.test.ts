import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { type ImportWhere, planClaudeImport } from "../../src/trailcam/claude-import/plan";
import { createClaudeHookExtension } from "../../src/trailcam/hooks/runner";

let root: string;
let where: ImportWhere;
beforeEach(async () => {
	root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "trailcam-onfailure-")));
	where = {
		home: path.join(root, "home"),
		cwd: path.join(root, "workspace"),
		agentDir: path.join(root, "agent"),
		env: {},
	};
	await fs.mkdir(where.cwd);
});
afterEach(async () => {
	await fs.rm(root, { recursive: true, force: true });
});

const hook = (command: string, extra: Record<string, unknown> = {}) => ({ type: "command", command, ...extra });

test("import keeps onFailure continue and block hooks and skips unknown values", async () => {
	const file = path.join(where.home, ".claude/settings.json");
	await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	await Bun.write(
		file,
		JSON.stringify({
			hooks: {
				PreToolUse: [
					{ matcher: "Bash", hooks: [hook("guard-a", { onFailure: "block", timeout: 10 })] },
					{ matcher: "Bash", hooks: [hook("guard-b", { onFailure: "continue" })] },
					{ matcher: "Bash", hooks: [hook("guard-c", { onFailure: "retry" })] },
				],
			},
		}),
	);
	const rows = (await planClaudeImport(where)).rows.join("\n");
	expect(rows).toContain('hooks.PreToolUse[0].hooks[0] → tool_call, matcher "Bash"; fails closed;');
	expect(rows).toMatch(/hooks\.PreToolUse\[1\]\.hooks\[0\] → tool_call, matcher "Bash"; requires/);
	expect(rows).toContain("SKIP hooks.PreToolUse[2].hooks[0]: only synchronous");
});

async function handlers(groups: Record<string, unknown>) {
	const factory = createClaudeHookExtension(groups, { PATH: process.env.PATH });
	type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;
	const on = new Map<string, Handler>();
	const sent: unknown[] = [];
	await factory!({
		on: (name: string, fn: Handler) => on.set(name, fn),
		logger: { info() {}, warn() {} },
		sendMessage: (m: unknown) => sent.push(m),
	} as never);
	const ctx = {
		cwd: root,
		sessionManager: { getSessionId: () => "fixture", getBranch: () => [], getSessionFile: () => undefined },
		ui: { notify() {} },
	};
	return { on, ctx, sent };
}

test("a fail-closed PreToolUse hook blocks on failure and timeout; exit 0 allows; fail-open allows", async () => {
	const call = async (h: Record<string, unknown>) => {
		const { on, ctx } = await handlers({ PreToolUse: [{ matcher: "Bash", hooks: [h] }] });
		return on.get("tool_call")!({ toolName: "bash", toolCallId: "t", input: { command: "ls" } }, ctx);
	};
	expect(await call(hook("exit 1", { onFailure: "block" }))).toEqual({
		block: true,
		reason: 'PreToolUse hook-1.1 failed; blocking because onFailure is "block"',
	});
	expect(await call(hook("sleep 5", { onFailure: "block", timeout: 0.2 }))).toEqual({
		block: true,
		reason: 'PreToolUse hook-1.1 timed out; blocking because onFailure is "block"',
	});
	expect(await call(hook("/nonexistent/guard", { onFailure: "block" }))).toMatchObject({ block: true });
	expect(await call(hook("exit 0", { onFailure: "block" }))).toBeUndefined();
	expect(await call(hook("echo stop >&2; exit 2", { onFailure: "block" }))).toEqual({ block: true, reason: "stop" });
	expect(await call(hook("exit 1"))).toBeUndefined();
	expect(await call(hook("exit 1", { onFailure: "continue" }))).toBeUndefined();
});
