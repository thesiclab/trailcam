/**
 * A real `InteractiveMode` over a real `AgentSession` on an in-memory terminal: temp dir,
 * global settings, auth storage, bundled model registry and `claude-sonnet-4-5`.
 */
import { afterAll, afterEach, beforeAll, beforeEach, vi } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentOptions } from "@thesiclab/trailcam-agent-core";
import type { Api, Model } from "@thesiclab/trailcam-ai";
import { ModelRegistry } from "@thesiclab/trailcam-coding-agent/config/model-registry";
import type { ExtensionUIContext } from "@thesiclab/trailcam-coding-agent/extensibility/extensions/types";
import { resetSettingsForTest, Settings } from "@thesiclab/trailcam-coding-agent/config/settings";
import { InteractiveMode } from "@thesiclab/trailcam-coding-agent/modes/interactive-mode";
import { AgentSession } from "@thesiclab/trailcam-coding-agent/session/agent-session";
import type { AgentSessionConfig } from "@thesiclab/trailcam-coding-agent/session/agent-session-types";
import { AuthStorage } from "@thesiclab/trailcam-coding-agent/session/auth-storage";
import { SessionManager } from "@thesiclab/trailcam-coding-agent/session/session-manager";
import { EventBus } from "@thesiclab/trailcam-coding-agent/utils/event-bus";
import { TempDir } from "@thesiclab/trailcam-utils";
import { initTheme } from "../../src/ui/theme/service";
import { createModeTerminal, type ModeTerminal, type ModeTerminalOptions } from "./mode-terminal";
import { withUpstreamLook } from "./upstream-look";

export interface ModeHarnessOptions {
	/** Default: a file-backed manager rooted in the temp dir. */
	sessionManager?: (dir: string) => SessionManager;
	agent?: Omit<AgentOptions, "initialState">;
	session?: (env: {
		dir: string;
		modelRegistry: ModelRegistry;
		sessionManager: SessionManager;
	}) => Partial<AgentSessionConfig>;
	terminal?: ModeTerminalOptions;
	/** Start the terminal before constructing the mode, for tests that drive keys without `init`. */
	startTerminal?: boolean;
	/** Hand the mode a fresh `EventBus` (exposed as `eventBus`). */
	eventBus?: boolean;
	setToolUIContext?: (uiContext: ExtensionUIContext, hasUI: boolean) => void;
	/** Run after global settings init, before the session is built. */
	setup?: (env: { dir: string; authStorage: AuthStorage }) => void | Promise<void>;
}

export interface ModeHarness {
	tempDir: TempDir;
	dir: string;
	authStorage: AuthStorage;
	modelRegistry: ModelRegistry;
	model: Model<Api>;
	eventBus: EventBus;
	session: AgentSession;
	mode: InteractiveMode;
	term: ModeTerminal;
	dispose(): Promise<void>;
}

export async function createModeHarness(options: ModeHarnessOptions = {}): Promise<ModeHarness> {
	initTheme();
	resetSettingsForTest();
	const tempDir = TempDir.createSync("pi-mode-harness-");
	const dir = tempDir.path();
	withUpstreamLook(await Settings.init({ inMemory: true, cwd: dir }));
	const authStorage = await AuthStorage.create(path.join(dir, "auth.db"));
	await options.setup?.({ dir, authStorage });
	const modelRegistry = new ModelRegistry(authStorage);
	const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected claude-sonnet-4-5 in the registry");
	const sessionManager = options.sessionManager?.(dir) ?? SessionManager.create(dir, dir);
	const session = new AgentSession({
		agent: new Agent({
			...options.agent,
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
		}),
		sessionManager,
		settings: withUpstreamLook(Settings.isolated()),
		modelRegistry,
		...options.session?.({ dir, modelRegistry, sessionManager }),
	});
	const term = createModeTerminal(options.terminal);
	if (options.startTerminal) await term.start();
	const eventBus = new EventBus();
	const mode = new InteractiveMode(
		session,
		"test",
		options.setToolUIContext,
		undefined,
		undefined,
		options.eventBus ? eventBus : undefined,
		term.frame,
	);
	return {
		tempDir,
		dir,
		authStorage,
		modelRegistry,
		model,
		eventBus,
		session,
		mode,
		term,
		async dispose() {
			// The terminal hand-back waits on a real timer; a test's fake clock would never release it.
			vi.useRealTimers();
			mode.stop();
			await mode.shell.stop();
			term.dispose();
			await session.dispose();
			vi.restoreAllMocks();
			authStorage.close();
			tempDir.removeSync();
			resetSettingsForTest();
		},
	};
}

/**
 * Register hooks that build a fresh harness per test (`"each"`) or once per suite (`"all"`);
 * the returned object holds the current harness's fields.
 */
export function useModeHarness(options: ModeHarnessOptions = {}, scope: "each" | "all" = "each"): ModeHarness {
	const harness = {} as ModeHarness;
	const [before, after] = scope === "each" ? [beforeEach, afterEach] : [beforeAll, afterAll];
	before(async () => {
		Object.assign(harness, await createModeHarness(options));
	});
	after(() => harness.dispose());
	if (scope === "all") afterEach(() => vi.restoreAllMocks());
	return harness;
}
