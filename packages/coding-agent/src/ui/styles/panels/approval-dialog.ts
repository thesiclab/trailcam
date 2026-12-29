/**
 * The approval prompt in the terminal: a box titled with the call (and its
 * countdown), up to eight detail rows (accented, segments tinted, a
 * scrollbar when they overflow), the choices (`❯` and the choice's tone on
 * the selected one), a rule, and the dim key hints.
 *
 * In the lab's colors it is the whole call under an amber rule: the command, what else the prompt says, the reason,
 * and the choices with their keys on amber. Rows that do not fit are counted, and Ctrl+O or PgUp/PgDn reach them.
 */
import type { UiNode } from "@thesiclab/trailcam-tui";
import {
	type Block,
	defineRolePainter,
	EMPTY_BLOCK,
	type Hit,
	type PaintContext,
} from "@thesiclab/trailcam-tui/term/paint";
import { styledText } from "@thesiclab/trailcam-tui/term/painters/layout";
import { padTo, truncate, visibleWidth, wrap } from "@thesiclab/trailcam-tui/text/width";
import type { TspItemProps, TspListProps, TspTextProps } from "@thesiclab/trailcam-wire";
import type { TspSpan } from "@thesiclab/trailcam-wire";
import {
	answerHit,
	answerKey,
	askRoom,
	askRows,
	bindingGlyph,
	boxRows,
	keyLabels,
	plainText,
	propsOf,
	selectNavGlyphs,
	termOf,
	wrapLine,
} from "./common";
import "./ask-column";
import { isLabTheme } from "../../scene/lab";
import { findNode } from "../../node-tree";
import { appApproveKeys } from "../../../config/keybindings/matchers";
import { expandKeyLabel } from "../../keys/hints";

const DETAIL_ROWS = 8;
const CHANGES = "See the changes";
/** Rows of the reason that stay in view while the call above it scrolls. */
const REASON_ROWS = 3;

/** The call's rows as the lab's card last painted them, which its paging goes by; `total` is 0 in the box. */
export interface ApprovalWindow {
	size: number;
	total: number;
}

interface ApprovalTerm {
	readonly actionLabel?: string;
	readonly dismissible?: boolean;
	readonly title: string;
	readonly drafting: boolean;
	readonly draftHost: boolean;
	/** Only a click, the approve keys and cancel answer; Enter never sends the draft. */
	readonly strict: boolean;
	readonly expandable: boolean;
	readonly expanded: boolean;
	readonly offset: number;
	/** The whole call and the reasons for it, for the lab's card. */
	readonly call: readonly (readonly TspSpan[])[];
	readonly reasons: readonly (readonly TspSpan[])[];
	readonly window: ApprovalWindow;
	readonly screenRows: number;
	/** The approve keys answer; before that they are grey. */
	readonly armed: boolean;
	/** The deny key answers. */
	readonly ready: boolean;
	/** The link to the changed files shows. */
	readonly changes: boolean;
}

