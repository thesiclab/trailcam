/** Activity line (`row` `omp.hud.activity`): the status rows, the trailer docked right, the todo folded in on short terminals. */
import type { UiNode } from "@thesiclab/trailcam-tui";
import {
	type Block,
	defineRolePainter,
	EMPTY_BLOCK,
	type PaintContext,
	roleOf,
} from "@thesiclab/trailcam-tui/term/paint";
import { truncate, visibleWidth } from "@thesiclab/trailcam-tui/text/width";
import type { StatusHudModel } from "../../dock/status";
import { termOf } from "../messages/fill";
import { todoCompactLine } from "./todo";

/** Cells kept between the status line and the folded todo. */
const MIN_GAP = 2;

/** `left` and `right` on one row of `width`, `right` docked one cell from the edge. */
function dockRight(left: string, right: string, width: number): string {
	const rightWidth = visibleWidth(right) + 1;
	const leftWidth = visibleWidth(left);
	if (leftWidth === 0) {
		const shown = rightWidth <= width ? right : truncate(right, Math.max(4, width - 1));
		return `${" ".repeat(Math.max(0, width - visibleWidth(shown) - 1))}${shown} `;
	}
	if (leftWidth + MIN_GAP + rightWidth <= width)
		return `${left}${" ".repeat(width - leftWidth - rightWidth)}${right} `;
	const shownRight = truncate(right, Math.min(rightWidth, Math.max(10, Math.floor(width * 0.45))));
	const shownRightWidth = visibleWidth(shownRight) + 1;
	const shownLeft = truncate(left, Math.max(4, width - shownRightWidth - MIN_GAP));
	const gap = Math.max(MIN_GAP, width - visibleWidth(shownLeft) - shownRightWidth);
	return `${shownLeft}${" ".repeat(gap)}${shownRight} `;
}

function paintActivity(node: UiNode, cx: PaintContext): Block {
	const model = termOf<{ status: StatusHudModel }>(node).status;
	if (!model) return EMPTY_BLOCK;
	const status = node.children().find(child => roleOf(child) === "omp.hud.status");
	const block = status ? cx.paint(status, cx.width) : EMPTY_BLOCK;
	const todo = model.todo;
	const view = todo?.compact() ? todo.window() : undefined;
	if (view) {
		const lines = block.rows;
		const right = todoCompactLine(cx.theme, view);
		const lead = lines.length > 1 ? lines.slice(0, -1) : [""];
		return { rows: [...lead, dockRight(lines.at(-1) ?? "", right, cx.width)] };
	}
	if (block.rows.length > 0) return block;
	const trailer = model.idleTrailer();
	if (!trailer) return EMPTY_BLOCK;
	return {
		rows: ["", `${" ".repeat(Math.max(0, cx.width - visibleWidth(trailer)))}${truncate(trailer, cx.width)}`],
	};
}

/** Fill exactly one terminal row. Only the bar has pointer targets; move those with its cells. */
export function paintActivityFooter(
	cx: PaintContext,
	status: UiNode,
	trailer: string | undefined,
	tasks: string,
	badge: string,
	bar?: UiNode,
): Block {
	const right = truncate(badge, cx.width, "");
	const badgeWidth = visibleWidth(right);
	let room = Math.max(0, cx.width - badgeWidth - (right ? 1 : 0));
	const working = status.children().length > 0;
	// Keep room for the working label; a narrow terminal may abbreviate the task count.
	const todo = truncate(tasks, Math.max(0, room - (working ? 13 : 0)), "");
	room = Math.max(0, room - visibleWidth(todo) - (todo ? 1 : 0));
	const leftRoom = bar ? Math.min(room, Math.max(13, Math.ceil(room / 2))) : room;
	const left =
		leftRoom === 0
			? ""
			: working
				? (cx.paint(status, leftRoom).rows.at(-1) ?? "")
				: truncate(trailer ?? "", leftRoom, "");
	const prefix = left && todo ? `${left} ${todo}` : left || todo;
	const start = visibleWidth(prefix) + (prefix && bar ? 1 : 0);
	const barRoom = cx.width - start - badgeWidth - (right ? 1 : 0);
	const middle = bar && barRoom > 0 ? cx.paint(bar, barRoom) : EMPTY_BLOCK;
	const body = prefix + (middle.rows.length && prefix ? " " : "") + (middle.rows[0] ?? "");
	return {
		rows: [body + (right ? " ".repeat(Math.max(0, cx.width - visibleWidth(body) - badgeWidth)) + right : "")],
		...(middle.hits && { hits: middle.hits.map(hit => ({ ...hit, col: hit.col + start })) }),
	};
}

defineRolePainter("row", "omp.hud.activity", paintActivity);
