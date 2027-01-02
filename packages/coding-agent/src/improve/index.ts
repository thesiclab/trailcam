import { ptree } from "@thesiclab/trailcam-utils";
import type { Settings } from "../config/settings";
import { buildNonInteractiveEnv } from "../exec/non-interactive-env";
import type { ToolSession } from "../tools";
import { previewLine } from "../utils/render-utils";
import { planImprovement, tryImprovement } from "./agent";
import { type CommandRun, describeGain, gainPercent, type ImproveResult, runImproveLoop } from "./loop";
import { formatPlan, type ImprovePlan } from "./plan";
import { ImproveWorkspace } from "./workspace";

const SUMMARY_WIDTH = 80;

export interface ImproveUi {
	/** Shows the plan and waits for the one yes. */
	approve(plan: string): Promise<boolean>;
	onTry(line: string): void;
}

/** Runs `command` in `cwd` with the user's shell; a stop or timeout ends everything it started. */
async function runCommand(
	settings: Settings,
	cwd: string,
	command: string,
	signal: AbortSignal,
	timeout?: number,
): Promise<CommandRun> {
	const { shell, args, env, prefix } = settings.getShellConfig();
	const started = performance.now();
	const done = await ptree.exec([shell, ...args, prefix ? `${prefix} ${command}` : command], {
		cwd,
		env: { ...env, ...buildNonInteractiveEnv() },
		signal,
		timeout,
		detached: true,
		allowNonZero: true,
		allowAbort: true,
	});
	return {
		ok: done.ok,
		timedOut: done.exitError?.aborted === true && !signal.aborted,
		seconds: (performance.now() - started) / 1000,
		stdout: done.stdout,
	};
}

function formatScore(plan: ImprovePlan, score: number): string {
	if (plan.score === "seconds") return `${score.toFixed(2)}s`;
	return plan.unit ? `${score} ${plan.unit}` : String(score);
}

const ENDED = {
	tries: "all tries are used",
	time: "the time is up",
	stopped: "you stopped it",
	blocked: "it could not go on",
} as const;

/** What the user reads at the end. */
export function formatReport(
	plan: ImprovePlan,
	base: string,
	branch: string | undefined,
	result: ImproveResult,
): string {
	const { before, after } = result;
	return [
		`/improve ${plan.goal}`,
		...(branch && before !== undefined && after !== undefined
			? [
					`${formatScore(plan, before)} before, ${formatScore(plan, after)} after: ${describeGain(plan, gainPercent(plan, before, after))}.`,
				]
			: [
					`Nothing was kept, so there is no branch.${before === undefined ? "" : ` The score stays ${formatScore(plan, before)}.`}`,
				]),
		...result.tries.map(({ line }) => line),
		`Ended because ${result.reason ?? ENDED[result.ended]}.`,
		...(branch ? [`Branch: ${branch} at ${result.commit.slice(0, 10)}, started from ${base.slice(0, 10)}`] : []),
		`Measured with: ${plan.measure}`,
	].join("\n");
}

/**
 * One `/improve` run: plan, one yes, then tries until a limit. Returns the report, or undefined when
 * the user said no. The user's own checkout is only read.
 */
export async function runImprove(
	session: ToolSession,
	goal: string,
	ui: ImproveUi,
	signal: AbortSignal,
): Promise<string | undefined> {
	const { settings } = session;
	const workspace = await ImproveWorkspace.create(session.cwd, goal, settings);
	try {
		const { work, bench, base } = workspace;
		const plan = await planImprovement(session, work.path, goal, signal);
		if (!(await ui.approve(formatPlan(plan, workspace.uncommitted)))) return undefined;
		const result = await runImproveLoop(
			plan,
			base,
			{
				checkout: commit => workspace.reset(bench, commit),
				run: (command, runSignal, timeoutMs) => runCommand(settings, bench.path, command, runSignal, timeoutMs),
				async attempt(from, tries, trySignal) {
					await workspace.reset(work, from);
					const said = await tryImprovement(session, work.path, plan, tries, trySignal);
					const summary = previewLine(said, SUMMARY_WIDTH) || "a change";
					return { summary, ...(await workspace.commit(plan, from, summary)) };
				},
				keep: commit => workspace.keep(commit),
				onTry: ui.onTry,
			},
			signal,
		);
		return formatReport(plan, base, workspace.branch, result);
	} finally {
		await workspace.remove();
	}
}
