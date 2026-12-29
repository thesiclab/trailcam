/**
 * The composer's column in the terminal: what asks in it (an approval over the composer, a selector in its place)
 * gives up rows when the screen is short, never the composer.
 */
import { type Block, defineRolePainter } from "@thesiclab/trailcam-tui/term/paint";
import { stack } from "@thesiclab/trailcam-tui/term/painters/layout";
import { isLabTheme } from "../../scene/lab";

/** What is asked, the sign for hidden rows and an answer always show. */
const MIN_ROWS = 4;

defineRolePainter("col", "omp.dock.ask-column", (node, cx): Block => {
	const children = node.children();
	const blocks = children.map(child => cx.paint(child, cx.width));
	const at = isLabTheme(cx.theme) ? blocks.findIndex(block => block.fittable) : -1;
	if (at < 0) return stack(blocks, 0);
	const over = cx.height === undefined ? 0 : blocks.reduce((sum, block) => sum + block.rows.length, 0) - cx.height;
	if (over > 0) blocks[at] = cx.paint(children[at]!, cx.width, Math.max(MIN_ROWS, blocks[at]!.rows.length - over));
	return { ...stack(blocks, 0), fittable: true };
});
