import { afterAll, afterEach, beforeAll, beforeEach, vi } from "bun:test";
import { Settings } from "@thesiclab/trailcam-coding-agent/config/settings";
import { disposeAllVmContexts } from "@thesiclab/trailcam-coding-agent/eval/js/context-manager";
import { JsRuntime, type RuntimeHooks } from "@thesiclab/trailcam-coding-agent/eval/js/shared/runtime";
import { disposeAllKernelSessions } from "@thesiclab/trailcam-coding-agent/eval/py/executor";
import { disposePyToolBridge } from "@thesiclab/trailcam-coding-agent/eval/py/tool-bridge";
import type { EvalDisplayOutput } from "@thesiclab/trailcam-coding-agent/eval/types";
import { AgentStorage } from "@thesiclab/trailcam-coding-agent/session/agent-storage";
import type { ToolSession } from "@thesiclab/trailcam-coding-agent/tools";
import { createRoot, resolveChildren, type UiNode } from "@thesiclab/trailcam-tui";
import { paintNode, staticEnvironment } from "@thesiclab/trailcam-tui/term/paint";
import { stripEscapes } from "@thesiclab/trailcam-tui/text/ansi";
import { loadThemeSync } from "@thesiclab/trailcam-tui/theme/loader";
import { $which, setAgentDir, TempDir } from "@thesiclab/trailcam-utils";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./settings-test-state";
import { trackedFilesPrefix } from "./tracked-files";

/** Real Python kernels only under PI_PYTHON_INTEGRATION=1, like the other real-kernel suites. */
export const PYTHON_INTEGRATION = Bun.env.PI_PYTHON_INTEGRATION === "1";

/** Runtime hooks recording every text chunk and display output. */
export function collectHooks(callTool: RuntimeHooks["callTool"] = async () => undefined): {
	hooks: RuntimeHooks;
	texts: string[];
	displays: EvalDisplayOutput[];
} {
	const texts: string[] = [];
	const displays: EvalDisplayOutput[] = [];
	const hooks: RuntimeHooks = {
		onText: chunk => void texts.push(chunk),
		onDisplay: output => void displays.push(output),
		callTool,
	};
	return { hooks, texts, displays };
}

/** One JsRuntime shared by the enclosing describe, disposed after it. */
export function sharedJsRuntime(sessionId: string): () => JsRuntime {
	let runtime: JsRuntime | undefined;
	beforeAll(() => {
		runtime = new JsRuntime({ initialCwd: process.cwd(), sessionId });
	});
	afterAll(() => runtime?.dispose());
	return () => runtime!;
}

/**
 * Per-test sandbox for real `EvalTool` runs: isolated settings, a temp agent dir, and teardown of every
 * JS worker, Python kernel and tool bridge. `session()` builds a top-level session rooted in the temp dir.
 */
export function evalToolSandbox(
	prefix: string,
	options?: { trackFileChanges?: boolean },
): {
	dir: () => string;
	session: (settings?: Record<string, unknown>, extra?: Partial<ToolSession>) => ToolSession;
} {
	let temp: TempDir | undefined;
	let settingsState: SettingsTestState;
	beforeEach(() => {
		settingsState = beginSettingsTest();
		temp = TempDir.createSync(options?.trackFileChanges ? trackedFilesPrefix(`${prefix}-`) : `${prefix}-`);
		setAgentDir(temp.join("agent"));
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await disposeAllVmContexts();
		await disposeAllKernelSessions();
		await disposePyToolBridge();
		restoreSettingsTestState(settingsState);
		// The tools opened `<agentDir>/agent.db`; Windows cannot delete an open database.
		AgentStorage.close();
		temp?.removeSync();
	});
	const dir = () => temp!.path();
	return {
		dir,
		session(settings = {}, extra = {}) {
			const id = `${prefix}-${crypto.randomUUID()}`;
			return {
				cwd: dir(),
				hasUI: false,
				skills: [],
				settings: Settings.isolated({
					"eval.autoProvision": false,
					"python.interpreter": Bun.env.PYTHON ?? $which("python3") ?? $which("python") ?? "",
					...settings,
				}),
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				getArtifactsDir: () => null,
				getSessionId: () => id,
				getEvalSessionId: () => id,
				...extra,
			};
		},
	};
}

/**
 * Mounts `view` (a thunk returning JSX) in a reactive root under the dark theme — ASCII symbols when asked —
 * and runs `check` with a painter of its rows (escapes stripped); the root is disposed afterwards.
 */
export function withPainted<T>(
	view: () => unknown,
	check: (paint: (width: number) => string[], node: UiNode) => T,
	options: { ascii?: boolean } = {},
): T {
	return createRoot(dispose => {
		try {
			const [node] = resolveChildren(view())();
			if (!node) throw new Error("view rendered no node");
			const env = staticEnvironment(loadThemeSync("dark", options.ascii ? { symbolPreset: "ascii" } : undefined));
			return check(width => paintNode(env, node, width).rows.map(stripEscapes), node);
		} finally {
			dispose();
		}
	});
}
