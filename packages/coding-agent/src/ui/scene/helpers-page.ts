/** Helpers: every agent that works or worked for this chat. */
import { type Accessor, signal } from "@thesiclab/trailcam-tui";
import { truncate, wrap } from "@thesiclab/trailcam-tui/text/width";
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

export class HelpersPage implements ScenePage {
	readonly #pick = signal<string | undefined>(undefined);
	constructor(
		private readonly helpers: Accessor<readonly HelperView[]>,
		private readonly show: (id: string) => void,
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
			const running = status === "running";
			return {
				name: id,
				fact: status,
				status: STATUS[status],
				size: 0.6,
				grown: 1,
				lit: running,
				shape: "tent" as const,
			};
		},
		pick: (index: number) => this.#pick.set(this.helpers()[index]?.id),
	};

	flag = (): string => String(this.helpers().filter(({ status }) => status === "running").length || "");

	key: ScenePage["key"] = key => {
		if (key.id === "up" || key.id === "down") {
			this.stand.pick(Math.max(0, Math.min(this.helpers().length - 1, this.#at() + (key.id === "up" ? -1 : 1))));
			return true;
		}
		const picked = key.id === "enter" ? this.helpers()[this.#at()] : undefined;
		if (picked) this.show(picked.id);
		return picked !== undefined;
	};

	body: ScenePage["body"] = ({ width, theme }) => {
		const quiet = (text: string): string => theme.fg("muted", text);
		const helpers = this.helpers();
		if (helpers.length === 0) return { rows: [quiet(truncate("No helpers worked for this chat yet.", width))] };
		const rows: string[] = [];
		const actions: NonNullable<PageBody["actions"]>[number][] = [];
		let reveal: readonly [number, number] = [0, 0];
		helpers.forEach(({ id, status, description, doing }, index) => {
			const mine = index === this.#at();
			const from = rows.length;
			const mark = theme.fg(THEME_TONES[STATUS[status]], MARKS[STATUS[status]]);
			const name = theme.style("strong", id);
			rows.push(
				`${mine ? theme.fg("accent", "› ") : "  "}${mark} ${mine ? theme.fg("accent", name) : name}  ${quiet(status)}`,
			);
			// The picked one in full, the others in a line.
			const says = [description, doing].filter(text => text !== undefined);
			for (const text of says)
				rows.push(
					...(mine ? wrap(text, Math.max(1, width - 4)) : [truncate(text, Math.max(1, width - 4))]).map(
						row => `    ${quiet(row)}`,
					),
				);
			for (let row = from; row < rows.length; row++) actions.push({ row, col: 0, width, run: () => this.show(id) });
			if (mine) reveal = [from, rows.length];
		});
		rows.push("", quiet("↑↓ choose · Enter or a click shows its chat"));
		return { rows, actions, reveal };
	};
}
