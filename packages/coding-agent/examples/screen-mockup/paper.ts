/** Rows of styled text that remember what a click on them does, and the few ways to put them together. */
import type { Hit } from "@oh-my-pi/pi-tui/term/paint";
import { padTo, spaces, truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import { bgSgr, fgSgr } from "@oh-my-pi/pi-tui/theme/color";
import type { ResolvedTheme } from "@oh-my-pi/pi-tui/theme/theme";
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Ink, welcomeInk } from "../../src/ui/welcome/palette";

interface Hot {
	readonly col: number;
	readonly width: number;
	readonly act: string;
}

export interface Row {
	readonly text: string;
	readonly hot: readonly Hot[];
	/** The chosen row: a scrolled page keeps it in view. */
	readonly chosen?: boolean;
}

/** A piece of a row; one with `act` can be clicked. */
export type Part = string | { readonly text: string; readonly act: string };

export function row(...parts: Part[]): Row {
	let text = "";
	const hot: Hot[] = [];
	for (const part of parts) {
		if (typeof part === "string") text += part;
		else {
			hot.push({ col: visibleWidth(text), width: visibleWidth(part.text), act: part.act });
			text += part.text;
		}
	}
	return { text, hot };
}

export const BLANK: Row = { text: "", hot: [] };

/** `rows` behind `lead` (its first row may have a lead of its own). */
export function lead(rows: readonly Row[], rest: string, first = rest): Row[] {
	const shift = visibleWidth(rest);
	return rows.map((r, i) => ({
		...r,
		text: (i === 0 ? first : rest) + r.text,
		hot: r.hot.map(h => ({ ...h, col: h.col + shift })),
	}));
}

/** Two stacks side by side; the left one takes `width` columns. */
export function beside(left: readonly Row[], right: readonly Row[], width: number): Row[] {
	const out: Row[] = [];
	for (let i = 0; i < Math.max(left.length, right.length); i++) {
		const a = left[i] ?? BLANK;
		const b = right[i] ?? BLANK;
		out.push({
			text: padTo(a.text, width) + b.text,
			hot: [...a.hot, ...b.hot.map(h => ({ ...h, col: h.col + width }))],
			...(a.chosen || b.chosen ? { chosen: true } : {}),
		});
	}
	return out;
}

/** `left`, and `right` flush with the end of `width`; the left part gives way. */
export function ends(left: Row, right: Row, width: number): Row {
	const room = width - visibleWidth(right.text);
	return beside([{ ...left, text: truncate(left.text, Math.max(0, room - 1)) }], [right], room)[0]!;
}

export function hits(rows: readonly Row[], node: UiNode): Hit[] {
	return rows.flatMap((r, i) => r.hot.map(h => ({ row: i, col: h.col, width: h.width, height: 1, node, act: h.act })));
}

/** The theme as this screen uses it. One color is kept for one meaning: `flag` is what needs the user. */
export class Pen {
	readonly theme: ResolvedTheme;
	readonly ink: Ink;
	/** The act under the pointer. */
	readonly hover: string | undefined;
	readonly #paper: string;

	constructor(theme: ResolvedTheme, hover: string | undefined) {
		this.theme = theme;
		this.ink = welcomeInk(theme);
		this.hover = hover;
		this.#paper = String(theme.json.terminal?.background ?? theme.hex("statusLineBg"));
	}

	quiet = (text: string): string => this.theme.fg("muted", text);
	faint = (text: string): string => this.theme.fg("border", text);
	strong = (text: string): string => this.theme.style("strong", text);
	good = (text: string): string => this.theme.fg("success", text);
	bad = (text: string): string => this.theme.fg("error", text);
	lit = (text: string): string => this.theme.style("strong accent", text);
	flag = (text: string): string =>
		this.theme.style("strong", this.fill(text, visibleWidth(text), this.theme.hex("accent"), this.#paper));
	key = (text: string): string => this.theme.style("strong", text);

	/** A clickable label: underlined while the pointer is on it. */
	tap(text: string, act: string): Part {
		return { text: this.hover === act ? this.theme.style("underline", text) : text, act };
	}

	/** Whole rows that can be clicked, tinted while chosen or under the pointer. */
	pick(rows: readonly Row[], width: number, act: string, chosen: boolean): Row[] {
		const lit = chosen || this.hover === act;
		return rows.map((r, i) => ({
			text: lit ? this.fill(r.text, width, this.theme.hex("selectedBg")) : padTo(r.text, width),
			hot: [{ col: 0, width, act }, ...r.hot],
			...(chosen && i === 0 ? { chosen: true } : {}),
		}));
	}

	/** `text` on a ground of its own, `width` cells wide, whatever it resets inside. */
	fill(text: string, width: number, ground = this.#paper, color = this.theme.hex("text")): string {
		const bg = bgSgr(ground, this.theme.depth);
		const fg = fgSgr(color, this.theme.depth);
		const body = padTo(text, width).replace(/\x1b\[(0|39|49)?m/g, (reset, code) =>
			code === "39" ? fg : code === "49" ? bg : `${reset}${bg}${fg}`,
		);
		return `${bg}${fg}${body}\x1b[39m\x1b[49m`;
	}

	/** Rows on a soft tint, with half a row of air above and below. */
	bed(rows: readonly Row[], width: number, key = "userMessageBg"): Row[] {
		const tint = this.theme.hex(key);
		const edge = (glyph: string): Row => row(`${fgSgr(tint, this.theme.depth)}${glyph.repeat(width)}\x1b[39m`);
		return [edge("▄"), ...rows.map(r => ({ ...r, text: this.fill(r.text, width, tint) })), edge("▀")];
	}
}

/** `text` wrapped to `width`, each line in `style`. */
export function prose(text: string, width: number, style: (line: string) => string = line => line): Row[] {
	return wrap(text, Math.max(8, width)).map(line => row(style(line.trimEnd())));
}

export { padTo, spaces, truncate, visibleWidth };
