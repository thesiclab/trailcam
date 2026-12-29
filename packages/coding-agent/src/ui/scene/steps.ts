/**
 * The trail's steps: one for each reply that called tools, as the step summaries count them. A step
 * says only what its calls report; how many steps are still to come is not known, so none are drawn.
 */
import { formatDuration } from "@thesiclab/trailcam-utils";
import type { BlockedStatus } from "../../utils/run-status";
import { conciseLine, type ToolCall } from "../transcript/tool-block";
import type { Shape, StepStatus, Thing } from "./horizon";

/** The calls of one reply, in order; never empty. */
export interface Step {
	/** When the reply was made, which is also what its saved summary goes by. */
	readonly at: number;
	readonly calls: readonly ToolCall[];
}

/** What a tool puts on the trail. A step with several kinds shows the one that comes first here. */
const KINDS: readonly (readonly [Shape, string, readonly string[]])[] = [
	["sign", "Ask", ["ask"]],
	["pines", "Edit", ["edit", "write", "ast_edit", "changes"]],
	["tent", "Helpers", ["task"]],
	["cabin", "Memory", ["essence_save"]],
	["pine", "Run", ["bash", "eval", "debug"]],
	["birch", "Search", ["grep", "glob", "find", "ast_grep", "lsp", "web_search"]],
	["birch", "Read", ["read"]],
	["stump", "Wait", ["wait"]],
	["stump", "Plan", ["todo"]],
];

export interface StepView extends Thing {
	/** The word under it. */
	readonly name: string;
	/** Under the word: how long it took, or how it stands. */
	readonly fact: string;
	readonly startedAt: number;
	/** Undefined while a call of it still runs. */
	readonly ms: number | undefined;
}

/**
 * Whether `waiting` holds up the open `call`. An approval names its call; one that names none (a check
 * that runs before a call) holds up whatever is open. A question comes from the `ask` tool.
 */
function heldUp(call: ToolCall, waiting: BlockedStatus): boolean {
	if (waiting.callIds) return waiting.callIds.includes(call.id);
	return waiting.kind === "permission" || call.name === "ask";
}

/** How `step` stands. `waiting`: what on screen waits for the user. */
export function viewStep(step: Step, waiting: BlockedStatus | undefined, now: () => number): StepView {
	const { calls } = step;
	let open = 0;
	let failed = 0;
	let cancelled = 0;
	let startedAt = Number.POSITIVE_INFINITY;
	let settledAt = 0;
	let waits = false;
	for (const call of calls) {
		const status = call.status();
		if (status === "pending" || status === "running") {
			open++;
			waits ||= waiting !== undefined && heldUp(call, waiting);
		} else if (status === "error") failed++;
		else if (status === "cancelled") cancelled++;
		startedAt = Math.min(startedAt, call.facts.startedAt() ?? call.calledAt);
		settledAt = Math.max(settledAt, call.facts.settledAt() ?? 0);
	}
	const status: StepStatus = waits
		? "waiting"
		: open > 0
			? "running"
			: failed > 0
				? "failed"
				: cancelled === calls.length
					? "cancelled"
					: "done";
	const ms = open > 0 || settledAt === 0 ? undefined : Math.max(0, settledAt - startedAt);
	const kind = KINDS.find(([, , tools]) => calls.some(call => tools.includes(call.name)));
	return {
		shape: kind?.[0] ?? "stump",
		name: kind?.[1] ?? calls[0]!.label,
		status,
		size: Math.min(1, calls.length / 5),
		grown: (calls.length - open / 2) / calls.length,
		lit: open > 0,
		startedAt,
		ms,
		fact:
			status === "waiting"
				? "needs you"
				: status === "running"
					? formatDuration(Math.max(1000, Math.floor((now() - startedAt) / 1000) * 1000))
					: status === "failed"
						? calls.length === 1
							? "failed"
							: `${failed} of ${calls.length} failed`
						: status === "cancelled"
							? "cancelled"
							: ms === undefined
								? "done"
								: formatDuration(ms),
	};
}

/** What `step` does in words: its saved summary, else what its first call says it is for. */
export const stepTitle = (step: Step, summary: string | undefined): string =>
	summary ?? conciseLine(step.calls[0]!).summary;
