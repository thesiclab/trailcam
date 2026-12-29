/**
 * `omp.user` / `omp.user.synthetic` cards: the user's prompt as a filled
 * bubble.
 *
 * - The prompt is Markdown one cell in from both sides with a blank fill
 *   row above and below, on `userMessageBg`; prose in `userMessageText`
 *   (`dim` for synthetic input). Attachment chips keep their composer color.
 * - The live-steering marker (`*`, accent) and the reaction emoji take the
 *   top fill row (left and right, inside the padding).
 * - Tools are native-only. Attached images draw under the bubble, after the
 *   row the prompt mark is on, where the terminal draws images.
 * - A one-row allocation shows the first content row (no zone marks).
 * - With prompt zones on, the first content row is marked as an OSC 133 command
 *   (`B`..`C`) when it enters terminal history.
 * - An empty prompt draws nothing.
 * - On the lab's page the prompt has no fill and no padding rows: its text is strong, and the
 *   marker and reaction follow it on a row of their own.
 */
import type { UiNode } from "@thesiclab/trailcam-tui";
import {
	type Block,
	defineRolePainter,
	EMPTY_BLOCK,
	type PaintContext,
	roleOf,
} from "@thesiclab/trailcam-tui/term/paint";
import { styledText } from "@thesiclab/trailcam-tui/term/painters/layout";
import { stripEscapes } from "@thesiclab/trailcam-tui/text/ansi";
import { renderMarkdownFrame } from "@thesiclab/trailcam-tui/text/markdown/index";
import { truncate, visibleWidth } from "@thesiclab/trailcam-tui/text/width";
import type { Theme } from "@thesiclab/trailcam-tui/theme/contract";
import { fgSgr } from "@thesiclab/trailcam-tui/theme/color";
import type { TspCardProps } from "@thesiclab/trailcam-wire";
import { type GlowingKeyword, MAGIC_KEYWORD_PERIOD_MS, magicKeywordLetters } from "../../composer/magic-keywords";
import { isLabTheme } from "../../scene/lab";
import type { RichTextTermChip } from "../../../atoms";
import { fileLink } from "../tools/file-common";
import { expandKeyLabel } from "../../keys/hints";
import { terminalPaddingX } from "../terminal-padding";
import { chipInk, fillRow, propsOf, termOf, withResolvedColor } from "./fill";

/** Prompt start, then command start: terminals that list commands read the marked row (#20123). */
const ZONE_START = "\x1b]133;A\x07\x1b]133;B\x07";
/** Command executed and finished in the same write, so Ghostty leaves its input state (#8030). */
const ZONE_CLOSE = "\x1b]133;C\x07\x1b]133;D;0\x07";
const BG = "userMessageBg";

interface UserTerm {
	zones?: boolean;
	zoneKey?: object;
	steered?: boolean;
	reaction?: string;
}

interface PromptTerm {
	chips?: readonly RichTextTermChip[];
	synthetic?: boolean;
	/** Magic keywords that glow (their gradient sweeps on the terminal clock). */
	keywords?: readonly GlowingKeyword[];
}

/** Paint only the actual atoms, without restyling matching prose or rewriting another chip's label. */
export function paintRichTextChips(
	theme: Theme,
	text: string,
	chips: readonly RichTextTermChip[],
	hyperlinks: boolean,
	paintProse?: (prose: string, from: number) => string,
): string {
	if (chips.length === 0) return paintProse ? paintProse(text, 0) : text;
	let out = "";
	let at = 0;
	for (const chip of chips) {
		const prose = text.slice(at, chip.from);
		if (prose) out += paintProse ? paintProse(prose, at) : prose;
		const styled = chipInk(theme, chip.t, chip.color, chip.pill);
		out += fileLink({ hyperlinks }, styled, chip.link?.path, chip.link?.line);
		at = chip.to;
	}
	const after = text.slice(at);
	return out + (paintProse && after ? paintProse(after, at) : after);
}

