/** The `memory` look (learn): a status head, then the stored lesson. */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { Block, PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { MemoryTerm } from "../../tools/memory";
import { expandHint, standaloneErrorRows } from "./frame";
import { defineToolLook, toolProps } from "./look";

/** Lessons listed while collapsed. */
const COLLAPSED_ITEMS = 8;

function paintMemory(node: UiNode, cx: PaintContext): Block {
	const props = toolProps(node);
	const term = props.term as MemoryTerm | undefined;
	if (!term) return { rows: [] };
	const theme = cx.theme;
	if (term.error !== undefined) return { rows: standaloneErrorRows(cx, term.error) };
	const expanded = props.collapsed === false;
	const glyph = !term.result
		? theme.fg("muted", theme.symbols.symbol("status.pending"))
		: theme.fg("accent", theme.symbols.symbol("tool.memory"));
	const head = `${glyph} ${theme.fg("accent", term.title)}`;
	const rows = [truncate(head, cx.width, "")];
	if (term.items && term.items.length > 0) {
		const items = term.items;
		const shown = expanded ? items : items.slice(0, COLLAPSED_ITEMS);
		const prefix = `  ${theme.fg("muted", theme.symbols.symbol("format.bullet"))} `;
		const contentWidth = Math.max(1, cx.width - visibleWidth(prefix));
		for (const item of shown) rows.push(`${prefix}${theme.fg("muted", truncate(item, contentWidth))}`);
		if (shown.length < items.length) {
			const more = theme.fg("dim", `${theme.symbols.ellipsis} ${items.length - shown.length} more`);
			rows.push(truncate(`  ${more} ${expandHint(theme)}`, cx.width, ""));
		}
	}
	return { rows };
}

defineToolLook("memory", { paint: paintMemory, margin: true });
