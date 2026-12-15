/** @jsxImportSource @oh-my-pi/pi-tui */
import type { Accessor, JSXNode } from "@oh-my-pi/pi-tui";
import { defineRolePainter, EMPTY_BLOCK } from "@oh-my-pi/pi-tui/term/paint";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { ActionButton } from "../../overlays/panels/common";
import { transcriptJumpMark } from "../../shell/transcript";

const LABEL = "↩ reply";
const ROLE = "trailcam.message.reply";
const WIDTH = visibleWidth(LABEL);

/** A native action and a terminal footer, with a hit only on its label. */
export function ReplyLink(props: {
	readonly children: JSXNode;
	readonly entryId: Accessor<string | undefined>;
	readonly onReply: (id: string) => void;
}): JSXNode {
	const mark = transcriptJumpMark();
	return (
		<col role={ROLE} gap="none" mark={mark}>
			{props.children}
			{() =>
				props.entryId() !== undefined && (
					<row
						key="reply-link"
						justify="end"
						onAction={act => {
							const id = props.entryId();
							if (act === "reply" && id !== undefined) props.onReply(id);
						}}
					>
						<ActionButton id="reply" label={LABEL} title="Reply to this message" tone="muted" />
					</row>
				)
			}
		</col>
	);
}

defineRolePainter("col", ROLE, (node, cx) => {
	const [child, link] = node.children();
	if (!child) return EMPTY_BLOCK;
	const block = cx.paint(child, cx.width, cx.height);
	if (!link || !block.rows.length || cx.width < WIDTH) return block;
	const row = block.rows.length;
	const col = cx.width - WIDTH;
	const copyRows = block.copyRows?.slice() ?? [];
	copyRows[row] = { col, text: "", join: "" };
	return {
		...block,
		rows: [...block.rows, `${" ".repeat(col)}${cx.theme.fg("dim", LABEL)}`],
		copyRows,
		hits: [...(block.hits ?? []), { node: link, row, col, width: WIDTH, height: 1, act: "reply" }],
	};
});
