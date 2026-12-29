/** Covering dock slot (`col` `omp.dock.covering`): children drawn over the live transcript instead of taking room from it. */
import { defineRolePainter } from "@thesiclab/trailcam-tui/term/paint";
import { stack } from "@thesiclab/trailcam-tui/term/painters/layout";

defineRolePainter("col", "omp.dock.covering", (node, cx) => {
	const block = stack(
		node.children().map(child => cx.paint(child, cx.width, cx.height)),
		0,
	);
	return block.rows.length > 0 ? { ...block, covering: block.rows.length } : block;
});
