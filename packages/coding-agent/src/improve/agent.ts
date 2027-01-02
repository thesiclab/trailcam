import { type } from "@thesiclab/trailcam-omptype";
import { prompt } from "@thesiclab/trailcam-utils";
import { runStructuredSubagent } from "../task/structured-subagent";
import type { ToolSession } from "../tools";
import { type ImprovePlan, parsePlan, PLAN_JSON_SCHEMA } from "./plan";
import planPrompt from "./prompts/plan.md" with { type: "text" };
import tryPrompt from "./prompts/try.md" with { type: "text" };

const Change = type({ summary: "string" });
const CHANGE_JSON_SCHEMA = Change.toJsonSchema();
const PLANNING_MINUTES = 10;

async function runAgent(
	session: ToolSession,
	folder: string,
	label: string,
	assignment: string,
	outputSchema: unknown,
	signal: AbortSignal,
): Promise<unknown> {
	const { result } = await runStructuredSubagent({
		// Defined over the session's getters: the agent works in the copy and finds its files there, not in
		// the user's checkout, and plan mode switched on later does not take its edit tools.
		session: Object.create(session, {
			cwd: { value: folder, enumerable: true },
			additionalDirectories: { value: undefined },
			contextFiles: { value: undefined },
			workspaceTree: { value: undefined },
			getPlanModeState: { value: undefined },
		}) as ToolSession,
		invocationKind: "task",
		agent: "task",
		assignment,
		outputSchema,
		inheritPlan: false,
		identity: { label },
		detached: true,
		// Its folder is reset after it ends, so it must not be woken again.
		keepAlive: false,
		signal,
	});
	signal.throwIfAborted();
	if (result.exitCode !== 0 || result.error) throw new Error(result.error || result.stderr || "the agent failed");
	return result.structuredOutput?.data;
}

/** Asks one agent how to measure `goal`; it tries the commands in the separate copy. */
export async function planImprovement(
	session: ToolSession,
	folder: string,
	goal: string,
	signal: AbortSignal,
): Promise<ImprovePlan> {
	const assignment = prompt.render(planPrompt, { goal });
	const limit = AbortSignal.timeout(PLANNING_MINUTES * 60_000);
	const either = AbortSignal.any([signal, limit]);
	try {
		return parsePlan(goal, await runAgent(session, folder, "ImprovePlan", assignment, PLAN_JSON_SCHEMA, either));
	} catch (error) {
		if (limit.aborted && !signal.aborted) {
			throw new Error(`no plan after ${PLANNING_MINUTES} minutes. Name the measuring command in the goal`);
		}
		throw error;
	}
}

/** Lets one agent make one change in the separate copy; returns what it says it changed. */
export async function tryImprovement(
	session: ToolSession,
	folder: string,
	plan: ImprovePlan,
	tries: readonly string[],
	signal: AbortSignal,
): Promise<string> {
	const assignment = prompt.render(tryPrompt, {
		goal: plan.goal,
		measure: plan.measure,
		setup: plan.setup,
		better: plan.better,
		check: plan.check,
		files: plan.files.join(", "),
		frozen: plan.frozen.join(", "),
		tries: tries.map(line => `- ${line}`).join("\n"),
	});
	const label = `ImproveTry${tries.length + 1}`;
	const change = Change(await runAgent(session, folder, label, assignment, CHANGE_JSON_SCHEMA, signal));
	return change instanceof type.errors ? "" : change.summary;
}
