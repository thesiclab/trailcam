import { getEnvironmentData, setEnvironmentData } from "node:worker_threads";
import { logger } from "@thesiclab/trailcam-utils";
import { getLaunchShellEnv } from "@thesiclab/trailcam-utils/env";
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
import { canonicalPath, fingerprint } from "../trust-store";
import { aiCredit } from "./ai-credit";
import { approvalGuard, hookApproved, hookIsOn, hookModule, reviewHooks } from "./approval";
import { bindMainScreen } from "./ask";
import { buildRules } from "./build-rules";
import { builderTimeLimit } from "./builder-time-limit";
import type { HookWhen } from "./file";
import { foreman } from "./foreman";
import { hookReasons } from "./hook-reasons";
import { registerHooksMenu } from "./menu";
import { notesGuard } from "./notes-guard";
import { prHelperGuard } from "./pr-helper-guard";
import { prOpened, startPrHelpers } from "./pr-opened";
import { protectedFiles } from "./protected-files";
import { repoDeleteGuard } from "./repo-delete-guard";
import {
	commandHookExtension,
	type HookCommand,
	type HookCommands,
	type HookEvent,
	hookMatcher,
	hookTimeoutMs,
} from "./runner";
import { secondReview } from "./second-review";
import { spawnGuard } from "./spawn-guard";
import { currentHooks, type HooksState, recordFired } from "./state";
import { ticketGuard } from "./ticket-guard";
import { unfinishedWork } from "./unfinished-work";

const agentDirKey = "trailcam-hooks-agent-dir";
const attendedKey = "trailcam-hooks-attended";

/**
 * Turn hooks on for every session of this process and of the worker threads it starts later; undefined is off.
 * `attended` says that a person is at the terminal.
 */
