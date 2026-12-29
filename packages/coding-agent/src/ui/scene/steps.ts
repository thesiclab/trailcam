/**
 * The trail's steps: one for each reply that called tools, as the step summaries count them. A step
 * says only what its calls report; how many steps are still to come is not known, so none are drawn.
 */
import { formatDuration } from "@thesiclab/trailcam-utils";
import { type SessionEntry, sessionEntryLeafId } from "../../session/session-entries";
import { visitEntriesFromFile } from "../../session/session-loader";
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

/** One step of a job as Home draws it: a tree in the job's grove. */
export interface Tree {
	readonly grown: number;
	readonly size: number;
	readonly failed: boolean;
}

/** The tree of a step in the open chat; one that waits for the user has not grown yet. */
export const treeOf = ({ status, grown, size }: StepView): Tree => ({
	grown: status === "waiting" ? 0 : grown,
	size,
	failed: status === "failed",
});

/** The trees of a saved session: one for each reply on its active branch that called tools. */
export async function savedTrees(file: string): Promise<Tree[]> {
	const parents = new Map<string, string | null>();
	const calls = new Map<string, readonly string[]>();
	const failed = new Set<string>();
	let last: SessionEntry | undefined;
	let own: string | null = null;
	await visitEntriesFromFile(file, entry => {
		if (entry.type === "session") return;
		last = entry;
		parents.set(entry.id, entry.parentId);
		if (sessionEntryLeafId(entry) === entry.id) own = entry.id;
		if (entry.type !== "message") return;
		const { message } = entry;
		if (message.role === "toolResult") {
			if (message.isError) failed.add(message.toolCallId);
		} else if (message.role === "assistant") {
			const ids = message.content.flatMap(part => (part.type === "toolCall" ? [part.id] : []));
			if (ids.length > 0) calls.set(entry.id, ids);
		}
	});
	const leaf = last ? sessionEntryLeafId(last) : null;
	const trees: Tree[] = [];
	// Each entry is taken once, so a damaged file with a loop still ends.
	for (let id = leaf === null || parents.has(leaf) ? leaf : own; id !== null;) {
		const ids = calls.get(id);
		if (ids) trees.push({ grown: 1, size: Math.min(1, ids.length / 5), failed: ids.some(call => failed.has(call)) });
		const parent: string | null = parents.get(id) ?? null;
		parents.delete(id);
		id = parent !== null && parents.has(parent) ? parent : null;
	}
	return trees.reverse();
}
