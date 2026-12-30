/**
 * Helpers the panel looks share: reading a node's terminal facts, rules,
 * key glyphs and plain text of TSP spans.
 */
import type { UiNode } from "@thesiclab/trailcam-tui";
import type { Hit, PaintContext } from "@thesiclab/trailcam-tui/term/paint";
import { spinnerIndex } from "@thesiclab/trailcam-tui/term/painters/spinner";
import type { Theme } from "@thesiclab/trailcam-tui/theme/contract";
import { padTo, truncate, visibleWidth, wrap } from "@thesiclab/trailcam-tui/text/width";
import type { TspKbdProps, TspSpan, TspText, TspTextProps } from "@thesiclab/trailcam-wire";
import type { Keybinding } from "../../../config/keybindings/app-keybindings";
import { canonicalKeyId } from "../../../config/keybindings/key-id";
import { formatKeys, keyHintPlatform, keyStyleOf } from "@thesiclab/trailcam-tui/theme/keys";
import { formatKeyHint, formatTooltipKey, keyLabel } from "../../keys/hints";
import { getKeybindings } from "../../../config/keybindings/keybindings";
import { bgSgr, fgSgr } from "@thesiclab/trailcam-tui/theme/color";
import { AMBER, isLabTheme, labOf, ON_AMBER } from "../../scene/lab";
import { fillRow } from "../messages/fill";

/** The terminal-only facts (`term` prop) of `node`. */
export function termOf<T>(node: UiNode): Partial<T> {
	const term = (node.props() as { term?: Partial<T> }).term;
	return term ?? {};
}

/** Wire props of `node`, typed by the caller. */
export function propsOf<T>(node: UiNode): T {
	return node.props() as T;
}

/** A full-width horizontal rule in `color`. */
export function rule(theme: Theme, color: string, width: number): string {
	return theme.fg(color, theme.symbols.box.horizontal.repeat(Math.max(0, width)));
}

/** Text of TSP text without styling. */
export function plainText(text: TspText | undefined): string {
	if (text === undefined) return "";
	if (typeof text === "string") return text;
	let out = "";
	for (const span of text as readonly TspSpan[]) out += span.t;
	return out;
}

/** Key names a `kbd` node may carry beside the canonical ids. */
const KEY_ALIASES: Readonly<Record<string, string>> = { esc: "escape", return: "enter" };

/**
 * A key id (`ctrl+o`, `escape`) as the hints show it under the active symbol preset and platform
 * (`⌃O`, `⎋`; `Ctrl+O` off macOS; the preset's keycap icons with a Nerd Font).
 */
export function keyGlyph(key: string): string {
	return formatKeyHint(
		chordOf(key)
			.map(part => KEY_ALIASES[part] ?? part)
			.join("+"),
	);
}

/** A chord's parts; a trailing `+` is the plus key itself. */
function chordOf(key: string): string[] {
	return key.endsWith("+") && key.length > 1 ? [...key.slice(0, -1).split("+").slice(0, -1), "+"] : key.split("+");
}

/** A key in a button's tooltip (`Cancel  esc`, `Submit  ⌃Q`): Escape as `esc`, other keys as unicode keycaps. */
export function keyTitle(key: string): string {
	return formatTooltipKey(canonicalKeyId(key));
}

/** The glyphs of the primary key bound to `action` (`⎋`, `⌃G`), else of `fallback`. */
export function bindingGlyph(action: Keybinding, fallback: string, theme?: Theme): string {
	const key = canonicalKeyId(getKeybindings().keysFor(action)[0] ?? fallback);
	return theme ? keyLabel(theme, key) : keyGlyph(key);
}

/** The selector up/down keys (`tui.select.up`/`down`) as glyphs, slash-joined (`↑/↓`). */
export function selectNavGlyphs(theme?: Theme): string {
	return [bindingGlyph("tui.select.up", "up", theme), bindingGlyph("tui.select.down", "down", theme)]
		.filter(glyph => glyph !== "")
		.join("/");
}

/** Preset keycaps for fixed alternative keys, slash-separated. */
export function keyLabels(theme: Theme, keys: readonly string[]): string {
	return formatKeys(keys, keyStyleOf(theme.symbols, keyHintPlatform()));
}

/** The glyphs of a `kbd`'s keys (`["alt", "i"]` → `⌥I`). */
export function kbdGlyph(keys: readonly string[]): string {
	return keyGlyph(keys.join("+"));
}

/** The `role` prop of `node`. */
export function roleOf(node: UiNode): string | undefined {
	return (node.props() as { role?: string }).role;
}

/** The text of a key hint strip (`omp.overlay.hints`): `⎋ cancel  ⏎ submit`. */
export function hintText(hints: UiNode, separator = "  "): string {
	const parts: string[] = [];
	for (const hint of hints.children()) {
		let keys = "";
		let label = "";
		for (const child of hint.children()) {
			if (child.kind === "kbd") keys = kbdGlyph(propsOf<TspKbdProps>(child).keys ?? []);
			else if (child.kind === "text")
				label = plainText(propsOf<TspTextProps>(child).spans ?? propsOf<TspTextProps>(child).text);
		}
		parts.push(keys && label ? `${keys} ${label}` : keys || label);
	}
	return parts.join(separator);
}

/** The activity spinner frame (`⠋⠙⠹…`) at the paint clock. */
export function activityFrame(cx: PaintContext): string {
	const frames = cx.theme.symbols.activityFrames;
	if (frames.length === 0) return "";
	return frames[spinnerIndex(cx, frames.length)]!;
}

/**
 * `line` in rows of `width`. Each row after its first starts with a quiet `↳`, so that no wrapped text can pass
 * for another line of what the user is asked to allow (#762). `plain` is the line without styles.
 */
