/**
 * The one building block of Singletrack: a line that opens in place.
 * Job steps, files, doors, memory pages and helpers are all drawn here.
 */
import { highlightCode } from "@oh-my-pi/pi-tui/text/highlight";
import { padTo, truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { type FileChange, type Hunk, type Line, type Mark, type Part, tally } from "./story";

/** One row of the column. `item` is what a click or Enter on it means; `bed` is its background. */
export interface Row {
	readonly text: string;
	readonly item?: string;
	readonly bed?: string;
	/** The first row of a line that can be picked with the arrows. */
	readonly pick?: string;
}

export interface LineLook {
	readonly theme: Theme;
	readonly width: number;
	/** Spinner frame of running lines. */
	readonly frame: number;
	isOpen(id: string): boolean;
}

/** Widest prose runs before it wraps, however wide the terminal is. */
export const MEASURE = 88;
/** Room a diff needs to stand side by side. */
const SPLIT_MIN = 112;
/** Room lines need to put their notes in one column. */
const TABLE_MIN = 90;
/** Columns of a line number and its sign. */
const GUTTER = 6;
const SPINNER = ["◐", "◓", "◑", "◒"];
const MARKS: Readonly<Record<Exclude<Mark, "running" | "fold">, readonly [glyph: string, color: string]>> = {
	done: ["✓", "success"],
	next: ["·", "muted"],
	needs: ["▲", "warning"],
	stopped: ["✕", "error"],
};

export function markOf(mark: Mark, open: boolean, look: Pick<LineLook, "theme" | "frame">): string {
	if (mark === "running") return look.theme.fg("mdLink", SPINNER[look.frame % SPINNER.length]!);
	if (mark === "fold") return look.theme.fg("muted", open ? "▾" : "▸");
	const [glyph, color] = MARKS[mark];
	return look.theme.fg(color, glyph);
}

/** `left` and `right` at the two ends of `width` columns; `left` gives way. */
export function ends(left: string, right: string, width: number): string {
	const room = width - visibleWidth(right) - (right ? 2 : 0);
	return right ? `${padTo(truncate(left, room), room)}  ${right}` : truncate(left, width);
}

/** One line of code beside its number, wrapped under itself when it is too long. */
function codeCell(theme: Theme, sign: string, number: number, code: string, width: number): string[] {
	const color = sign === "+" ? "toolDiffAdded" : sign === "-" ? "toolDiffRemoved" : "muted";
	return wrap(code, Math.max(1, width - GUTTER)).map((text, i) => {
		const row = padTo(
			theme.fg(color, i === 0 ? `${String(number).padStart(3)} ${sign} ` : " ".repeat(GUTTER)) + text,
			width,
		);
		return sign === "+" ? theme.bg("toolSuccessBg", row) : sign === "-" ? theme.bg("toolErrorBg", row) : row;
	});
}

function hunkRows(hunk: Hunk, width: number, theme: Theme): string[] {
	const code = highlightCode(hunk.lines.map(line => line.slice(1)).join("\n"), "ts", theme);
	const split = width >= SPLIT_MIN && hunk.lines.some(line => line[0] !== "+");
	const cell = split ? Math.floor((width - 2) / 2) : width;
	const rows: string[] = [];
	let before = hunk.start;
	let after = hunk.start;
	let removed: string[] = [];
	let added: string[] = [];
	const flush = () => {
		for (let i = 0; i < Math.max(removed.length, added.length); i++)
			rows.push(`${removed[i] ?? " ".repeat(cell)}  ${added[i] ?? ""}`);
		removed = [];
		added = [];
	};
	hunk.lines.forEach((line, i) => {
		const sign = line[0]!;
		const source = code[i] ?? "";
		const old = sign === "+" ? [] : codeCell(theme, sign, before++, source, cell);
		const fresh = sign === "-" ? [] : codeCell(theme, sign, after++, source, cell);
		if (!split) rows.push(...(sign === "-" ? old : fresh));
		else {
			if (sign === " ") flush();
			removed.push(...old);
			added.push(...fresh);
			if (sign === " ") flush();
		}
	});
	flush();
	return rows;
}

function diffRows(file: FileChange, named: boolean, width: number, theme: Theme): string[] {
	const rows = named
		? [
				ends(
					`${theme.style("strong", file.path)}  ${theme.fg("muted", file.kind)}`,
					theme.fg("muted", tally([file])),
					width,
				),
			]
		: [];
	file.hunks.forEach((hunk, i) => {
		if (i > 0) rows.push(theme.fg("muted", "  …"));
		rows.push(...hunkRows(hunk, width, theme));
	});
	return rows;
}

function partRows(part: Part, width: number, theme: Theme): string[] {
	switch (part.kind) {
		case "text":
			return wrap(part.text, Math.min(width, MEASURE));
		case "command":
			return wrap(`${theme.fg("muted", "$")} ${theme.style("strong", part.text)}`, width);
		case "output":
			return part.lines.flatMap(line =>
				wrap(theme.fg(line.trimStart().startsWith("✕") ? "error" : "muted", line), width),
			);
		case "facts": {
			const label = Math.min(26, Math.max(...part.rows.map(([name]) => visibleWidth(name)))) + 3;
			return part.rows.flatMap(([name, value]) =>
				wrap(value, Math.max(8, width - label)).map(
					(row, i) => padTo(i === 0 ? theme.fg("muted", name) : "", label) + row,
				),
			);
		}
		case "diff":
			return diffRows(part.file, part.named, width, theme);
	}
}

/** Column the notes beside `titles` start on, or 0 where they follow their titles. */
export function noteColumn(titles: readonly string[], width: number): number {
	return width < TABLE_MIN ? 0 : Math.min(34, Math.max(...titles.map(visibleWidth))) + 3;
}

/** `line` as rows: its own row, then its details when it is open. */
export function lineRows(line: Line, look: LineLook, column: number): Row[] {
	const { theme, width } = look;
	const open = line.body.length > 0 && look.isOpen(line.id);
	const item = line.body.length > 0 ? `line:${line.id}` : undefined;
	const target = item ? { item } : {};
	const side = line.side ? theme.fg("muted", line.side) : "";
	const name = theme.style(line.mark === "next" ? "muted" : "strong", line.title);
	const title = column > visibleWidth(name) ? padTo(name, column) : name;
	const note = line.note ? theme.fg(line.mark === "needs" ? "warning" : "muted", line.note) : "";
	// An arrow promises that the line opens; a line without details shows none.
	const mark = line.mark === "fold" && !item ? " " : markOf(line.mark, open, look);
	const head = `${mark} ${title}`;
	const gap = column > visibleWidth(name) ? "" : "  ";
	const room = width - (side ? visibleWidth(side) + 2 : 0);
	const fits = visibleWidth(head) + gap.length + visibleWidth(note) <= room;
	const rows: Row[] = [
		{ text: ends(fits && note ? head + gap + note : head, side, width), ...target, ...(item ? { pick: item } : {}) },
	];
	if (note && !fits) for (const row of wrap(note, width - 2)) rows.push({ text: `  ${row}`, ...target });
	if (open) {
		const rail = theme.fg("border", "│");
		line.body.forEach((part, i) => {
			if (i > 0 && (part.kind === "diff" || part.kind === "command")) rows.push({ text: rail });
			for (const row of partRows(part, width - 2, theme)) rows.push({ text: `${rail} ${row}` });
		});
		rows.push({ text: "" });
	} else if (line.live) rows.push({ text: truncate(`  ${theme.fg("muted", line.live)}`, width), ...target });
	return rows;
}
