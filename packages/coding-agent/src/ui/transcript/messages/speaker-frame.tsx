/** @jsxImportSource @thesiclab/trailcam-tui */
import type { JSXNode, UiNode } from "@thesiclab/trailcam-tui";
import { holdsImage } from "@thesiclab/trailcam-tui/driver/images/anchor";
import { coveredCells } from "@thesiclab/trailcam-tui/driver/output/ansi";
import { type Block, defineRolePainter, EMPTY_BLOCK, type PaintContext } from "@thesiclab/trailcam-tui/term/paint";
import { offsetBlock } from "@thesiclab/trailcam-tui/term/painters/layout";
import { plainTranscriptText } from "@thesiclab/trailcam-tui/term/transcript-cells";
import { type CopyRow, placeCopyRows } from "@thesiclab/trailcam-tui/text/copy-rows";
import { padTo, truncate, visibleWidth } from "@thesiclab/trailcam-tui/text/width";
import { isLabTheme } from "../../scene/lab";
import { fillRow, termOf } from "../../styles/messages/fill";
import { terminalPaddingX } from "../../styles/terminal-padding";
import { stampTime } from "../../welcome/stamp";

/** Chat columns from which a message's time and name stand left of its text instead of above it. */
const GUTTER_MIN = 84;
const GUTTER = 17;

/** Columns left of the chat's text on the lab's page. */
export const chatGutter = (width: number): number => (width >= GUTTER_MIN ? GUTTER : 0);

interface SpeakerTerm {
	readonly at?: number;
	readonly unnamed?: boolean;
}

/** A decoration around the existing rendered message, never around its source or clipboard text. */
export function SpeakerFrame(props: {
	speaker: "user" | "assistant";
	/** When the message was sent (ms). */
	at: () => number | undefined;
	/** A user-role message the user did not write: the lab's page shows its time without a name. */
	unnamed?: boolean;
	children: JSXNode;
}): JSXNode {
	return (
		<card
			role={`trailcam.speaker.${props.speaker}`}
			head={props.speaker === "user" ? "→ User" : "← Assistant"}
			term={() => ({ at: props.at(), unnamed: props.unnamed })}
		>
			{props.children}
		</card>
	);
}

/** The lab's page: time and name in a left gutter, or on a row of their own above the text. */
function paintOnPage(node: UiNode, child: UiNode, user: boolean, cx: PaintContext): Block {
	const left = chatGutter(cx.width);
	const inner = cx.width - left - 2;
	const block = cx.paint(child, inner);
	// An error or image opens with a blank row that would part the name from it.
	const skip = block.rows.findIndex(row => row !== "");
	if (skip < 0) return EMPTY_BLOCK; // A tool-only or hidden reply leaves no name behind.
	const { at, unnamed } = termOf<SpeakerTerm>(node);
	const time = at === undefined ? "" : cx.theme.fg("muted", stampTime(new Date(at), "clock"));
	const name = user ? cx.theme.style("strong", "You") : cx.theme.style("accent strong", "Trailcam");
	const head = `${" ".repeat(terminalPaddingX())}${[time, unnamed ? "" : name].filter(Boolean).join("  ")}`;
	const shift = 1 - skip;
	const body = block.rows.slice(skip);
	const margin = " ".repeat(left);
	const edge = (text: string) => cx.theme.fg("border", text);
	const title = left ? "" : truncate(`${head} `, inner, "");
	const rows = [margin + edge("╭") + title + edge("─".repeat(inner - visibleWidth(title)) + "╮")];
	for (const [i, row] of body.entries()) {
		const prefix = left && i === 0 ? padTo(head, left) : margin;
		// Padding over a scaled heading's continuation would erase it.
		if (coveredCells(body, i)) {
			rows.push(row);
			continue;
		}
		// Keep graphics in their natural column. Never pad over an image after drawing it.
		const line = holdsImage(row)
			? row
			: (user ? fillRow(cx.theme, "userMessageBg", row, inner) : padTo(row, inner)) + edge("│");
		rows.push(prefix + edge("│") + line);
	}
	rows.push(margin + edge(`╰${"─".repeat(inner)}╯`));
	// Every row says what it copies, so a selection never takes the gutter.
	const copyRows: (CopyRow | undefined)[] = [];
	const texts = body.map(
		(row, i): CopyRow => block.copyRows?.[skip + i] ?? { col: 0, text: plainTranscriptText(row).trimEnd() },
	);
	placeCopyRows(copyRows, texts, 1, left + 1);
	return {
		...block,
		rows,
		copyRows,
		copyFrames: [{ top: 0, height: rows.length, inset: 1 }],
		...offsetBlock(block, shift, left + 1),
		...(block.historyMark ? { historyMark: { ...block.historyMark, row: block.historyMark.row + shift } } : {}),
		...(block.stable ? { stable: Math.max(0, block.stable + shift) } : {}),
	};
}

for (const [speaker, label] of [
	["user", "→ User"],
	["assistant", "← Assistant"],
] as const) {
	defineRolePainter("card", `trailcam.speaker.${speaker}`, (node, cx) => {
		const child = node.children()[0];
		if (!child) return EMPTY_BLOCK;
		if (cx.width < 4) return cx.paint(child, cx.width);
		if (isLabTheme(cx.theme)) return paintOnPage(node, child, speaker === "user", cx);
		const inner = cx.width - 2;
		const block = cx.paint(child, inner);
		if (!block.rows.length) return block; // A tool-only or hidden reply leaves no empty frame.
		const title = truncate(` ${label} `, inner, "");
		const rows = [
			`╭${title}${"─".repeat(inner - visibleWidth(title))}╮`,
			...block.rows.map(row => `│${padTo(row, inner)}│`),
			`╰${"─".repeat(inner)}╯`,
		];
		const copyRows: (CopyRow | undefined)[] | undefined = block.copyRows && [];
		if (block.copyRows && copyRows) placeCopyRows(copyRows, block.copyRows, 1, 1);
		return {
			...block,
			rows,
			copyRows,
			copyFrames: [{ top: 0, height: rows.length, inset: 1 }],
			...offsetBlock(block, 1, 1),
			...(block.historyMark ? { historyMark: { ...block.historyMark, row: block.historyMark.row + 1 } } : {}),
			...(block.stable ? { stable: block.stable + 1 } : {}),
		};
	});
}
