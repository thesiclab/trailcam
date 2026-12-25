import { getEnvironmentData, setEnvironmentData } from "node:worker_threads";
import { logger } from "@oh-my-pi/pi-utils";
import { getLaunchShellEnv } from "@oh-my-pi/pi-utils/env";
import { loadExtensionFromFactory, loadExtensions } from "../../extensibility/extensions/loader";
import type {
	Extension,
	ExtensionContext,
	ExtensionFactory,
	ExtensionRuntime,
} from "../../extensibility/extensions/types";
import type { ToolSession } from "../../tools";
import type { EventBus } from "../../utils/event-bus";
import { guards } from "../guards";
import { aiCredit } from "./ai-credit";
import { hookApproved, hookModule } from "./approval";
import { buildRules } from "./build-rules";
import { type HookWhen, readSwitch, type UserHook } from "./file";
import { registerHooksMenu } from "./menu";
import { prHelperGuard } from "./pr-helper-guard";
import { prOpened, startPrHelpers } from "./pr-opened";
import { repoDeleteGuard } from "./repo-delete-guard";
import { restartClaimGuard } from "./restart-claim-guard";
import {
	commandHookExtension,
	type HookCommand,
	type HookCommands,
	type HookEvent,
	hookMatcher,
	hookTimeoutMs,
} from "./runner";
import { spawnGuard } from "./spawn-guard";
import { currentHooks, type HooksState, recordFired } from "./state";

const agentDirKey = "trailcam-hooks-agent-dir";

/** Turn hooks on for every session of this process and of the worker threads it starts later; undefined is off. */
export function enableHooks(agentDir: string | undefined): void {
	setEnvironmentData(agentDirKey, agentDir);
}

const events: Record<HookWhen, HookEvent> = {
	"session-start": "SessionStart",
	message: "UserPromptSubmit",
	"before-tool": "PreToolUse",
	"after-tool": "PostToolUse",
	reply: "Stop",
	"before-compact": "PreCompact",
	"session-end": "SessionEnd",
};

const isOn = (hook: UserHook) => readSwitch(hook.switch) !== false;

/** The user's command hooks by event, rebuilt only when hooks.yml changed. */
function userCommands(agentDir: string, env: NodeJS.ProcessEnv): () => HookCommands {
	let built: { state: HooksState; commands: Map<HookEvent, HookCommand[]> } | undefined;
	return () => {
		const state = currentHooks(agentDir);
		if (built?.state === state) return built.commands;
		const commands = new Map<HookEvent, HookCommand[]>();
		for (const hook of state.file.hooks) {
			if (!hook.run || !hook.when || !isOn(hook)) continue;
			const event = events[hook.when];
			const list = commands.get(event) ?? [];
			commands.set(event, list);
			list.push({
				label: hook.name,
				command: hook.run,
				// People write Trailcam's own tool names in lower case; scripts read Bash, Edit and Read.
				matcher: hook.match ? hookMatcher(hook.match, "i") : undefined,
				enabled: cwd => hookApproved(agentDir, hook, cwd, env),
				timeoutMs: hookTimeoutMs(event, hook.timeout),
				failClosed: hook["if-it-fails"] === "block" ? "if-it-fails" : undefined,
				settings: hook.settings,
				onRun: () => recordFired(agentDir, hook.name),
			});
		}
		built = { state, commands };
		return commands;
	};
}

/** Module hooks that did not load, for the main session to report. */
const loadProblems = new Set<string>();

/**
 * Load the user's module hooks as extensions that stop answering once they are switched off. Like command hooks, they
 * see only tool calls in started agents.
 */
