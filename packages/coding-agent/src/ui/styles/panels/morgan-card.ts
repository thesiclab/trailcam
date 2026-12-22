import type { TspCardProps, TspTone } from "@oh-my-pi/pi-wire";
import { defineRolePainter, EMPTY_BLOCK } from "@oh-my-pi/pi-tui/term/paint";
import { borderOf, boxRows } from "@oh-my-pi/pi-tui/term/painters/card";
import { offsetBlock, styledText } from "@oh-my-pi/pi-tui/term/painters/layout";

// The generic card draws its children's rows but doesn't carry their mouse hits.
// Paint the Morgan card's interactive body as a block and keep its hits inside the frame.
defineRolePainter("card", "trailcam.morgan-card", (node, cx) => {
	const child = node.children()[0];
	if (!child || cx.width < 4) return EMPTY_BLOCK;
	const props = node.props() as TspCardProps & { tone?: TspTone };
	const body = cx.paint(child, cx.width - 4);
	return {
		rows: boxRows(
			cx.theme,
			body.rows,
			cx.width,
			styledText(cx.theme, props.head),
			borderOf(props.tone, props.status),
		),
		...offsetBlock(body, 1, 2),
	};
});
