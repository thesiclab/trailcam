import { ptree } from "@thesiclab/trailcam-utils";
import type { Settings } from "../config/settings";
import { buildNonInteractiveEnv } from "../exec/non-interactive-env";
import type { ToolSession } from "../tools";
import { previewLine } from "../utils/render-utils";
import { planImprovement, tryImprovement } from "./agent";
import { type CommandRun, describeGain, gainPercent, type ImproveResult, runImproveLoop } from "./loop";
import { emptyFrozen, formatPlan, type ImprovePlan } from "./plan";
import { ImproveWorkspace } from "./workspace";

const SUMMARY_WIDTH = 80;

export interface ImproveUi {
	/** Shows the plan and waits for the one yes. */
	approve(plan: string): Promise<boolean>;
	onTry(line: string): void;
}

/** Runs `command` in `cwd` with the user's shell and ends everything it started. */
export async function runCommand(
	settings: Settings,
	cwd: string,
	command: string,
	signal: AbortSignal,
	timeout?: number,
): Promise<CommandRun> {
	const { shell, args, env, prefix } = settings.getShellConfig();
	const started = performance.now();
	using child = ptree.spawn([shell, ...args, prefix ? `${prefix} ${command}` : command], {
		cwd,
		env: { ...env, ...buildNonInteractiveEnv() },
		signal,
		timeout,
		detached: true,
	});
	const done = await child.wait({ allowNonZero: true, allowAbort: true });
	const seconds = (performance.now() - started) / 1000;
	if (process.platform !== "win32") {
		try {
			// A process left in the background would disturb the next measurement.
			process.kill(-child.pid, "SIGKILL");
		} catch {
			// Nothing was left.
		}
	}
	return {
		// A shell can exit 0 while a child keeps its output open until the timeout.
		ok: done.ok && !done.exitError?.aborted,
		timedOut: done.exitError?.aborted === true && !signal.aborted,
		seconds,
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

export interface ImproveReport {
	/** What the user reads at the end. */
	text: string;
	/** The branch holding the wins; undefined when nothing was kept. */
	branch: string | undefined;
}

function formatReport(plan: ImprovePlan, workspace: ImproveWorkspace, result: ImproveResult): string {
	const { before, after, commit } = result;
	const { base, branch } = workspace;
	const lines = [`/improve ${plan.goal}`];
	if (before !== undefined && after !== undefined) {
		const gain = describeGain(plan, gainPercent(plan, before, after));
		lines.push(`${formatScore(plan, before)} before, ${formatScore(plan, after)} after: ${gain}.`);
	} else {
		const score = before === undefined ? "" : ` The score stays ${formatScore(plan, before)}.`;
		lines.push(`Nothing was kept, so there is no branch.${score}`);
	}
	lines.push(...result.tries, `Ended because ${result.reason ?? ENDED[result.ended]}.`);
	if (branch?.tip === commit) {
		lines.push(`Branch: ${branch.name} at ${commit.slice(0, 10)}, started from ${base.slice(0, 10)}`);
	} else if (after !== undefined) {
		lines.push(`The last win is on no branch. Save it with: git branch improve-saved ${commit}`);
	}
	lines.push(`Measured with: ${plan.measure}`);
	return lines.join("\n");
}

/**
 * One `/improve` run: plan, one yes, then tries until a limit. Returns undefined when the user said
 * no. The user's own checkout is only read.
 */
export async function runImprove(
	session: ToolSession,
	goal: string,
	ui: ImproveUi,
	signal: AbortSignal,
): Promise<ImproveReport | undefined> {
	const { settings } = session;
	const workspace = await ImproveWorkspace.create(session.cwd, goal);
	const { base } = workspace;
	let plan: ImprovePlan;
	let result: ImproveResult;
	let left: readonly string[] = [];
	try {
		plan = await planImprovement(session, await workspace.open("work", base), goal, signal);
		const [empty] = emptyFrozen(plan, await workspace.files());
		if (empty) throw new Error(`The plan was not usable: it freezes ${empty}, which matches no file.`);
		if (!(await ui.approve(formatPlan(plan, workspace.uncommitted)))) return undefined;
		const approved = plan;
		let bench = "";
		result = await runImproveLoop(
			approved,
			base,
			{
				async checkout(commit) {
					bench = await workspace.open("bench", commit);
				},
				run: (command, runSignal, timeoutMs) => runCommand(settings, bench, command, runSignal, timeoutMs),
				async attempt(from, tries, trySignal) {
					const folder = await workspace.open("work", from);
					const said = await tryImprovement(session, folder, approved, tries, trySignal);
					const summary = previewLine(said, SUMMARY_WIDTH) || "a change";
					return { summary, ...(await workspace.commit(folder, approved, from, summary)) };
				},
				keep: commit => workspace.keep(commit),
				onTry: ui.onTry,
			},
			signal,
		);
	} finally {
		left = await workspace.remove();
	}
	const text = [
		formatReport(plan, workspace, result),
		...left.map(folder => `Could not remove a copy. Delete it yourself: ${folder}`),
	].join("\n");
	return { text, branch: workspace.branch?.name };
}