export function wrapLine(theme: Theme, line: string, width: number, plain = line): string[] {
	if (visibleWidth(plain) <= width) return [line];
	const indent = " ".repeat(Math.min(/^ */.exec(plain)![0].length, Math.floor(width / 2)));
	const text = line.replace(/^((?:\x1b\[[\d;]*m)*) +/, "$1");
	return wrap(text, Math.max(1, width - indent.length - 2)).map((row, i) =>
		i === 0 ? `${indent}${row}` : `${indent}${theme.fg("dim", "↳")} ${row}`,
	);
}

const onFill = (theme: Theme, fill: string, ink: string, text: string): string =>
	`${bgSgr(fill, theme.depth)}${fgSgr(ink, theme.depth)}${theme.style("strong", text)}\x1b[39m\x1b[49m`;

/** A key that answers, on amber; grey while it cannot answer. Lab colors only. */
export function answerKey(theme: Theme, key: string, ready: boolean): string {
	const { faint, ink } = labOf(theme);
	return onFill(theme, ready ? AMBER : faint, ready ? ON_AMBER : ink, ` ${key} `);
}

/** The sign of what needs the user. Amber text is too pale on white, so there it stands on its own fill. */
export function needsYou(theme: Theme, mark: string): string {
	return theme.dark ? theme.style("strong", theme.fg("warning", mark)) : onFill(theme, AMBER, ON_AMBER, mark);
}

/** A rule over what waits for the user, with `label` in it. */
export function askRule(theme: Theme, label: string, width: number, color = "warning"): string {
	const text = label && truncate(` ${label} `, Math.max(0, width - 4), theme.symbols.ellipsis);
	const lead = text ? 2 : 0;
	return `${rule(theme, color, lead)}${text && theme.style("strong", text)}${rule(theme, color, width - lead - visibleWidth(text))}`;
}

/**
 * What asks the user something, in the lab's colors: `content` under an amber rule that carries `label`, with
 * `mark` (`!` an approval, `?` a question) beside its first row.
 */
export function askRows(
	theme: Theme,
	label: string,
	content: readonly string[],
	width: number,
	mark: "!" | "?",
): string[] {
	const first = content.findIndex(row => row !== "");
	return [
		askRule(theme, label, width),
		...content.map((row, i) =>
			padTo(`${i === first ? needsYou(theme, mark) : " "} ${truncate(row, Math.max(0, width - 2), "")}`, width),
		),
	];
}

/** Makes `height` rows of a card one clickable answer: a press and release in place sends `act`, a drag does not. */
export function answerHit(node: UiNode, act: string, row: number, height: number, width: number): Hit {
	return { row, col: 2, width: Math.max(0, width - 4), height, node, act, onRelease: true };
}

/** Rows the split screen keeps for its tabs, its bar, some chat, the input and the status row. */
const SCREEN_ROWS = 14;

/** Rows a card may take on a split screen of `screenRows`, within the `height` it is given. */
export function askRoom(screenRows: number, height = Number.POSITIVE_INFINITY): number {
	return Math.min(height, Math.max(8, screenRows - SCREEN_ROWS));
}

/** A question's card: {@link askRows} in the lab's colors, else {@link boxRows}. */
export function questionRows(theme: Theme, title: string, content: readonly string[], width: number): string[] {
	return isLabTheme(theme) ? askRows(theme, title, content, width, "?") : boxRows(theme, title, content, width);
}

/** Fill only choice cards. Keep explicit option colors, resolving terminal-default ink against the theme. */
export function fillChoices(theme: Theme, rows: readonly string[], width: number): string[] {
	return rows.map(row => fillRow(theme, "customMessageBg", theme.fgResolved("text", row), width));
}

/** Width of the answers' column when each reason fits beside its answer; undefined when one does not. */
export function reasonColumn(
	answers: readonly { readonly label: number; readonly why: number }[],
	room: number,
): number | undefined {
	const label = Math.max(0, ...answers.map(answer => answer.label));
	return answers.every(answer => label + (answer.why ? 3 + answer.why : 0) <= room) ? label : undefined;
}

/** An answer after `lead`, its reason beside it at `column`, or whole under it without one. */
export function answerRows(
	lead: string,
	label: string,
	why: string,
	column: number | undefined,
	width: number,
): string[] {
	const inset = visibleWidth(lead);
	const room = Math.max(1, width - inset);
	if (column !== undefined) return [`${lead}${why ? `${padTo(label, column)}   ${why}` : label}`];
	const rows = [...wrap(label, room), ...(why ? wrap(why, room) : [])];
	return rows.map((row, i) => `${i === 0 ? lead : " ".repeat(inset)}${row}`);
}

/**
 * A rounded box titled ` title ` (bold accent) on its top edge: each content
 * row padded inside `│ … │`. Rows wider than the box's inside are cut.
 */
export function boxRows(
	theme: Theme,
	title: string,
	content: readonly string[],
	width: number,
	color = "border",
): string[] {
	const box = theme.symbols.box;
	const inner = Math.max(0, width - 4);
	const edge = (text: string) => theme.fg(color, text);
	const label = title === "" ? "" : truncate(` ${title} `, inner, theme.symbols.ellipsis);
	const fill = Math.max(0, width - 3 - visibleWidth(label));
	const rows = [
		`${edge(`${box.topLeft}${box.horizontal}`)}${label && theme.style("strong", theme.fg("accent", label))}${edge(`${box.horizontal.repeat(fill)}${box.topRight}`)}`,
	];
	for (const row of content)
		rows.push(`${edge(box.vertical)} ${padTo(truncate(row, inner, ""), inner)} ${edge(box.vertical)}`);
	rows.push(edge(`${box.bottomLeft}${box.horizontal.repeat(Math.max(0, width - 2))}${box.bottomRight}`));
	return rows;
}
