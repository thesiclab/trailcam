/** Extension cards (`setCornerCards`) over the input of the split screen, whose top right holds the tabs and the photo. */
import { type Block, defineRolePainter } from "@thesiclab/trailcam-tui/term/paint";
import { wrap } from "@thesiclab/trailcam-tui/text/width";
import type { ExtensionCornerCard } from "../../../extensibility/extensions/types";
import { askRule, needsYou, termOf } from "./common";

export interface CornerCardsTerm {
	readonly cards: readonly ExtensionCornerCard[];
	readonly screenRows: number;
}

const MARKS = { info: ["muted", "○"], success: ["success", "✓"], error: ["error", "✗"] } as const;

defineRolePainter("col", "omp.dock.corner-cards", (node, cx): Block => {
	const { theme, width } = cx;
	const { cards = [], screenRows = 40 } = termOf<CornerCardsTerm>(node);
	const inner = Math.max(1, width - 4);
	const rows = cards.flatMap(({ text, tone = "info" }) => {
		const mark = tone === "warning" ? needsYou(theme, "!") : theme.fg(MARKS[tone][0], MARKS[tone][1]);
		return wrap(text, inner).map((row, i) => `${i === 0 ? mark : " "} ${row}`);
	});
	const limit = Math.max(3, Math.floor(screenRows / 6));
	if (rows.length > limit) {
		const hidden = rows.length - limit + 1;
		rows.splice(limit - 1, hidden, theme.fg("warning", `  ↓ ${hidden} more rows`));
	}
	const color = cards.some(card => card.tone === "warning") ? "warning" : "border";
	return { rows: [askRule(theme, "", width, color), ...rows] };
});