defineRolePainter("col", "omp.approval", (node, cx): Block => {
	const theme = cx.theme;
	if (cx.width < 8) return EMPTY_BLOCK;
	const inner = cx.width - 4;
	const term = termOf<ApprovalTerm>(node);
	if (isLabTheme(theme)) return paintCard(node, cx, term);
	if (term.window) term.window.total = 0;
	const details = findNode(node, child => child.key() === "details");
	const entries = (details?.children() ?? []).map((line: UiNode) => {
		const props = propsOf<TspTextProps>(line);
		const text = props.spans ? styledText(theme, props.spans) : theme.fg("accent", props.text ?? "");
		return { text, wraps: props.truncate === undefined };
	});
	// Whole details (no truncation) wrap: they scroll by row.
	const layout = (width: number) => entries.flatMap(entry => (entry.wraps ? wrap(entry.text, width) : [entry.text]));
	let lines = layout(inner);
	if (lines.length > DETAIL_ROWS) lines = layout(inner - 1);
	const content: string[] = [];
	if (lines.length === 0) content.push("");
	else if (lines.length <= DETAIL_ROWS)
		for (const line of lines) content.push(truncate(line, inner, theme.symbols.ellipsis));
	else {
		const start = Math.max(0, Math.min(term.offset ?? 0, lines.length - DETAIL_ROWS));
		const thumb = Math.max(1, Math.floor((DETAIL_ROWS * DETAIL_ROWS) / lines.length));
		const at = Math.round((start / (lines.length - DETAIL_ROWS)) * (DETAIL_ROWS - thumb));
		lines.slice(start, start + DETAIL_ROWS).forEach((line, i) => {
			const bar = i >= at && i < at + thumb ? theme.fg("accent", "█") : theme.fg("muted", "│");
			content.push(`${padTo(truncate(line, inner - 1, theme.symbols.ellipsis), inner - 1)}${bar}`);
		});
	}
	const choices = findNode(node, child => child.key() === "choices");
	const selected = choices ? propsOf<TspListProps>(choices).selected : undefined;
	for (const choice of choices?.children() ?? []) {
		const props = propsOf<TspItemProps & { tone?: string }>(choice);
		let label = plainText(props.label);
		const id = choice.key();
		if (id === "deny" && term.drafting && !term.strict) label = "Deny and send message";
		if (id === selected)
			content.push(
				theme.style(
					"strong",
					theme.fg(props.tone === "error" ? "error" : "accent", `${theme.symbols.symbol("nav.cursor")} ${label}`),
				),
			);
		else content.push(`  ${label}`);
	}
	const approve = `${keyLabels(theme, appApproveKeys())} ${term.actionLabel?.toLowerCase() ?? "approve"}`;
	const deny = `${bindingGlyph("tui.select.cancel", "escape", theme)} ${term.dismissible ? "leave pending" : "deny"}`;
	// Strict: Enter and the arrows answer nothing, so only the approve and deny keys are hinted.
	const hints = term.strict
		? [approve, deny]
		: term.drafting
			? [`${bindingGlyph("tui.input.submit", "enter", theme)} deny and send`, approve, deny]
			: [
					`${selectNavGlyphs(theme)} choose`,
					`${bindingGlyph("tui.select.confirm", "enter", theme)} select`,
					approve,
					deny,
				];
	if (term.dismissible) hints.push(`Tab draft · ${bindingGlyph("app.thinking.cycle", "shift+tab", theme)} review`);
	if (term.expandable) hints.push(`${expandKeyLabel(theme)} ${term.expanded ? "less" : "details"}`);
	// A draft holds the keys: no scrolling, and typing already steers.
	if (!term.drafting) {
		if (lines.length > DETAIL_ROWS)
			hints.push(
				`${bindingGlyph("tui.select.pageUp", "pageUp", theme)}/${bindingGlyph("tui.select.pageDown", "pageDown", theme)} scroll`,
			);
		if (term.draftHost && !term.strict) hints.push("type to deny and steer");
	}
	const box = theme.symbols.box;
	const rows = boxRows(
		theme,
		term.title ?? "",
		[...content, "\u0000", truncate(theme.fg("dim", hints.join(" · ")), inner, theme.symbols.ellipsis)],
		cx.width,
	);
	const ruleAt = rows.findIndex(row => row.includes("\u0000"));
	rows[ruleAt] = theme.fg("border", `${box.teeRight}${box.horizontal.repeat(cx.width - 2)}${box.teeLeft}`);
	return { rows };
});

