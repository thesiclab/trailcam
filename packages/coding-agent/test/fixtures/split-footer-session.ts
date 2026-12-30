// Child of split-footer-pty.test.ts. Real session renderer on the test's PTY, no provider or tools.
import { join } from "node:path";
import { Agent } from "@thesiclab/trailcam-agent-core";
import { ModelRegistry } from "../../src/config/model-registry";
import type { AssistantMessage } from "@thesiclab/trailcam-ai";
import { Settings } from "../../src/config/settings";
import { AppFrame } from "../../src/modes/interactive/frame";
import { InteractiveMode } from "../../src/modes/interactive-mode";
import { AgentSession } from "../../src/session/agent-session";
import { AuthStorage } from "../../src/session/auth-storage";
import { SessionManager } from "../../src/session/session-manager";
import { watchCredentialBadge } from "../../src/ui/status/credential-badge";
import { fixtureBadgeIO } from "./badge-io";
import { initTheme } from "../../src/ui/theme/service";
import { ITEM17_ASK, ITEM17_STATE } from "../../src/trailcam/item17-home";
import { EventBus } from "../../src/utils/event-bus";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "../../src/task/session-observer-registry";
import { AgentRegistry } from "../../src/registry/agent-registry";

const dir = process.cwd();
if (!process.stdin.isTTY || !process.stdout.isTTY || !process.send) throw new Error("Expected a test PTY and IPC");
await Settings.init({ inMemory: true, cwd: dir });
initTheme();
const settings = await Settings.loadIsolated({ cwd: dir, agentDir: dir });
const auth = await AuthStorage.create(join(dir, "fixture.db"));
const registry = new ModelRegistry(auth);
const session = new AgentSession({
	agent: new Agent({
		initialState: {
			model: registry.find("anthropic", "claude-sonnet-4-5")!,
			systemPrompt: [],
			tools: [],
			messages: [],
		},
	}),
	sessionManager: SessionManager.inMemory(dir),
	settings,
	modelRegistry: registry,
});
const frame = new AppFrame({
	version: "test",
	shape: "box",
	quiet: true,
	terminal: {
		native: false,
		watchCredentials: observe => watchCredentialBadge(observe, fixtureBadgeIO(join(dir, "badge.sock"))),
	},
});
const bus = new EventBus();
bus.on(ITEM17_ASK, () => bus.emit(ITEM17_STATE, { approvals: { windowUntil: null, waiting: [] } }));
const mode = new InteractiveMode(session, "test", () => {}, undefined, undefined, bus, frame);
await mode.init({ suppressWelcomeIntro: true });
mode.setHookStatus("fixture", "Hook status");
void mode.getUserInput();
function populateTranscript() {
	for (let i = 0; i < 35; i++) {
		const id = String(i);
		const call = mode.presentToolCall({
			id,
			name: "read",
			args: { path: `sample-${i}`, i: `Chat ${i}` },
			cwd: dir,
			tool: undefined,
		});
		call.setExecutionStarted(id);
		call.updateResult({ content: [{ type: "text", text: `Result ${i}` }] }, false, id);
	}
}
process.on("message", async command => {
	switch (command) {
		case "calls":
			populateTranscript();
			break;
		case "roster":
			AgentRegistry.global().register({
				id: "Pine",
				displayName: "Long sample",
				kind: "sub",
				parentId: "Main",
				session: null,
				status: "running",
			});
			break;
		case "roster-done":
			AgentRegistry.global().markResultAccepted("Pine");
			break;
		case "forget":
			AgentRegistry.global().unregister("Pine");
			break;
		case "busy":
			await mode.eventController.handleEvent({ type: "agent_start" });
			break;
		case "idle":
			mode.clearWorking();
			break;
		case "cancel":
		case "error": {
			const message: AssistantMessage = {
				role: "assistant",
				content: [],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "fixture",
				stopReason: command === "cancel" ? "aborted" : "error",
				errorMessage: command === "cancel" ? "Operation aborted" : "Sample provider unavailable",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				timestamp: Date.now(),
			};
			mode.streaming = mode.presentAssistant();
			await mode.eventController.handleEvent({ type: "message_end", message });
			await mode.eventController.handleEvent({ type: "agent_end", messages: [message] });
			process.send!(command);
			break;
		}
		case "tasks":
			mode.setTodos([
				{
					name: "Tasks",
					tasks: Array.from({ length: 12 }, (_, i) => ({
						content: `Checklist entry ${i}${i === 0 ? " — verify the complete checklist extends across the center divider" : ""}`,
						status: "pending" as const,
					})),
				},
			]);
			break;
		case "pair":
		case "partial":
		case "finished":
			mode.setTodos([
				{
					name: "Tasks",
					tasks: [
						{ content: "First item", status: command === "pair" ? "in_progress" : "completed" },
						{
							content: "Last item",
							status: command === "finished" ? "abandoned" : command === "pair" ? "pending" : "in_progress",
						},
					],
				},
			]);
			break;
		case "agents":
		case "failed":
		case "aborted": {
			const status = command === "agents" ? "started" : command;
			const ids = command === "agents" ? ["Birch", "Cedar"] : [command === "failed" ? "Birch" : "Cedar"];
			for (const id of ids)
				bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
					id,
					status,
					index: id === "Birch" ? 0 : 1,
					agent: "task",
					description: `Checking ${id} samples`,
				});
			break;
		}
		case "clear":
			mode.setTodos([]);
			break;
		case "expand":
			mode.setTodoExpanded(true);
			break;
		case "ask": {
			frame.hud.queue.groups.set([{ kind: "steering", messages: ["queued fixture steer"] }]);
			const answer = await mode.getToolUIContext()!.approve!({
				full: "Review fixture action",
				compact: "Review fixture action",
			});
			frame.hud.queue.groups.set([]);
			process.send!(answer);
			break;
		}
		case "stop":
			mode.stop();
			await mode.shell.stop();
			await session.dispose();
			auth.close();
			process.exit(0);
	}
});
process.send("ready");
