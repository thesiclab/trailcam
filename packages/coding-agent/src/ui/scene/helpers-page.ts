/** Helpers: a tent for every agent that works or worked for this chat, with its task, its log and its result. */
import { type Accessor, signal } from "@thesiclab/trailcam-tui";
import { renderMarkdownFrame } from "@thesiclab/trailcam-tui/text/markdown/index";
import { truncate, wrap } from "@thesiclab/trailcam-tui/text/width";
import { formatDuration, sanitizeText } from "@thesiclab/trailcam-utils";
import type { AgentRecordLike } from "../../registry/agent-hub-types";
import type { ObservableSession } from "../../task/session-observer-registry";
import type { HelperView } from "../dock/work-shelf";
import { MARKS, type StepStatus, THEME_TONES } from "./horizon";
import type { PageBody, ScenePage } from "./page";

const STATUS: Readonly<Record<HelperView["status"], StepStatus>> = {
	running: "running",
	completed: "done",
	failed: "failed",
	cancelled: "cancelled",
	settled: "done",
};

/** What is known of one helper's run beside its place in the list. */
export interface HelperFacts {
	readonly task?: string;
	/** Its own guess of how far it is, 0 to 100. */
	readonly percent?: number;
	readonly ms?: number;
	/** Its last finished calls, oldest first. */
	readonly log: readonly { readonly text: string; readonly failed: boolean }[];
	/** Calls before the ones in `log`. */
	readonly earlier: number;
	readonly result?: string;
}

/** The facts in a helper's progress and, for what it answered, its own chat. */
export function helperFacts({ progress, description }: ObservableSession, ref?: AgentRecordLike): HelperFacts {
	const said = ref?.session?.agent?.state.messages.findLast(message => message.role === "assistant");
	const reply = said?.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n\n");
	// Without its chat, the end of what it wrote is still known; it is kept newest line first.
	const result = reply?.trim() || progress?.recentOutput.toReversed().join("\n");
	const log = (progress?.recentTools ?? [])
		.map(({ tool, intent, args, isError }) => ({ text: `${tool}  ${intent || args}`, failed: isError === true }))
		.reverse();
	return {
		task: description || progress?.assignment || progress?.task || undefined,
		percent: progress?.completionPercent,
		ms: progress?.durationMs || undefined,
		log,
		earlier: Math.max(0, (progress?.toolCount ?? 0) - log.length - (progress?.currentTool ? 1 : 0)),
		result: result || undefined,
	};
}

export class HelpersPage implements ScenePage {
	readonly #pick = signal<string | undefined>(undefined);
	constructor(
		private readonly helpers: Accessor<readonly HelperView[]>,
		private readonly show: (id: string) => void,
		private readonly facts: (id: string) => HelperFacts | undefined = () => undefined,
	) {}

	readonly #at = (): number =>
		Math.min(
			this.helpers().length - 1,
			Math.max(
				0,
				this.helpers().findIndex(({ id }) => id === this.#pick()),
			),
		);

	readonly stand = {
		count: () => this.helpers().length,
		picked: this.#at,
		view: (index: number) => {
			const { id, status } = this.helpers()[index]!;
			const lit = status === "running";
			const percent = lit ? this.facts(id)?.percent : undefined;
			return {
				name: id,
				fact: percent !== undefined ? `${Math.round(percent)}%` : status === "completed" ? "done" : status,
				status: STATUS[status],
				size: 0.6,
				grown: 1,
				lit,
				shape: "tent" as const,
			};
		},
		pick: (index: number) => this.#pick.set(this.helpers()[index]?.id),
	};

	flag = (): string => String(this.helpers().filter(({ status }) => status === "running").length || "");

	key: ScenePage["key"] = key => {
		const picked = key.id === "enter" ? this.helpers()[this.#at()] : undefined;
		if (picked) this.show(picked.id);
		return picked !== undefined;
	};

	body: ScenePage["body"] = ({ width, theme }) => {
		const picked = this.helpers()[this.#at()];
		if (!picked)
			return {
				rows: wrap("No helpers yet. Each one will pitch a tent here, with a fire while it works.", width),
			};
		const quiet = (text: string): string => theme.fg("muted", text);
		const { id, status, description, doing } = picked;
		const running = status === "running";
		const facts = this.facts(id);
		const task = sanitizeText(facts?.task ?? description ?? "").trim();
		const rows = wrap(theme.style("strong", task ? `${id}: ${task}` : id), width);
		const actions: NonNullable<PageBody["actions"]>[number][] = rows.map((_, row) => ({
			row,
			col: 0,
			width,
			run: () => this.show(id),
		}));
		const ended = { completed: "Done", failed: "Failed", cancelled: "Cancelled", settled: "Ended" };
		const after = facts?.ms === undefined ? "" : ` after ${formatDuration(facts.ms)}`;
		rows.push(quiet(running ? "Running in the background" : `${ended[status]}${after}`), "");
		const log = (as: StepStatus, text: string): void => {
			const line = sanitizeText(text).replace(/\s+/g, " ");
			rows.push(`  ${theme.fg(THEME_TONES[as], MARKS[as])} ${truncate(line, Math.max(1, width - 4))}`);
		};
		if (facts?.earlier) rows.push(quiet(`  ${facts.earlier} earlier call${facts.earlier === 1 ? "" : "s"}`));
		for (const { text, failed } of facts?.log ?? []) log(failed ? "failed" : "done", text);
		if (running && doing) log("running", doing);
		if (rows.at(-1) !== "") rows.push("");
		// What went wrong stands in the description of a failed one.
		const why = status === "failed" && description && description !== task ? description : undefined;
		if (running) rows.push(...wrap("The result goes to me first. I tell you what matters.", width));
		else if (why) rows.push(...wrap(theme.fg("error", sanitizeText(why)), width));
		else if (facts?.result)
			rows.push(
				...renderMarkdownFrame(`**Result:** ${sanitizeText(facts.result)}`, width, {
					theme,
					paddingX: 0,
					colorful: false,
				}).rows,
			);
		return { rows, actions };
	};
}
