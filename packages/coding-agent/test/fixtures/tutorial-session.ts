// Child of tutorial-pty.test.ts. No model, workspace tools, or Essence extension.
import "../../src/trailcam/environment";
import { Agent } from "@thesiclab/trailcam-agent-core";
import { jsx } from "@thesiclab/trailcam-tui";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { AppFrame } from "../../src/modes/interactive/frame";
import { InteractiveMode } from "../../src/modes/interactive-mode";
import { AgentSession } from "../../src/session/agent-session";
import { AuthStorage } from "../../src/session/auth-storage";
import { SessionManager } from "../../src/session/session-manager";
import {
	buildTuiBuiltinSlashCommands,
	executeInlineBuiltinSlashCommand,
} from "../../src/slash-commands/builtin-registry";
import { initTheme } from "../../src/ui/theme/service";

const dir = process.cwd();
if (!process.stdin.isTTY || !process.stdout.isTTY || !process.send) throw new Error("Expected a test PTY and IPC");
await Settings.init({ inMemory: true, cwd: dir });
initTheme();
const settings = await Settings.loadIsolated({ cwd: dir, agentDir: dir });
const auth = await AuthStorage.create(":memory:");
const sessionManager = SessionManager.inMemory(dir);
const session = new AgentSession({
	agent: new Agent(),
	sessionManager,
	settings,
	modelRegistry: new ModelRegistry(auth),
});
const frame = new AppFrame({ version: "test", shape: "box", quiet: true, terminal: { native: false } });
const mode = new InteractiveMode(session, "test", () => {}, undefined, undefined, undefined, frame);
await mode.init({ suppressWelcomeIntro: true });
mode.composer.setText("existing draft");
const entries = sessionManager.getEntries().length;
const blocks = mode.shell.transcript.blocks().length;
const pickTour = buildTuiBuiltinSlashCommands({ ctx: mode }, name => {
	void executeInlineBuiltinSlashCommand(name, "", mode, "main");
}).find(command => command.name === "tutorial")?.runInline;
if (!pickTour) throw new Error("Tour missing from slash menu");
process.on("message", command => {
	switch (command) {
		case "auto":
			process.send?.(mode.startTutorial({ requireEmptyDraft: true }));
			break;
		case "auto-empty":
			mode.composer.setText("");
			process.send?.(mode.startTutorial({ requireEmptyDraft: true }));
			break;
		case "restore-draft":
			mode.composer.setText("existing draft");
			break;
		case "replay":
			pickTour();
			break;
		case "busy": {
			const overlay = mode.shell.overlays.show(() => jsx("text", { text: "Other view" }), { focus: false });
			const started = mode.startTutorial();
			overlay.close();
			process.send?.(started);
			break;
		}
		case "state":
			process.send?.({
				draft: mode.composer.text(),
				chatFocused: mode.shell.focused() === mode.composer.field,
				entriesAdded: sessionManager.getEntries().length - entries,
				blocksAdded: mode.shell.transcript.blocks().length - blocks,
			});
			break;
		case "stop":
			mode.stop();
			process.exit(0);
	}
});
process.send("ready");