/** Prompt Markdown as a user bubble draws it (unfilled): bubble prose color, chips in their colors. */
export function bubbleMarkdown(
	theme: Theme,
	text: string,
	width: number,
	options: {
		chips?: readonly RichTextTermChip[];
		paintProse?: (prose: string, from: number) => string;
		synthetic?: boolean;
		strong?: boolean;
		padding?: number;
		/** Blank rows above and below (default `padding`). */
		paddingY?: number;
		/** The terminal draws OSC 8 links: chips link to their files. */
		hyperlinks?: boolean;
	},
): Block {
	const padding = options.padding ?? 0;
	const source = paintRichTextChips(theme, text, options.chips ?? [], options.hyperlinks === true, options.paintProse);
	return renderMarkdownFrame(source, width, {
		copyRows: true,
		// A terminal-default text color reads as the theme's contrast fallback on the fill.
		theme: withResolvedColor(theme, "userMessageText"),
		paddingX: padding,
		paddingY: options.paddingY ?? padding,
		textStyle: options.synthetic ? "dim" : options.strong ? "userMessageText strong" : "userMessageText",
	});
}

/**
 * The bubble's rows: Markdown with its padding, filled (chips linked on a terminal that draws links);
 * on the lab's page plain rows of strong text.
 */
export function bubbleRows(cx: PaintContext, prompt: UiNode, width: number): Block & { rows: string[] } {
	const theme = cx.theme;
	const lab = isLabTheme(theme);
	const term = termOf<PromptTerm>(prompt);
	const text = propsOf<{ text: string }>(prompt).text ?? "";
	const { rows, copyRows } = bubbleMarkdown(theme, text, width, {
		paintProse: glowKeywords(cx, text, term.keywords ?? [], term.chips ?? []),
		chips: term.chips,
		synthetic: term.synthetic,
		padding: lab ? terminalPaddingX() : 1,
		...(lab ? { strong: true, paddingY: 0 } : {}),
		hyperlinks: cx.hyperlinks,
	});
	return { rows: lab ? rows.slice() : rows.map(row => fillRow(theme, BG, row, width)), copyRows };
}

/**
 * `text` with each magic keyword letter in its gradient color, swept on the terminal clock (still
 * under reduced motion). The clock is read only when a keyword glows, so other bubbles never tick.
 */
export function glowKeywords(
	cx: PaintContext,
	text: string,
	keywords: readonly GlowingKeyword[],
	chips: readonly RichTextTermChip[],
): ((prose: string, from: number) => string) | undefined {
	const base = magicKeywordLetters(text, keywords);
	if (!base.some(letter => !chips.some(chip => letter.from < chip.to && letter.to > chip.from))) return undefined;
	const phase = cx.reduceMotion ? 0 : (cx.now() % MAGIC_KEYWORD_PERIOD_MS) / MAGIC_KEYWORD_PERIOD_MS;
	const letters = phase === 0 ? base : magicKeywordLetters(text, keywords, phase);
	const theme = cx.theme;
	const depth = "depth" in theme && (theme.depth === "256" || theme.depth === "16") ? theme.depth : "truecolor";
	let i = 0;
	return (prose, from) => {
		let out = "";
		let at = 0;
		const end = from + prose.length;
		while (i < letters.length) {
			const letter = letters[i]!;
			if (letter.to > end) break;
			i++;
			if (letter.from < from) continue;
			const start = letter.from - from;
			const to = letter.to - from;
			out += `${prose.slice(at, start)}${fgSgr(letter.color, depth)}${prose.slice(start, to)}\x1b[39m`;
			at = to;
		}
		return out + prose.slice(at);
	};
}

/** The index of the first row holding text; when none does, the row under the top fill row. */
function firstContentRow(rows: readonly string[]): number {
	const at = rows.findIndex(row => stripEscapes(row).trim() !== "");
	return at >= 0 ? at : rows.length >= 3 ? 1 : 0;
}

