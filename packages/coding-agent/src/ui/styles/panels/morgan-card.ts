import type { TspCardProps, TspCommonProps } from "@thesiclab/trailcam-wire";
import { defineRolePainter, EMPTY_BLOCK } from "@thesiclab/trailcam-tui/term/paint";
import { borderOf, boxRows } from "@thesiclab/trailcam-tui/term/painters/card";
import { offsetBlock, styledText } from "@thesiclab/trailcam-tui/term/painters/layout";

// The generic card draws its children's rows but doesn't carry their mouse hits.
// Paint the Morgan card's interactive body as a block and keep its hits inside the frame.
defineRolePainter("card", "trailcam.morgan-card", (node, cx) => {
	const child = node.children()[0];
	if (!child || cx.width < 4) return EMPTY_BLOCK;
	const props = node.props() as TspCardProps & TspCommonProps;
	const body = cx.paint(child, cx.width - 4);
	const rows = boxRows(
		cx.theme,
		body.rows,
		cx.width,
		styledText(cx.theme, props.head),
		borderOf(props.tone, props.status),
	);
	const inner = offsetBlock(body, 1, 2);
	const act = props.actions?.click;
	// The whole card is the click target; the body's own hits (the dismiss button) come later and win.
	const hits = act
		? [{ row: 0, col: 0, width: cx.width, height: rows.length, node, act }, ...(inner.hits ?? [])]
		: inner.hits;
	return { rows, ...inner, hits };
});