async function moduleHooks(
	agentDir: string,
	env: NodeJS.ProcessEnv,
	cwd: string,
	eventBus: EventBus,
	runtime: ExtensionRuntime,
): Promise<Extension[]> {
	const hooks = currentHooks(agentDir).file.hooks.filter(
		hook => hook.file && isOn(hook) && hookApproved(agentDir, hook, cwd, env),
	);
	const extensions: Extension[] = [];
	for (const hook of hooks) {
		const loaded = await loadExtensions([hookModule(agentDir, hook.file!)], cwd, eventBus, runtime);
		for (const { path, error } of loaded.errors) {
			logger.error("Failed to load hook", { name: hook.name, path, error });
			loadProblems.add(`Hook ${hook.name} did not load: ${error}`);
		}
		for (const extension of loaded.extensions) {
			for (const [event, handlers] of extension.handlers) {
				const everyAgent = event === "tool_call" || event === "tool_result";
				for (const [index, handler] of handlers.entries()) {
					handlers[index] = async (...args) => {
						if (!everyAgent && (args[1] as ExtensionContext).agent.kind !== "main") return undefined;
						const now = currentHooks(agentDir).file.hooks.find(({ name }) => name === hook.name);
						if (!now || now.file !== hook.file || !isOn(now)) return undefined;
						recordFired(agentDir, hook.name);
						return handler(...args);
					};
				}
			}
			extensions.push(extension);
		}
	}
	return extensions;
}

/**
 * The guards and hooks that every session runs, the main one and those of started agents. `treeBus` is the bus a main
 * session shares with every agent under it.
 */
export async function bindToolHooks(
	cwd: string,
	eventBus: EventBus,
	runtime: ExtensionRuntime,
	treeBus: EventBus = eventBus,
): Promise<Extension[]> {
	const agentDir = getEnvironmentData(agentDirKey);
	if (typeof agentDir !== "string") return [];
	const bind = (factory: ExtensionFactory, name: string) =>
		loadExtensionFromFactory(factory, cwd, eventBus, runtime, name);
	const extensions = [
		await bind(pi => {
			guards(pi, agentDir);
			repoDeleteGuard(pi, agentDir);
			spawnGuard(pi, agentDir);
			aiCredit(pi, agentDir);
			prHelperGuard(pi, agentDir);
			prOpened(pi, agentDir, treeBus);
		}, "<trailcam-guards>"),
		await bind(pi => buildRules(pi, agentDir), "<trailcam-build-rules>"),
	];
	// Without the launch environment a project's dotenv file could choose what a hook runs.
	const env = getLaunchShellEnv();
	if (!env) return extensions;
	extensions.push(
		await bind(commandHookExtension(userCommands(agentDir, env), env, { only: "tools" }), "<trailcam-hooks>"),
		...(await moduleHooks(agentDir, env, cwd, eventBus, runtime)),
	);
	return extensions;
}

/** Lets a main session start the pull request helper; returns what ends that. */
export function bindPrHelpers(
	session: ToolSession,
	treeBus: EventBus,
	notify: (text: string) => void,
): (() => void) | undefined {
	const agentDir = getEnvironmentData(agentDirKey);
	const env = getLaunchShellEnv();
	return typeof agentDir === "string" && env ? startPrHelpers(session, agentDir, treeBus, env, notify) : undefined;
}

/** What only the main session has: its own events, the /hooks menu, and the notice about a broken hooks.yml. */
export function sessionHooks(agentDir: string, env: NodeJS.ProcessEnv | undefined): ExtensionFactory {
	return async pi => {
		let reported: string | undefined;
		const report = (_event: unknown, ctx: ExtensionContext) => {
			const { problem } = currentHooks(agentDir);
			if (problem && problem !== reported) {
				ctx.ui.notify(
					`${problem}. Your own hooks are off until this is fixed. Trailcam's own run with their last good settings.`,
					"error",
				);
			}
			reported = problem;
			for (const text of loadProblems) ctx.ui.notify(text, "error");
			loadProblems.clear();
		};
		pi.on("session_start", report);
		pi.on("input", report);
		pi.on("tool_result", report);
		registerHooksMenu(pi, agentDir);
		restartClaimGuard(pi, agentDir);
		if (env) await commandHookExtension(userCommands(agentDir, env), env, { only: "session" })(pi);
	};
}
