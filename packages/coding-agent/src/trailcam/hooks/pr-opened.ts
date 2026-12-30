import * as path from "node:path";
import { ThinkingLevel } from "@thesiclab/trailcam-agent-core/thinking";
import * as vcs from "@thesiclab/trailcam-natives/vcs";
import { errorMessage } from "@thesiclab/trailcam-utils/type-guards";
import { expandTilde } from "@thesiclab/trailcam-utils/path";
import { disabledProviderIds, normalizeModelPatternList, resolveModelOverride } from "../../config/model-resolver";
import { MODEL_ROLES } from "../../config/model-roles";
import type { ExtensionAPI, ExtensionContext, ToolResultEvent } from "../../extensibility/extensions/types";
import { formatTaskResultSummary } from "../../task/result-summary";
import { reserveStructuredSubagentId, runStructuredSubagent } from "../../task/structured-subagent";
import type { ToolSession } from "../../tools";
import type { EventBus } from "../../utils/event-bus";
import { cfgSubagentsModel } from "../guard-settings";
import { prHelper, prHelperTask } from "./pr-helper-guard";
import { runCommands, skipOptions, unreadable } from "./shell";
import { shippedHook } from "./shipped";
import { recordFired } from "./state";

export const prOpenedHook = "pr-opened";
const hook = prOpenedHook;
const channel = "trailcam:pull-request-opened";

interface Opened {
	url: string;
	/** The folder it was opened from; undefined when only the shell can tell. */
	folder?: string;
}

/** The pull request a tool call that worked has opened. */
async function openedBy(event: ToolResultEvent, cwd: string): Promise<Opened | undefined> {
	if (event.isError) return;
	const text = event.content.map(part => (part.type === "text" ? part.text : "")).join("\n");
	const urls = [...text.matchAll(/https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/\d+\b/g)];
	if (!urls.length) return;
	const { input } = event;
	if (/(?:^|_)create_pull_request$/i.test(event.toolName)) {
		// The answer can quote other pull requests, in the body for example.
		const repo = `${input.owner}/${input.repo}`.toLowerCase();
		const own = urls.find(url => url[1].toLowerCase() === repo) ?? urls[0];
		return { url: own[0], folder: cwd };
	}
	if (event.toolName !== "bash" || typeof input.command !== "string") return;
	// gh refused: the pull request was there before this call.
	if (text.includes("already exists")) return;
	let folder: string | undefined = cwd;
	for (const { name, args } of (await runCommands(input.command)).commands) {
		if (name === "cd") {
			const target = args[0] ?? "~";
			folder = folder && !unreadable.test(target) ? path.resolve(folder, expandTilde(target)) : undefined;
		}
		if (name !== "gh") continue;
		const [group, ...rest] = skipOptions(args, ["-R", "--repo"]);
		const [verb, ...flags] = skipOptions(rest, ["-R", "--repo"]);
		if (group !== "pr" || (verb !== "create" && verb !== "new")) continue;
		if (flags.some(flag => ["--dry-run", "--help", "-h"].includes(flag))) continue;
		return { url: urls.at(-1)![0], folder };
	}
}

/** Asks the person at the terminal which of their models the helper uses. Undefined when they dismiss it. */
export async function chooseHelperModel(
	{ ui, modelRegistry }: Pick<ExtensionContext, "ui" | "modelRegistry">,
	current: unknown,
): Promise<string | undefined> {
	const models = modelRegistry.getAvailable().map(({ provider, id }) => `${provider}/${id}`);
	if (!models.length) throw new Error("no model is available. Sign in to a provider first");
	const labels = models.map(model => model.replace(/[\p{Cc}\p{Cf}]+/gu, " "));
	const answer = await ui.select("Which model gets new pull requests ready to merge?", labels, {
		hostOnly: true,
		initialIndex: Math.max(
			0,
			models.findIndex(model => model === current),
		),
	});
	return models[labels.indexOf(answer ?? "")];
}

/** Reports a pull request that any session opened to the main one, over the bus they share. */
export function prOpened(pi: ExtensionAPI, agentDir: string, bus: EventBus): void {
	pi.on("tool_result", async (event, ctx) => {
		if (ctx.agent.name === prHelper || !shippedHook(agentDir, hook).on) return;
		const opened = await openedBy(event, ctx.cwd);
		if (opened) bus.emit(channel, opened);
	});
}

