import { afterEach, describe, expect, test, vi } from "bun:test";
import { createMockModel } from "@thesiclab/trailcam-ai/providers/mock";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings, withActiveSettings } from "../../src/config/settings";
import type { ToolResultEvent } from "../../src/extensibility/extensions/types";
import { runStructuredSubagent } from "../../src/task/structured-subagent";
import type { AgentDefinition } from "../../src/task/types";
import { guards } from "../../src/trailcam/guards";
import { editUserHooks } from "../../src/trailcam/hooks/file";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { createExtensionSession, disposeTestSessions, harnessDir } from "../helpers/t-agent-session-7";
import { quietWorkerSettings, taskSession, useMockWorkspace } from "../helpers/Ucodingagen10";

const sha256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const gitHash = "c66dc8bad0abc20ae033b8ea7d35d8e20fedf045";
const slackToken = `xoxb-${"1".repeat(11)}-${"aB2".repeat(8)}`;
const selector = "mock/pinned:off";

afterEach(disposeTestSessions);

async function harness(settings = Settings.isolated(), appendNote = false) {
	const { session } = await createExtensionSession(
		pi => {
			guards(pi, harnessDir().path());
			if (appendNote) {
				pi.on("tool_result", event => ({ content: [...event.content, { type: "text", text: "Later note" }] }));
			}
		},
		{ settings },
	);
	const runner = session.extensionRunner!;
	return {
		call(toolName: string, input: Record<string, unknown>, getApprovalTargets?: () => string[]) {
			return withActiveSettings(settings, () =>
				runner.emitToolCall({ type: "tool_call", toolName, toolCallId: "call", input, getApprovalTargets }),
			);
		},
		result(content: ToolResultEvent["content"]) {
			return runner.emitToolResult({
				type: "tool_result",
				toolName: "test",
				toolCallId: "call",
				input: {},
				content,
				isError: false,
				details: undefined,
			});
		},
	};
}

test("tool input refuses a credential in a command without echoing it back", async () => {
	const token = "ghp_" + "aB2".repeat(12);
	const { call } = await harness();
	const result = await call("bash", { command: `export TOKEN=${token}` });
	expect(result?.block).toBe(true);
	expect(result?.reason).toContain("ghp_aB…");
	expect(result?.reason).toContain("bash");
	expect(result?.reason).not.toContain(token);
	expect(await call("bash", { command: `echo ${sha256}` })).toBeUndefined();
});

test("tool input checks strings nested in arrays and records", async () => {
	const input = { rows: [{ metadata: { token: slackToken } }] };
	const { call } = await harness();
	expect((await call("mcp__example", input))?.block).toBe(true);
});

test("each guard is on until its switch in hooks.yml is off, also in a running session", async () => {
	const input = { path: "tsconfig.json", content: "{}" };
	const { call } = await harness();
	expect((await call("write", input))?.reason).toContain("tsconfig.json");
	expect(await call("write", { ...input, path: ".github/workflows/ci.yaml" })).toBeUndefined();
	expect((await call("edit", { path: "src/main.ts" }, () => ["src/main.ts", ".husky/pre-commit"]))?.block).toBe(true);
	await editUserHooks(harnessDir().path(), file => {
		file.trailcam["config-guard"] = "off";
	});
	expect(await call("write", input)).toBeUndefined();
	expect((await call("bash", { command: `echo ${slackToken}` }))?.block).toBe(true);
	await editUserHooks(harnessDir().path(), file => {
		file.trailcam["secret-guard"] = { switch: "off" };
	});
	expect(await call("bash", { command: `echo ${slackToken}` })).toBeUndefined();
});

test("shell config reads and mentions are allowed, but writing the file is not", async () => {
	const { call } = await harness();
	for (const command of [
		"cat tsconfig.json",
		"echo tsconfig.json",
		'echo "cp example tsconfig.json; echo x > .prettierrc"',
		"cat <<'EOF'\ncp example tsconfig.json\nEOF",
		"cp a b; cat tsconfig.json",
		"cat < tsconfig.json",
		"dd if=tsconfig.json of=copy.json",
		"sed -e s/false/true/ tsconfig.json",
	]) {
		expect(await call("bash", { command }), command).toBeUndefined();
	}
	for (const command of [
		"echo x > .prettierrc",
		"echo x 12>>.prettierrc",
		"cat <<'EOF' >.prettierrc\n{}\nEOF",
		"echo x | tee tsconfig.json",
		"OUTPUT=quiet cp tmp ./tsconfig.json",
		'OUTPUT="quiet mode" cp tmp ./tsconfig.json',
		"dd if=copy.json of=tsconfig.json",
		"sed -i -e s/true/false/ tsconfig.json",
		"perl -pi -e s/true/false/ tsconfig.json",
		"sed -Ei s/true/false/ tsconfig.json",
		"sed -ri s/true/false/ tsconfig.json",
		"sed -zi s/true/false/ tsconfig.json",
		"perl -0pi -e s/true/false/ tsconfig.json",
		"perl -lpi -e s/true/false/ tsconfig.json",
		"perl -wpi -e s/true/false/ tsconfig.json",
		"git -C repo restore -- tsconfig.json",
	]) {
		expect((await call("bash", { command }))?.reason, command).toContain("from the shell");
	}
});

