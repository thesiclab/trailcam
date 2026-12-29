/** @jsxImportSource @thesiclab/trailcam-tui */
import type { JSXNode } from "@thesiclab/trailcam-tui";
import { defineRolePainter, EMPTY_BLOCK } from "@thesiclab/trailcam-tui/term/paint";
import { offsetBlock } from "@thesiclab/trailcam-tui/term/painters/layout";
import { type CopyRow, placeCopyRows } from "@thesiclab/trailcam-tui/text/copy-rows";
import { padTo, truncate, visibleWidth } from "@thesiclab/trailcam-tui/text/width";
import { isLabTheme } from "../../scene/lab";

/** A decoration around the existing rendered message, never around its source or clipboard text. */
export function SpeakerFrame(props: { speaker: "user" | "assistant"; children: JSXNode }): JSXNode {
	return (
		<card role={`trailcam.speaker.${props.speaker}`} head={props.speaker === "user" ? "→ User" : "← Assistant"}>
			{props.children}
		</card>
	);
}

for (const [speaker, label] of [
	["user", "→ User"],
	["assistant", "← Assistant"],
] as const) {
	defineRolePainter("card", `trailcam.speaker.${speaker}`, (node, cx) => {
		const child = node.children()[0];
		if (!child) return EMPTY_BLOCK;
		if (cx.width < 4) return cx.paint(child, cx.width);
		const inner = cx.width - 2;
		const block = cx.paint(child, inner);
		if (!block.rows.length) return block; // A tool-only or hidden reply leaves no empty frame.
		const title = truncate(` ${label} `, inner, "");
		// On the lab's page the frame steps back behind the words; elsewhere it keeps the terminal's ink.
		const line = (text: string): string => (isLabTheme(cx.theme) ? cx.theme.fg("border", text) : text);
		const rows = [
			`${line("╭")}${title}${line(`${"─".repeat(inner - visibleWidth(title))}╮`)}`,
			...block.rows.map(row => `${line("│")}${padTo(row, inner)}${line("│")}`),
			line(`╰${"─".repeat(inner)}╯`),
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
