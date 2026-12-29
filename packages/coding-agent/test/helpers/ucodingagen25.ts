import { afterEach, beforeAll, beforeEach } from "bun:test";
import { Agent } from "@thesiclab/trailcam-agent-core";
import { ModelRegistry } from "@thesiclab/trailcam-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@thesiclab/trailcam-coding-agent/config/settings";
import { InteractiveMode } from "@thesiclab/trailcam-coding-agent/modes/interactive-mode";
import { AgentSession } from "@thesiclab/trailcam-coding-agent/session/agent-session";
import { AuthStorage } from "@thesiclab/trailcam-coding-agent/session/auth-storage";
import { SessionManager } from "@thesiclab/trailcam-coding-agent/session/session-manager";
import { TempDir } from "@thesiclab/trailcam-utils";
import { initTheme } from "../../src/ui/theme/service";
import { createModeTerminal, type ModeTerminal } from "./mode-terminal";
import { withUpstreamLook } from "./upstream-look";

export function interactiveFixture(prefix: string, dimensions?: { columns: number; rows: number }) {
	let dir: TempDir;
	let auth: AuthStorage;
	let session: AgentSession;
	let mode: InteractiveMode;
	let term: ModeTerminal;
	beforeAll(() => {
		initTheme();
	});
	beforeEach(async () => {
		resetSettingsForTest();
		dir = TempDir.createSync(prefix);
		withUpstreamLook(await Settings.init({ inMemory: true, cwd: dir.path() }));
		auth = await AuthStorage.create(dir.join("testauth.db"));
		const modelRegistry = new ModelRegistry(auth);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 in registry");
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(dir.path(), dir.path()),
			settings: withUpstreamLook(Settings.isolated()),
			modelRegistry,
		});
		start(dimensions);
	});
	afterEach(async () => {
		mode?.stop();
		await mode?.shell.stop();
		term?.dispose();
		await session?.dispose();
		auth?.close();
		dir?.removeSync();
		resetSettingsForTest();
	});
	function start(size = dimensions) {
		mode?.stop();
		term?.dispose();
		term = createModeTerminal(size ? { ...size, settings: session.settings } : undefined);
		mode = new InteractiveMode(
			session,
			"test",
			size ? () => {} : undefined,
			undefined,
			undefined,
			undefined,
			term.frame,
		);
	}
	return {
		get dir() {
			return dir;
		},
		get session() {
			return session;
		},
		get term() {
			return term;
		},
		get mode() {
			return mode;
		},
		start,
		useWelcomeFrame() {
			mode.stop();
			mode = new InteractiveMode(session, "test");
		},
	};
}
