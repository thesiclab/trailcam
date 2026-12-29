/** Terminal body of the jobs overlay: job blocks, selected detail and key hints. */
import { type Block, defineRolePainter, EMPTY_BLOCK } from "@thesiclab/trailcam-tui/term/paint";
import { replaceTabs, truncate, wrap } from "@thesiclab/trailcam-tui/text/width";
import { sanitizeDisplaySingleLine } from "../../../extensibility/inventory/display-text";
import { jobTreeGuide, type JobTreePlace } from "../../../modes/view-model/overlays/job-tree";
import type { JobWidgetView } from "../../../tools/details/job-widget";
import { scrolledBody } from "../../overlays/panels/review-frame";
import { jobWidgetRows } from "../tools/jobs/widget";
import { bindingGlyph, termOf } from "../panels/common";

/** A job or subagent heading in the job tree. */
export type JobsTermRow = {
	readonly place: JobTreePlace;
	readonly label: string;
} & (
	| { readonly kind: "agent" }
	| {
			readonly kind: "job";
			readonly status: string;
			readonly type: string;
			readonly age: string;
			readonly command?: string;
			readonly facts: string;
	  }
);

/** The selected job's facts. */
export interface JobsTermDetail {
	/** A task's caption. */
	readonly caption?: string;
	/** `exit … · local://….log`. */
	readonly facts: string;
	readonly widget?: JobWidgetView;
	/** The shown output's text. */
	readonly output?: string;
}

/** Scroll position and page size from the last terminal paint. */
export interface JobsViewport {
	offset: number;
	maxOffset: number;
	page: number;
}

/** The sheet's term facts. */
export type JobsSheetTerm = {
	readonly role: "omp.jobs.sheet";
	readonly rows: readonly JobsTermRow[];
	/** Index of the selected job, not counting headings (-1: none). */
	readonly selected: number;
	readonly detail?: JobsTermDetail;
	readonly maxRows?: number;
	readonly offset?: number;
	readonly viewport: JobsViewport;
};

/** Top and bottom frame, and the close hint. */
const CHROME_ROWS = 3;
/** Output lines shown from its end. */
const OUTPUT_TAIL_LINES = 8;
/** Detail rows are indented under the list. */
const DETAIL_INDENT = "   ";
/** The widget never draws wider. */
const WIDGET_MAX_WIDTH = 80;

defineRolePainter("col", "omp.jobs.sheet", (node, cx): Block => {
	const term = termOf<JobsSheetTerm>(node);
	const width = cx.width;
	const available = (term.maxRows ?? Number.POSITIVE_INFINITY) - CHROME_ROWS;
	if (available < 0) return EMPTY_BLOCK;
	const theme = cx.theme;
	const rows: string[] = [];
	const entries = term.rows ?? [];
	const ellipsis = theme.symbols.ellipsis;
	const fit = (line: string): string => truncate(line, width, ellipsis);
	const dim = (line: string): string => theme.fg("dim", fit(line));
	if (entries.length === 0) rows.push(dim("No background jobs"));
	let jobIndex = 0;
	let selectedRow = 0;
	for (const entry of entries) {
		const guide = jobTreeGuide(entry.place, theme.symbols);
		if (entry.kind === "agent") {
			if (rows.length > 0) rows.push("");
			rows.push(dim(`  ${guide}${sanitizeDisplaySingleLine(entry.label)}`));
			continue;
		}
		const selected = jobIndex++ === term.selected;
		if (selected) selectedRow = rows.length;
		const marker = selected ? "> " : "  ";
		const label = sanitizeDisplaySingleLine(entry.label);
		rows.push(theme.fg("accent", fit(`${marker}${guide}${entry.status}  ${entry.type} ${entry.age}  ${label}`)));
		if (entry.command) rows.push(dim(`${DETAIL_INDENT}${sanitizeDisplaySingleLine(entry.command)}`));
		if (entry.facts) rows.push(dim(`${DETAIL_INDENT}${sanitizeDisplaySingleLine(entry.facts)}`));
	}
	const detail = term.detail;
	if (detail) {
		const inner = Math.max(1, width - DETAIL_INDENT.length);
		const indent = (line: string): string => truncate(`${DETAIL_INDENT}${line}`, width, ellipsis);
		const extras = rows.length;
		if (detail.caption) {
			for (const line of wrap(sanitizeDisplaySingleLine(detail.caption), inner)) {
				rows.push(dim(`${DETAIL_INDENT}${line}`));
			}
		}
		if (detail.facts) rows.push(dim(`${DETAIL_INDENT}${detail.facts}`));
		if (detail.widget)
			for (const line of jobWidgetRows(theme, detail.widget, Math.min(inner, WIDGET_MAX_WIDTH)))
				rows.push(indent(line));
		const output = (detail.output ?? "").replace(/\n+$/, "");
		if (output) for (const line of output.split("\n").slice(-OUTPUT_TAIL_LINES)) rows.push(indent(replaceTabs(line)));
		if (rows.length > extras) rows.splice(extras, 0, "");
	}
	const page = Math.min(rows.length, available);
	const maxOffset = rows.length - page;
	const offset = Math.min(term.offset ?? selectedRow, maxOffset);
	if (term.viewport) {
		term.viewport.offset = offset;
		term.viewport.maxOffset = maxOffset;
		term.viewport.page = Math.max(1, page - 1);
	}
	const close = bindingGlyph("tui.select.cancel", "escape", theme);
	const scroll = maxOffset > 0 && page > 0;
	const pages = scroll
		? ` · ${bindingGlyph("tui.select.pageUp", "pageUp", theme)}/${bindingGlyph("tui.select.pageDown", "pageDown", theme)} scroll`
		: "";
	const hint = dim(`${close} close${pages}`);
	if (scroll) {
		const show = scrolledBody(theme, rows, offset, maxOffset, page, width, true);
		const shown = Array.from({ length: page }, (_, i) => {
			const index = offset + i;
			rows[index] = truncate(rows[index]!, width - 1, ellipsis);
			return show(i);
		});
		shown.push(hint);
		return { rows: shown };
	}
	if (page === 0) rows.length = 0;
	rows.push(hint);
	return { rows };
});
