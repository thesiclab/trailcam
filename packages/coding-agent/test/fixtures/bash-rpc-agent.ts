import * as path from "node:path";
import { Agent } from "@thesiclab/trailcam-agent-core";
import { getBundledModel } from "@thesiclab/trailcam-catalog/models";
import { ModelRegistry } from "@thesiclab/trailcam-coding-agent/config/model-registry";
import { Settings } from "@thesiclab/trailcam-coding-agent/config/settings";
import { runRpcMode } from "@thesiclab/trailcam-coding-agent/modes/rpc/rpc-mode";
import { AgentSession } from "@thesiclab/trailcam-coding-agent/session/agent-session";
import { AuthStorage } from "@thesiclab/trailcam-coding-agent/session/auth-storage";
import { convertToLlm } from "@thesiclab/trailcam-coding-agent/session/messages";
import { SessionManager } from "@thesiclab/trailcam-coding-agent/session/session-manager";

// Real RPC dispatch, native bash execution and transcript storage; model requests are forbidden.
const cwd = process.cwd();
const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
const agent = new Agent({
	initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")!, systemPrompt: [], tools: [] },
	convertToLlm,
	streamFn: () => {
		throw new Error("bash-rpc-agent must not call a model");
	},
});
const session = new AgentSession({
	agent,
	sessionManager: SessionManager.inMemory(cwd),
	settings: Settings.isolated({ "compaction.enabled": false }),
	modelRegistry,
});
await runRpcMode(session);
