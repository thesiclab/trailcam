import { expect, test, vi } from "bun:test";
import { createMockModel } from "@thesiclab/trailcam-ai/providers/mock";
import { ModelRegistry } from "@thesiclab/trailcam-coding-agent/config/model-registry";
import { AgentLifecycleManager } from "@thesiclab/trailcam-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@thesiclab/trailcam-coding-agent/registry/agent-registry";
import type { AgentSession } from "@thesiclab/trailcam-coding-agent/session/agent-session";
import { runSubprocess } from "@thesiclab/trailcam-coding-agent/task/executor";
import { createPersistedSubagentReviverFactory } from "@thesiclab/trailcam-coding-agent/task/persisted-revive";
import { enableHooks } from "../../../src/trailcam/hooks";
import { hooksFilePath } from "../../../src/trailcam/hooks/file";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";
import { localSession } from "../../helpers/local-session";
import { quietWorkerSettings, useMockWorkspace } from "../../helpers/Ucodingagen10";

const id = "Woken";
const workspace = useMockWorkspace("trailcam-hooks-woken-", "test/trailcam-hooks-woken");
const commands = [`echo ghp_${"aB2".repeat(12)}`, "echo command", "echo module"];

test.each(["parked", "restarted"] as const)(
	"guards and hooks still stop an agent that is woken after it was %s",
	async how => {
		const cwd = workspace.join("home", "work");
		const agentDir = workspace.join("hooks");
		await Bun.write(
			hooksFilePath(agentDir),
			`hooks:
  - name: command
    when: before-tool
    match: Bash
    run: "if grep -q 'echo command'; then echo stopped by command >&2; exit 2; fi"
  - name: module
    file: module.ts
`,
		);
		await Bun.write(
			`${agentDir}/module.ts`,
			`export default pi => pi.on("tool_call", ({ input }) =>
	input.command === "echo module" ? { block: true, reason: "stopped by module" } : undefined);`,
		);
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("mock", "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		const settings = quietWorkerSettings({ "todo.enabled": false, modelRoles: { default: "mock/mock-model" } });
		let requests = 0;
		const mock = createMockModel({
			handler: ({ messages }) => {
				if (requests++ === 0) return { content: ["done"] };
				if (messages.at(-1)?.role === "toolResult") return { content: ["ack"] };
				return {
					content: commands.map(command => ({ type: "toolCall" as const, name: "bash", arguments: { command } })),
				};
			},
		});
		const available = modelRegistry.getAvailable.bind(modelRegistry);
		vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...available(kind)]);
		enableHooks(agentDir);
		let session: AgentSession | undefined;
		try {
			const { exitCode } = await runSubprocess({
				cwd,
				artifactsDir: workspace.join("artifacts"),
				agent: { name: "task", description: "test", systemPrompt: "test", source: "bundled" },
				task: "report done",
				index: 0,
				id,
				modelOverride: "mock/mock-model",
				authStorage,
				modelRegistry,
				settings,
				enableLsp: false,
				enableMCP: false,
				enableIrc: false,
			});
			expect(exitCode).toBe(0);
			await AgentLifecycleManager.global().park(id);
			if (how === "parked") session = localSession(await AgentLifecycleManager.global().ensureLive(id));
			else {
				const owner = {
					sessionManager: {
						getCwd: () => cwd,
						getArtifactManager: () => undefined,
						getSessionId: () => "root-session",
					},
					effectiveExtensionRoots: { explicit: [], mode: "merge", configured: [], configuredLevel: "user" },
				} as unknown as AgentSession;
				const ref = AgentRegistry.global().get(id)!;
				const reviver = await createPersistedSubagentReviverFactory({
					session: owner,
					authStorage,
					modelRegistry,
					settings,
					enableLsp: false,
				})(ref);
				if (typeof reviver !== "function") throw new Error("Expected a persisted reviver");
				session = localSession(await reviver(ref));
			}
			await session.deliverIrcMessage({ id: "wake", from: "Main", to: id, body: "one more", ts: 1 });
			while (requests < 3) await Bun.sleep(10);
			await session.agent.waitForIdle();
			const results = JSON.stringify(session.agent.state.messages.filter(message => message.role === "toolResult"));
			for (const reason of ["credential-shaped", "stopped by command", "stopped by module"])
				expect(results).toContain(reason);
		} finally {
			enableHooks(undefined);
			if (how === "restarted") await session?.dispose();
			authStorage.close();
		}
	},
	30_000,
);
