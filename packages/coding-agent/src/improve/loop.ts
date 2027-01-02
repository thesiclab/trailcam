import type { ImprovePlan } from "./plan";

const MEASURED_RUNS = 3;
/** A try may take this many times the baseline's longest run before its command is stopped. */
const TIMEOUT_FACTOR = 5;
const MIN_TIMEOUT_MS = 30_000;

/** What a command did in the measuring copy. */
export interface CommandRun {
	ok: boolean;
	timedOut: boolean;
	seconds: number;
	stdout: string;
}

/** One agent's change: committed, or the reason there is nothing to measure. */
export type Candidate = { summary: string } & ({ commit: string } | { problem: string });

/** A finished try, as the report and the next agent see it. */
export interface ImproveTry {
	line: string;
	kept: boolean;
}

export interface ImproveDeps {
	/** Puts the measuring copy on `commit`, without leftovers of an earlier run. */
	checkout(commit: string): Promise<void>;
	/** Runs `command` in the measuring copy. */
	run(command: string, signal: AbortSignal, timeoutMs?: number): Promise<CommandRun>;
	/** Lets one agent make one change on top of `base`. */
	attempt(base: string, tries: readonly ImproveTry[], signal: AbortSignal): Promise<Candidate>;
	/** Puts a verified win on the branch. */
	keep(commit: string): Promise<void>;
	onTry(line: string): void;
}

export interface ImproveResult {
	/** `tries` and `time` are the plan's limits; `blocked` ended the run early for `reason`. */
	ended: "tries" | "time" | "stopped" | "blocked";
	reason?: string;
	/** Baseline score, once measured. */
	before?: number;
	/** Score of the last kept commit. */
	after?: number;
	commit: string;
	tries: ImproveTry[];
}

/** Ends the run with a reason for the user. */
class Blocked extends Error {}

/** How much better `score` is than `best`, in percent; negative when it is worse. */
export function gainPercent(plan: Pick<ImprovePlan, "better">, best: number, score: number): number {
	return ((plan.better === "lower" ? best - score : score - best) / Math.abs(best)) * 100;
}

/** `14% faster`, `3% worse`. */
export function describeGain(plan: Pick<ImprovePlan, "score">, gain: number): string {
	const [good, bad] = plan.score === "seconds" ? ["faster", "slower"] : ["better", "worse"];
	const size = Math.abs(gain);
	const digits = size < 10 ? 1 : 0;
	const shown = Number(size.toFixed(digits));
	return shown === 0 ? "no difference" : `${shown}% ${gain > 0 ? good : bad}`;
}

function readScore(plan: ImprovePlan, run: CommandRun): number | undefined {
	if (!run.ok) return undefined;
	if (plan.score === "seconds") return run.seconds;
	const last = run.stdout.trim().split("\n").at(-1)?.trim();
	const score = last ? Number(last) : Number.NaN;
	return Number.isFinite(score) ? score : undefined;
}

/**
 * Tries one change at a time from the last kept commit and keeps only what passes the check and
 * beats that commit's score by the agreed amount. The agent proposes; this decides.
 */
export async function runImproveLoop(
	plan: ImprovePlan,
	base: string,
	deps: ImproveDeps,
	stop: AbortSignal,
): Promise<ImproveResult> {
	const deadline = AbortSignal.timeout(plan.minutes * 60_000);
	const signal = AbortSignal.any([stop, deadline]);
	const result: ImproveResult = { ended: "tries", commit: base, tries: [] };

	const run = async (command: string, timeoutMs?: number): Promise<CommandRun> => {
		const done = await deps.run(command, signal, timeoutMs);
		signal.throwIfAborted();
		return done;
	};
	const measure = async (timeoutMs?: number): Promise<number[] | undefined> => {
		const scores: number[] = [];
		while (scores.length < MEASURED_RUNS) {
			const score = readScore(plan, await run(plan.measure, timeoutMs));
			if (score === undefined) return undefined;
			scores.push(score);
		}
		return scores.sort((a, b) => a - b);
	};

	try {
		signal.throwIfAborted();
		await deps.checkout(base);
		if (plan.setup && !(await run(plan.setup)).ok) throw new Blocked("the setup command failed");
		const check = await run(plan.check);
		if (!check.ok) throw new Blocked("the check already fails before any change");
		// The first run fills caches, so it is not counted.
		const warmUp = await run(plan.measure);
		const scores = await measure();
		if (!scores) throw new Blocked("the measuring command failed or gave no number");
		let best = scores[1]!;
		if (best === 0) throw new Blocked("the score is 0, so a gain in percent cannot be measured");
		result.before = best;
		const spread = ((scores.at(-1)! - scores[0]!) / Math.abs(best)) * 100;
		if (spread >= plan.minGainPercent) {
			throw new Blocked(
				`the same code already varies by ${spread.toFixed(0)}% between runs, so a ${plan.minGainPercent}% gain would prove nothing`,
			);
		}
		const timeoutMs = Math.max(MIN_TIMEOUT_MS, Math.max(check.seconds, warmUp.seconds) * 1000 * TIMEOUT_FACTOR);

		/** Why the change is discarded, or the score that keeps it. */
		const judge = async (candidate: Candidate): Promise<{ outcome: string; score?: number }> => {
			if ("problem" in candidate) return { outcome: candidate.problem };
			await deps.checkout(candidate.commit);
			const checked = await run(plan.check, timeoutMs);
			if (!checked.ok) return { outcome: checked.timedOut ? "the check took too long" : "the check failed" };
			const median = (await measure(timeoutMs))?.[1];
			if (median === undefined) return { outcome: "it could not be measured" };
			const gain = gainPercent(plan, best, median);
			if (gain >= plan.minGainPercent) return { outcome: describeGain(plan, gain), score: median };
			return { outcome: gain > 0 ? `${describeGain(plan, gain)}, not enough` : describeGain(plan, gain) };
		};

		while (result.tries.length < plan.tries) {
			const candidate = await deps.attempt(result.commit, result.tries, signal);
			signal.throwIfAborted();
			const { outcome, score } = await judge(candidate);
			if (score !== undefined && "commit" in candidate) {
				await deps.keep(candidate.commit);
				result.commit = candidate.commit;
				result.after = best = score;
			}
			const kept = score !== undefined;
			const line = `Try ${result.tries.length + 1}: ${candidate.summary}, ${outcome}, ${kept ? "kept" : "discarded"}`;
			result.tries.push({ line, kept });
			deps.onTry(line);
		}
	} catch (error) {
		if (stop.aborted) result.ended = "stopped";
		else if (deadline.aborted) result.ended = "time";
		else {
			result.ended = "blocked";
			result.reason = error instanceof Error ? error.message : String(error);
		}
	}
	return result;
}