function paintUser(node: UiNode, cx: PaintContext): Block {
	const theme = cx.theme;
	const prompt = node.children().find(child => child.kind === "md");
	if (!prompt) return EMPTY_BLOCK;
	const { rows, copyRows: promptCopyRows } = bubbleRows(cx, prompt, cx.width);
	if (rows.length === 0) return EMPTY_BLOCK;
	if (cx.height === 1) {
		const at = firstContentRow(rows);
		return { rows: [rows[at]!], copyRows: promptCopyRows?.slice(at, at + 1) };
	}
	const term = termOf<UserTerm>(node);
	const promptRow = firstContentRow(rows);
	let badges: string | undefined;
	if (term.steered || term.reaction !== undefined) {
		const marker = term.steered ? theme.fg("accent", "*") : "";
		const emoji = term.reaction ?? "";
		if (isLabTheme(theme)) {
			badges = `${" ".repeat(terminalPaddingX())}${[marker, emoji].filter(Boolean).join(" ")}`;
		} else {
			const gap = Math.max(0, cx.width - 2 - visibleWidth(marker) - visibleWidth(emoji));
			rows[0] = fillRow(theme, BG, ` ${marker}${" ".repeat(gap)}${emoji}`, cx.width);
		}
	}
	const quote = node.children().find(child => child.key() === "reply-quote");
	const paintedQuote = quote && cx.paint(quote, cx.width);
	const quoteRows = paintedQuote?.rows ?? [];
	if (quoteRows.length) rows.unshift(...quoteRows);
	// The quote rows copy as their plain text from column 0, above the prompt's own copy map.
	const copyRows =
		quoteRows.length && promptCopyRows
			? [...quoteRows.map(row => ({ col: 0, text: stripEscapes(row) })), ...promptCopyRows]
			: promptCopyRows?.slice();
	if (badges !== undefined) {
		// Not the prompt's words: a selection over the row copies nothing.
		if (copyRows) copyRows[rows.length] = { col: 0, text: "", join: "" };
		rows.push(badges);
	}
	// Images sit under the bubble, after the prompt mark's row: their rows keep the exact shape the
	// image protocol needs. One under another: a `row` sizes children by visible width, and an image
	// row's is all escapes.
	const strip = cx.images && node.children().find(child => roleOf(child) === "omp.user.images");
	for (const image of strip ? strip.children() : []) rows.push("", ...cx.paint(image, cx.width).rows);
	return term.zones
		? {
				rows,
				copyRows,
				hits: paintedQuote?.hits,
				historyMark: {
					key: term.zoneKey ?? node,
					row: promptRow + quoteRows.length,
					before: ZONE_START,
					after: ZONE_CLOSE,
				},
			}
		: { rows, copyRows, hits: paintedQuote?.hits };
}

/**
 * A collapsible synthetic input: its dim one-line summary with the expand
 * hint, and the muted bubble under it while expanded.
 */
function paintSynthetic(node: UiNode, cx: PaintContext): Block {
	const props = propsOf<TspCardProps>(node);
	if (!props.collapsible) return paintUser(node, cx);
	const theme = cx.theme;
	const summary = `${styledText(theme, props.head)}${theme.symbols.symbol("sep.dot")}${expandKeyLabel(theme)}`;
	const rows = [` ${theme.fg("dim", truncate(stripEscapes(summary), Math.max(10, cx.width - 1)))}`];
	const prompt = node.children().find(child => child.kind === "md");
	if (!prompt || props.collapsed) return { rows };
	const block = bubbleRows(cx, prompt, cx.width);
	return { rows: [...rows, ...block.rows], copyRows: block.copyRows && [undefined, ...block.copyRows] };
}

defineRolePainter("card", "omp.user", paintUser);
defineRolePainter("card", "omp.user.synthetic", paintSynthetic);