function paintCard(node: UiNode, cx: PaintContext, term: Partial<ApprovalTerm>): Block {
	const { theme, width } = cx;
	const inner = width - 4;
	const screenRows = term.screenRows ?? 40;
	const height = askRoom(screenRows, cx.height);
	const layout = (lines: ApprovalTerm["call"] = []): string[] =>
		lines.flatMap(spans => wrapLine(theme, styledText(theme, spans), inner, plainText(spans)));
	const head = wrap(theme.style("strong", term.title ?? ""), inner);
	const lines = layout(term.call);
	let reasons = layout(term.reasons);

	const focused = cx.focused(node);
	const approveKeys = keyLabels(theme, appApproveKeys());
	const denyKey = bindingGlyph("tui.select.cancel", "escape", theme);
	const keyWidth = Math.max(visibleWidth(approveKeys), visibleWidth(denyKey)) + 2;
	const choices = findNode(node, child => child.key() === "choices");
	const selected = choices ? propsOf<TspListProps>(choices).selected : undefined;
	let chosen = 0;
	const blocks = (choices?.children() ?? []).map((choice, index) => {
		const props = propsOf<TspItemProps & { tone?: string }>(choice);
		const id = choice.key();
		const label = id === "deny" && term.drafting && !term.strict ? "Deny and send message" : plainText(props.label);
		const on = id === selected;
		if (on) chosen = index;
		const key =
			id === "once"
				? answerKey(theme, approveKeys, focused && term.armed === true)
				: id === "deny" && !term.dismissible
					? answerKey(theme, denyKey, focused && term.ready === true)
					: "";
		const cursor = on ? theme.fg("accent", theme.symbols.symbol("nav.cursor")) : " ";
		const text = on ? theme.style("strong", theme.fg(props.tone === "error" ? "error" : "accent", label)) : label;
		const rows = wrap(text, Math.max(1, inner - keyWidth - 4)).map(
			(row, i) => `${i ? " " : cursor} ${padTo(i ? "" : key, keyWidth)}  ${row}`,
		);
		return { act: `choose:${id}`, rows };
	});
	if (term.changes) {
		const link = theme.fg("accent", theme.style("underline", CHANGES));
		blocks.push({ act: "changes", rows: [`${" ".repeat(keyWidth + 4)}${link}`] });
	}
	const answers = blocks.flatMap(block => block.rows);

	// The choices carry their own keys; the rest is said here.
	const hints: string[] = [];
	if (term.drafting && !term.strict)
		hints.push(`${bindingGlyph("tui.input.submit", "enter", theme)} takes the marked answer`);
	else if (!term.strict)
		hints.push(`${selectNavGlyphs(theme)} choose`, `${bindingGlyph("tui.select.confirm", "enter", theme)} select`);
	if (term.dismissible)
		hints.push(
			`${denyKey} leave pending`,
			`Tab draft · ${bindingGlyph("app.thinking.cycle", "shift+tab", theme)} review`,
		);
	if (!term.drafting && term.draftHost && !term.strict) hints.push("type to deny and steer");
	let help = hints.length > 0 ? wrap(theme.fg("dim", hints.join(" · ")), inner) : [];

	// Where rows are short the air goes first, then the hints; the reason then scrolls with the call.
	const fixed = 1 + head.length + answers.length;
	const gap = cx.height === undefined && screenRows >= 34 ? [""] : [];
	if (height - fixed - help.length - reasons.length < 3) help = [];
	if (reasons.length > REASON_ROWS || height - fixed - reasons.length < 3) {
		lines.push(...reasons);
		reasons = [];
	}
	const limit = Math.min(
		Math.max(4, Math.floor(screenRows / 3)),
		height - fixed - 3 * gap.length - help.length - reasons.length,
	);
	const size = lines.length <= limit ? lines.length : Math.max(0, limit - 1);
	const start = Math.max(0, Math.min(term.offset ?? 0, lines.length - size));
	if (term.window) Object.assign(term.window, { size, total: lines.length });
	const shown = lines.slice(start, start + size);
	if (size < lines.length) {
		const below = lines.length - start - size;
		const more = expandKeyLabel(theme);
		const said = [
			...(below > 0 ? [`↓ ${below} more ${below === 1 ? "row" : "rows"}`] : []),
			...(start > 0 ? [`↑ ${start} above`] : []),
			...(size > 0 ? [`${more} ${below > 0 ? "shows the next" : "goes back"}`] : ["make the window taller"]),
		];
		shown.push(truncate(theme.fg("warning", said.join(" · ")), inner, theme.symbols.ellipsis));
	}
	const rows = askRows(
		theme,
		"",
		[...head, ...gap, ...shown, ...reasons, ...gap, ...answers, ...(help.length > 0 ? gap : []), ...help],
		width,
		"!",
	);
	if (rows.length <= height) {
		let at = 1 + head.length + 2 * gap.length + shown.length + reasons.length;
		const hits: Hit[] = [];
		for (const block of blocks) {
			hits.push(answerHit(node, block.act, at, block.rows.length, width));
			at += block.rows.length;
		}
		return { rows, hits, fittable: true };
	}
	// Not even that fits: what is asked, how much of it is hidden, and the answer Enter takes.
	const own = blocks[chosen];
	const tight = askRows(theme, "", [head[0] ?? "", shown.at(-1) ?? "", own?.rows[0] ?? ""], width, "!");
	return {
		rows: tight.slice(1, 1 + height),
		...(own && height > 2 ? { hits: [answerHit(node, own.act, 2, 1, width)] } : {}),
		fittable: true,
	};
}