test("tool results redact each matching text part without replacing hashes or scanning oversized parts", async () => {
	const { result } = await harness(Settings.isolated(), true);
	const oversized = `${slackToken} ${"x".repeat(2_000_000)}`;
	const image = { type: "image", data: "AA==", mimeType: "image/png" } as const;
	const redacted = await result([
		{ type: "text", text: `${slackToken} ${gitHash} ${slackToken}` },
		image,
		{ type: "text", text: oversized },
	]);
	expect(redacted?.content).toEqual([
		{ type: "text", text: `[redacted:slack] ${gitHash} [redacted:slack]` },
		image,
		{ type: "text", text: oversized },
		{ type: "text", text: "Later note" },
	]);
	const unchanged = await harness();
	expect(
		await unchanged.result([{ type: "text", text: `${gitHash} ${sha256} ${"ordinary".repeat(20)}` }]),
	).toBeUndefined();
});

test("the model setting refuses overrides in task items, eval spawns, and agent control writes", async () => {
	const { call } = await harness(Settings.isolated({ "subagents.model": selector }));
	for (const [tool, input] of [
		["task", { task: "inspect", model: "mock/other" }],
		["task", { tasks: [{ task: "inspect" }, { task: "review", effort: "hi" }] }],
		["write", { path: "agent://Worker/model", content: "mock/other" }],
		["write", { path: "agent://Worker/effort", content: "high" }],
		["write", { path: "[agent://Worker//%6Dodel]", content: "mock/other" }],
		["eval", { code: 'await agent({ prompt: "inspect", model: "mock/other" })' }],
		["eval", { code: 'await workpool([{ prompt: "inspect", effort: "hi" }])' }],
	] as const) {
		expect((await call(tool, input))?.reason).toContain(`Spawned agents run on ${selector}`);
	}
	expect(await call("task", { task: "inspect", model: selector })).toBeUndefined();
	expect(await call("task", { task: "inspect" })).toBeUndefined();
	const unpinned = await harness();
	expect(await unpinned.call("task", { task: "inspect", model: "mock/other" })).toBeUndefined();
});

describe("subagent model dispatch", () => {
	const workspace = useMockWorkspace("trailcam-guards-", "test/trailcam-guards", { headless: true });
	const agent: AgentDefinition = {
		name: "guard-test-worker",
		description: "Test worker",
		systemPrompt: "Report the result.",
		source: "bundled",
		model: ["mock/definition"],
		tools: ["read"],
	};

	test.each(["task", "eval"] as const)(
		"%s spawns dispatch on the configured model, not the agent's or its override",
		async invocationKind => {
			const authStorage = createInMemoryAuthStorage();
			authStorage.keys.setRuntime("mock", "test-key");
			try {
				const modelRegistry = new ModelRegistry(authStorage, workspace.join("models.yml"));
				const pinned = createMockModel({ id: "pinned", handler: { content: ["pinned model replied"] } });
				const other = createMockModel({ id: "other", handler: { content: ["other model replied"] } });
				vi.spyOn(modelRegistry, "getAll").mockReturnValue([pinned, other]);
				const find = modelRegistry.find.bind(modelRegistry);
				vi.spyOn(modelRegistry, "find").mockImplementation((provider, id) =>
					provider === "mock" ? [pinned, other].find(model => model.id === id) : find(provider, id),
				);
				vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([pinned, other]);
				vi.spyOn(modelRegistry, "awaitBackgroundRefresh").mockResolvedValue(undefined);
				const settings = quietWorkerSettings({
					"subagents.model": selector,
					"task.agentModelOverrides": { [agent.name]: "mock/other" },
					"task.isolation.enabled": false,
					"task.workerThreads": 0,
				});
				const session = taskSession(undefined, {
					cwd: workspace.join("home", "work"),
					settings,
					authStorage,
					modelRegistry,
					enableMCP: false,
					restrictToolNames: true,
					getSessionAgents: () => [agent],
					getActiveModel: () => other,
					getActiveModelString: () => "mock/other",
				});
				const { result } = await runStructuredSubagent({
					session,
					invocationKind,
					agent: agent.name,
					assignment: "Report done.",
					structured: false,
					enableLsp: false,
					enableIrc: false,
					keepAlive: false,
				});
				expect(result.exitCode, result.error ?? result.stderr).toBe(0);
				expect(result.resolvedModelIdentity).toBe("mock/pinned");
				expect(result.output).toContain("pinned model replied");
			} finally {
				await authStorage.close();
			}
		},
	);
});