export function enableHooks(agentDir: string | undefined, attended = false): void {
	setEnvironmentData(agentDirKey, agentDir);
	setEnvironmentData(attendedKey, attended);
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

/** The user's command hooks by event, rebuilt only when hooks.yml changed. */
function userCommands(agentDir: string, env: NodeJS.ProcessEnv): () => HookCommands {
	let built: { state: HooksState; commands: Map<HookEvent, HookCommand[]> } | undefined;
	return () => {
		const state = currentHooks(agentDir);
		if (built?.state === state) return built.commands;
		const commands = new Map<HookEvent, HookCommand[]>();
		for (const hook of state.file.hooks) {
			if (!hook.run || !hook.when || !hookIsOn(hook)) continue;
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
 * The user's module hooks, as extensions of one session. Like command hooks, they see only tool calls in started agents.
 * An extension stops answering once its hook is switched off or a newer version of its file has loaded.
 */
function moduleHooks(
	agentDir: string,
	env: NodeJS.ProcessEnv,
	cwd: string,
	eventBus: EventBus,
	runtime: ExtensionRuntime,
): () => Promise<Extension[]> {
	const loaded = new Map<string, string>();
	let seen: HooksState | undefined;

	/** Load the approved hooks that are not loaded as they are now. */
	return async () => {
		const state = currentHooks(agentDir);
		// Changes with hooks.yml and with the approvals.
		if (state === seen) return [];
		seen = state;
		const extensions: Extension[] = [];
		for (const hook of state.file.hooks) {
			if (!hook.file || !hookIsOn(hook) || !hookApproved(agentDir, hook, cwd, env)) continue;
			const file = hookModule(agentDir, hook.file);
			let version = file;
			try {
				version += fingerprint(canonicalPath(file) ?? file).sha256;
			} catch {
				// The load reports it.
			}
			if (loaded.get(hook.name) === version) continue;
			loaded.set(hook.name, version);
			const result = await loadExtensions([file], cwd, eventBus, runtime);
			for (const { path, error } of result.errors) {
				logger.error("Failed to load hook", { name: hook.name, path, error });
				loadProblems.add(`Hook ${hook.name} did not load: ${error}`);
			}
			for (const extension of result.extensions) {
				for (const [event, handlers] of extension.handlers) {
					const everyAgent = event === "tool_call" || event === "tool_result";
					for (const [index, handler] of handlers.entries()) {
						handlers[index] = async (...args) => {
							if (!everyAgent && (args[1] as ExtensionContext).agent.kind !== "main") return undefined;
							if (loaded.get(hook.name) !== version) return undefined;
							const now = currentHooks(agentDir).file.hooks.find(({ name }) => name === hook.name);
							if (!now || now.file !== hook.file || !hookIsOn(now)) return undefined;
							recordFired(agentDir, hook.name);
							return handler(...args);
						};
					}
				}
				extensions.push(extension);
			}
		}
		return extensions;
	};
}

/**
 * The guards and hooks that every session runs, the main one and those of started agents. `add` joins the module hooks
 * the user approves later to the running session. `treeBus` is the bus a main session shares
 * with every agent under it.
 */
export async function bindToolHooks(
	cwd: string,
	eventBus: EventBus,
	runtime: ExtensionRuntime,
	add: (extensions: Extension[]) => Promise<void>,
	treeBus: EventBus = eventBus,
): Promise<Extension[]> {
	const agentDir = getEnvironmentData(agentDirKey);
	if (typeof agentDir !== "string") return [];
	const bind = (factory: ExtensionFactory, name: string) =>
		loadExtensionFromFactory(factory, cwd, eventBus, runtime, name);
	const extensions = [
		await bind(approvalGuard, "<trailcam-approvals>"),
		await bind(pi => {
			guards(pi, agentDir);
			repoDeleteGuard(pi, agentDir);
			spawnGuard(pi, agentDir);
			secondReview(pi, agentDir);
			aiCredit(pi, agentDir);
			prHelperGuard(pi, agentDir);
			prOpened(pi, agentDir, treeBus);
			// Without a person nobody could be told, and the builder would stay paused.
			if (getEnvironmentData(attendedKey) === true) builderTimeLimit(pi, agentDir);
		}, "<trailcam-guards>"),
		await bind(pi => buildRules(pi, agentDir), "<trailcam-build-rules>"),
		await bind(pi => foreman(pi, agentDir), "<trailcam-foreman>"),
	];
	// Without the launch environment a project's dotenv file could choose what a hook runs.
	const env = getLaunchShellEnv();
	extensions.push(await bind(pi => ticketGuard(pi, agentDir, env), "<trailcam-ticket-guard>"));
	// After the other guards: nobody is asked about a call one of them blocks.
	extensions.push(await bind(pi => protectedFiles(pi, agentDir), "<trailcam-protected-files>"));
	extensions.push(await bind(pi => notesGuard(pi, agentDir), "<trailcam-notes-guard>"));
	extensions.push(
		await bind(pi => {
			// Before the review, which shows the reason.
			hookReasons(pi, agentDir, env ?? {});
			pi.on("tool_result", (_event, ctx) => reviewHooks(agentDir, ctx.cwd));
		}, "<trailcam-hook-review>"),
	);
	if (!env) return extensions;
	const modules = moduleHooks(agentDir, env, cwd, eventBus, runtime);
	let joined = Promise.resolve();
	// Hooks added here still see the event that is being handled.
	const join = () =>
		(joined = joined
			.catch(() => {})
			.then(async () => {
				const added = await modules();
				if (added.length) await add(added);
			}));
	extensions.push(
		...(await modules()),
		await bind(pi => {
			pi.on("input", join);
			pi.on("tool_call", join);
		}, "<trailcam-hook-modules>"),
		await bind(commandHookExtension(userCommands(agentDir, env), env, { only: "tools" }), "<trailcam-hooks>"),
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
		bindMainScreen(pi);
		let reported: string | undefined;
		const report = (_event: unknown, ctx: ExtensionContext) => {
			const { problem } = currentHooks(agentDir);
			if (problem && problem !== reported) {
				ctx.ui.notify(
					`${problem}. Your own hooks are off until this is fixed. Trailcam's own run with their last approved settings.`,
					"error",
				);
			}
			reported = problem;
			for (const text of loadProblems) ctx.ui.notify(text, "error");
			loadProblems.clear();
		};
		const start = (event: unknown, ctx: ExtensionContext) => {
			report(event, ctx);
			reviewHooks(agentDir, ctx.cwd);
		};
		pi.on("session_start", start);
		pi.on("input", start);
		pi.on("tool_result", report);
		registerHooksMenu(pi, agentDir);
		unfinishedWork(pi, agentDir);
		if (env) await commandHookExtension(userCommands(agentDir, env), env, { only: "session" })(pi);
	};
}
