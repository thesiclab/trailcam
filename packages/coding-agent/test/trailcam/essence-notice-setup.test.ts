import { afterEach, beforeAll, beforeEach, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent } from "@thesiclab/trailcam-agent-core";
import { ModelRegistry } from "@thesiclab/trailcam-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@thesiclab/trailcam-coding-agent/config/settings";
import { InteractiveMode } from "@thesiclab/trailcam-coding-agent/modes/interactive-mode";
import { cfgTuiMotion } from "@thesiclab/trailcam-coding-agent/modes/settings";
import { runSetupWizard, type SetupScene } from "@thesiclab/trailcam-coding-agent/modes/setup";
import { AgentSession } from "@thesiclab/trailcam-coding-agent/session/agent-session";
import { AuthStorage } from "@thesiclab/trailcam-coding-agent/session/auth-storage";
import { SessionManager } from "@thesiclab/trailcam-coding-agent/session/session-manager";
import { essenceOnNotice } from "@thesiclab/trailcam-coding-agent/trailcam/essence/native";
import { EventBus } from "@thesiclab/trailcam-coding-agent/utils/event-bus";
import { jsx, type KeyEvent, signal } from "@thesiclab/trailcam-tui";
import { TempDir } from "@thesiclab/trailcam-utils";
import { initTheme } from "../../src/ui/theme/service";
import { createModeTerminal, type ModeTerminal } from "../helpers/mode-terminal";

const choices = ["Got it", "Turn Essence off"];

function scene(id: string): SetupScene {
	return {
		id,
		title: `Scene ${id}`,
		subtitle: "",
		step: id,
		minVersion: 0,
		// Like the real scenes, Escape skips it.
		mount: ({ finish }) => ({
			body: jsx("text", {
				spans: [{ t: `Scene ${id} body` }],
				onKey: (key: KeyEvent) => key.id === "escape" && (finish("skipped"), true),
			}),
		}),
	};
}

let tempDir: TempDir;
let authStorage: AuthStorage;
let session: AgentSession;
let mode: InteractiveMode;
let term: ModeTerminal;

beforeAll(() => initTheme());
beforeEach(async () => {
	resetSettingsForTest();
	tempDir = TempDir.createSync("trailcam-essence-notice-");
	await Settings.init({ inMemory: true, cwd: tempDir.path() });
	authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
	const modelRegistry = new ModelRegistry(authStorage);
	const model = modelRegistry.find("anthropic", "claude-sonnet-4-5")!;
	session = new AgentSession({
		agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
		sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
		settings: Settings.isolated(),
		modelRegistry,
	});
	term = createModeTerminal({ columns: 120, rows: 40 });
	mode = new InteractiveMode(session, "test", () => {}, undefined, undefined, new EventBus(), term.frame);
	// No outro: setup ends right after the last scene.
	cfgTuiMotion.set(mode.settings, "none");
});
afterEach(async () => {
	mode?.stop();
	await mode?.shell.stop();
	term?.dispose();
	await session?.dispose();
	authStorage?.close();
	tempDir?.removeSync();
	resetSettingsForTest();
});

const screenHas = (text: string) => term.screen().some(row => row.includes(text));

/**
 * First run: Essence turns on while the setup wizard still holds the screen, so its notice opens under
 * the wizard. Once setup closes, the notice must take the keys, whichever answer the person gives.
 */
it.each([
	["Enter", "\r", choices[0]],
	["Down, Enter", "\x1b[B\r", choices[1]],
	["Esc", "\x1b", undefined],
])("the Essence notice opened under setup answers %s once setup closes", async (_name, keys, expected) => {
	await mode.init({ suppressWelcomeIntro: true });
	void mode.getUserInput();
	await term.settle();
	const setup = runSetupWizard(mode, [scene("one"), scene("two")], {
		markComplete: false,
		playWelcomeIntro: false,
	});
	await term.waitFor(() => screenHas("Scene one body"));
	const answered = signal(false);
	const notice = mode.showHookSelector(essenceOnNotice(true), choices).finally(() => answered.set(true));
	await term.settle();
	// Setup keeps the keys while it is on screen: Esc skips its scenes, not the notice.
	term.press("escape");
	await term.waitFor(() => screenHas("Scene two body"));
	term.press("escape");
	await setup;
	await term.waitFor(() => screenHas("Essence is on."));
	expect(answered()).toBe(false);
	term.feed(keys);
	expect(await notice).toBe(expected);
	await term.waitFor(() => !screenHas("Essence is on."));
});
