import * as path from "node:path";
import { createMockModel } from "@thesiclab/trailcam-ai/providers/mock";
import { getBundledModel } from "@thesiclab/trailcam-catalog/models";
import { ModelRegistry } from "@thesiclab/trailcam-coding-agent/config/model-registry";
import { Settings } from "@thesiclab/trailcam-coding-agent/config/settings";
import { runRpcMode } from "@thesiclab/trailcam-coding-agent/modes/rpc/rpc-mode";
import { createAgentSession } from "@thesiclab/trailcam-coding-agent/sdk";
import { AuthStorage } from "@thesiclab/trailcam-coding-agent/session/auth-storage";
import { SessionManager } from "@thesiclab/trailcam-coding-agent/session/session-manager";

// Real SDK session and RPC dispatch for the progress-event tests; the model always answers "pong".
// A `session_before_compact` hook supplies the summary, so a manual compaction commits without a
// summarizer call.
const MODEL = getBundledModel("anthropic", "claude-sonnet-4-5");
if (!MODEL) throw new Error("bundled test model missing");

const cwd = process.cwd();
const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
const settings = Settings.isolated({ "compaction.keepRecentTokens": 1 });

const { session } = await createAgentSession({
	cwd,
	agentDir: cwd,
	sessionManager: SessionManager.inMemory(cwd),
	authStorage,
	modelRegistry,
	settings,
	model: MODEL,
	disableExtensionDiscovery: true,
	skills: [],
	contextFiles: [],
	workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
	promptTemplates: [],
	slashCommands: [],
	enableMCP: false,
	enableLsp: false,
	extensions: [
		pi => {
			pi.on("session_before_compact", async event => ({
				compaction: {
					summary: "compacted by the test hook",
					shortSummary: undefined,
					firstKeptEntryId: event.preparation.firstKeptEntryId,
					tokensBefore: event.preparation.tokensBefore,
					details: {},
				},
			}));
		},
	],
});

const mock = createMockModel();
session.agent.streamFn = (model, context, options) => {
	mock.push({ content: ["pong"] });
	return mock.stream(model, context, options);
};
await runRpcMode(session);