/** The branch the helper may push and its remote, or why it cannot work in this folder. */
async function checkout({ url, folder }: Opened, env: NodeJS.ProcessEnv): Promise<{ branch: string; remote: string }> {
	const repository = folder ? vcs.git(folder) : null;
	if (!repository) throw new Error("the folder it was opened from is not known");
	const child = Bun.spawn(["gh", "pr", "view", url, "--json", "headRefName", "--jq", ".headRefName"], {
		cwd: folder,
		env,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "ignore",
		timeout: 20_000,
	});
	const [answer, status] = await Promise.all([child.stdout.text(), child.exited]);
	const branch = answer.trim();
	if (status !== 0 || !branch) throw new Error("gh could not read the pull request");
	if ((await repository.currentBranch()) !== branch) throw new Error(`${folder} is not on its branch, ${branch}`);
	const { staged, unstaged, untracked } = await repository.statusSummary();
	if (staged || unstaged || untracked) throw new Error(`${folder} has uncommitted changes`);
	return { branch, remote: (await repository.configGet(`branch.${branch}.remote`)) || "origin" };
}

/** Start on the hook's explicit choices or inherit the user's task/default role when omitted. */
async function startHelper(
	session: ToolSession,
	agentDir: string,
	opened: Opened,
	env: NodeJS.ProcessEnv,
): Promise<void> {
	const { model: saved } = shippedHook(agentDir, hook).settings;
	const authority = session.settings.grantAuthority();
	const pin = (saved === "" ? undefined : saved) ?? (cfgSubagentsModel.get(authority).trim() || undefined);
	const selection =
		pin ?? authority.getModelRole("pr-helper") ?? authority.getModelRole("task") ?? authority.getModelRole("default");
	if (typeof selection !== "string" || !selection) throw new Error("no model is chosen for it. Choose one in /hooks");
	const { modelRegistry, asyncJobManager } = session;
	if (!modelRegistry || !asyncJobManager) throw new Error("this session cannot run background agents");
	await modelRegistry.awaitBackgroundRefresh();
	const disabled = disabledProviderIds(session.settings);
	const candidates = modelRegistry
		.getAvailable()
		.filter(model => MODEL_ROLES.task.accepts(model) && !disabled.has(model.provider));
	const { model, thinkingLevel } = resolveModelOverride(
		pin ? [selection] : normalizeModelPatternList(selection),
		{ getAvailable: () => candidates },
		authority,
		{ exactOnly: true },
	);
	if (!model) throw new Error(`its model ${selection} is not available. Choose another in /hooks`);
	const task = prHelperTask({ url: opened.url, ...(await checkout(opened, env)) });
	const id = await reserveStructuredSubagentId(session, { label: `PullRequest${opened.url.split("/").at(-1)}` });
	asyncJobManager.register(
		"task",
		id,
		async ({ signal, reportProgress }) => {
			const startedAt = Date.now();
			const { result, mergeSummary } = await runStructuredSubagent({
				// The session's own folder is a getter, so the helper's is defined over it.
				session: Object.create(session, { cwd: { value: opened.folder, enumerable: true } }) as ToolSession,
				invocationKind: "task",
				agent: prHelper,
				assignment: task,
				pinnedModel: { model, thinkingLevel: thinkingLevel ?? model.thinking?.defaultLevel ?? ThinkingLevel.Off },
				inheritPlan: false,
				structured: false,
				detached: true,
				retainArtifacts: true,
				identity: { id },
				signal,
				onProgress: progress =>
					void reportProgress(`Running agent ${id}...`, {
						projectAgentsDir: null,
						results: [],
						totalDurationMs: Date.now() - startedAt,
						progress: [progress],
					}),
			});
			const text = formatTaskResultSummary(result, { totalDurationMs: Date.now() - startedAt, mergeSummary });
			if (result.exitCode !== 0 || result.error || result.aborted) throw new Error(text);
			return text;
		},
		{ id, agentId: id, ownerId: session.getAgentId?.() ?? undefined },
	);
	recordFired(agentDir, hook);
}

/** Starts one helper for each pull request reported on `bus`. For the main session; returns the unsubscribe. */
export function startPrHelpers(
	session: ToolSession,
	agentDir: string,
	bus: EventBus,
	env: NodeJS.ProcessEnv,
	notify: (text: string) => void,
): () => void {
	const started = new Set<string>();
	return bus.on(channel, async data => {
		const opened = data as Opened;
		const key = opened.url.toLowerCase();
		if (started.has(key)) return;
		started.add(key);
		try {
			await startHelper(session, agentDir, opened, env);
			notify(`An agent started to get ${opened.url} ready to merge.`);
		} catch (error) {
			started.delete(key);
			notify(`No agent started for ${opened.url}: ${errorMessage(error)}.`);
		}
	});
}
