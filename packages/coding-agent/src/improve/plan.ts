import { type } from "@thesiclab/trailcam-omptype";
import { isRecord } from "@thesiclab/trailcam-utils";

/** One line with no control characters, so the plan the user approves shows all of it. */
const Line = type("string").narrow(value => value.trim().length > 0 && !/[\p{Cc}\p{Cf}]/u.test(value));
const Paths = Line.array();

const PlanSchema = {
	measure: "string",
	score: "'seconds' | 'output'",
	better: "'lower' | 'higher'",
	"unit?": "string",
	"setup?": "string",
	check: "string",
	files: "string[]",
	frozen: "string[]",
	minGainPercent: "1 <= number <= 1000",
	tries: "1 <= number.integer <= 50",
	minutes: "1 <= number <= 480",
} as const;

/** What the planning agent must return. */
export const PLAN_JSON_SCHEMA = type(PlanSchema).toJsonSchema();

const Plan = type({
	...PlanSchema,
	measure: Line,
	"unit?": Line,
	"setup?": Line,
	check: Line,
	files: Paths.atLeastLength(1),
	frozen: Paths,
});

/** How one `/improve` run measures, what it may change and when it stops. */
export interface ImprovePlan {
	goal: string;
	/** Command that is measured. */
	measure: string;
	/** `seconds`: how long `measure` takes. `output`: the number on its last line. */
	score: "seconds" | "output";
	better: "lower" | "higher";
	/** What an `output` score counts, such as `KB`. */
	unit?: string;
	/** Command that prepares a fresh copy of the project, such as an install. */
	setup?: string;
	/** Command that must succeed before a change can count. */
	check: string;
	/** Globs, from the repository root, of the files a try may change. */
	files: string[];
	/** Globs that stay as they are even when `files` matches: benchmark, fixtures and checks. */
	frozen: string[];
	minGainPercent: number;
	tries: number;
	minutes: number;
}

/** `./bench/` and `bench` mean the same folder. */
function cleanPattern(pattern: string): string {
	return pattern
		.trim()
		.replace(/^(?:\.\/)+/, "")
		.replace(/\/+$/, "");
}

/** Validates the planning agent's answer. */
export function parsePlan(goal: string, data: unknown): ImprovePlan {
	// Models fill optional fields they don't need with empty text.
	const given = isRecord(data) ? Object.fromEntries(Object.entries(data).filter(([, value]) => value !== "")) : data;
	const plan = Plan(given);
	if (plan instanceof type.errors) throw new Error(`The plan was not usable: ${plan.summary}`);
	const files = plan.files.map(cleanPattern);
	const frozen = plan.frozen.map(cleanPattern);
	if (files.every(pattern => frozen.includes(pattern))) {
		throw new Error("The plan was not usable: it freezes every file it may change.");
	}
	// The time a command takes only gets better by going down.
	return { ...plan, files, frozen, goal, better: plan.score === "seconds" ? "lower" : plan.better };
}

/** The plan as the user reads it before the one yes. */
export function formatPlan(plan: ImprovePlan, uncommitted: boolean): string {
	const what =
		plan.score === "seconds"
			? "how long it takes"
			: `the number it prints${plan.unit ? ` (${plan.unit})` : ""}, ${plan.better} is better`;
	return [
		`Goal: ${plan.goal}`,
		`Measure: ${plan.measure}`,
		`Score: ${what}`,
		`Must pass: ${plan.check}`,
		...(plan.setup ? [`Setup: ${plan.setup}`] : []),
		`May change: ${plan.files.join(", ")}`,
		...(plan.frozen.length > 0 ? [`Stays as it is: ${plan.frozen.join(", ")}`] : []),
		`Counts as a win: at least ${plan.minGainPercent}% better`,
		`Stops after: ${plan.tries} ${plan.tries === 1 ? "try" : "tries"} or ${plan.minutes} ${plan.minutes === 1 ? "minute" : "minutes"}`,
		`First it runs ${plan.setup ? "the setup, " : ""}the check once and the measurement 4 times. That counts toward the time.`,
		"It works in separate copies and puts wins on a new branch. It never merges or pushes.",
		...(uncommitted ? ["Your uncommitted changes are not included: it starts from your last commit."] : []),
	].join("\n");
}

function matches(patterns: readonly string[], file: string): boolean {
	return patterns.some(
		pattern => pattern === file || new Bun.Glob(pattern).match(file) || new Bun.Glob(`${pattern}/**`).match(file),
	);
}

/** Frozen patterns that match none of `files`: they look like protection and give none. */
export function emptyFrozen(plan: Pick<ImprovePlan, "frozen">, files: readonly string[]): string[] {
	return plan.frozen.filter(pattern => !files.some(file => matches([pattern], file)));
}

/** Changed files the plan does not allow. */
export function outsidePlan(plan: Pick<ImprovePlan, "files" | "frozen">, changed: readonly string[]): string[] {
	return changed.filter(file => !matches(plan.files, file) || matches(plan.frozen, file));
}
