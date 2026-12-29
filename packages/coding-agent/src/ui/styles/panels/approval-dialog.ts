/**
 * The approval prompt in the terminal: the call, its detail lines whole (wrapped, a marked row for each part that
 * does not fit), the choices (`❯` and the choice's tone on the selected one) and the dim key hints. It stands in a
 * box, or in the lab's colors between two rules with the answer keys on amber.
 */
import type { UiNode } from "@thesiclab/trailcam-tui";
import { type Block, defineRolePainter, EMPTY_BLOCK } from "@thesiclab/trailcam-tui/term/paint";
import { styledText } from "@thesiclab/trailcam-tui/term/painters/layout";
import { bgSgr, fgSgr } from "@thesiclab/trailcam-tui/theme/color";
import { padTo, visibleWidth, wrap } from "@thesiclab/trailcam-tui/text/width";
import type { TspItemProps, TspListProps, TspTextProps } from "@thesiclab/trailcam-wire";
import { askRows, bindingGlyph, keyLabels, plainText, propsOf, selectNavGlyphs, termOf, wrapLine } from "./common";
import { findNode } from "../../node-tree";
import { AMBER, isLabTheme, ON_AMBER } from "../../scene/lab";
import { appApproveKeys } from "../../../config/keybindings/matchers";
import { expandKeyLabel } from "../../keys/hints";

/** Most detail rows shown before the user asks for more. */
const DETAIL_ROWS = 8;
/** Rows of the screen that opened details leave to the rest. */
const OTHER_ROWS = 22;

/** The detail rows as last painted, which paging goes by: how they wrap depends on the width. */
export interface ApprovalWindow {
	/** Rows shown at once. */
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
	/** The shown details are a summary: the whole prompt says more. */
	readonly summary: boolean;
	readonly expanded: boolean;
	readonly offset: number;
	readonly window: ApprovalWindow;
	readonly screenRows: number;
}

defineRolePainter("col", "omp.approval", (node, cx): Block => {
	const theme = cx.theme;
	if (cx.width < 8 || cx.height === 0) return EMPTY_BLOCK;
	const inner = cx.width - 4;
	const lab = isLabTheme(theme);
	const term = termOf<ApprovalTerm>(node);
	const screenRows = term.screenRows ?? 40;
	const warn = (text: string): string => theme.fg("warning", text);

	// The box has the title on its edge while it fits there; a longer one is never cut.
	const title = term.title ?? "";
	const onEdge = !lab && visibleWidth(title) + 2 <= inner;
	const head = onEdge
		? []
		: wrap(theme.style("strong", title), Math.max(1, inner - 2)).map((row, i) => `${i ? " " : warn("!")} ${row}`);

	const details = findNode(node, child => child.key() === "details");
	const lines = (details?.children() ?? []).flatMap((line: UiNode) => {
		const props = propsOf<TspTextProps>(line);
		const plain = plainText(props.spans ?? props.text);
		const styled = props.spans ? styledText(theme, props.spans) : theme.fg(lab ? "text" : "accent", plain);
		return wrapLine(theme, styled, inner, plain);
	});

	const choices = findNode(node, child => child.key() === "choices");
	const selected = choices ? propsOf<TspListProps>(choices).selected : undefined;
	const approveKeys = keyLabels(theme, appApproveKeys());
	const denyKey = bindingGlyph("tui.select.cancel", "escape", theme);
	const chipOf = (id: string | undefined): string =>
		id === "once" ? approveKeys : id === "deny" && !term.dismissible ? denyKey : "";
	const chipWidth = Math.max(visibleWidth(approveKeys), visibleWidth(denyKey)) + 2;
	let chosen = 0;
	const answers = (choices?.children() ?? []).flatMap((choice, index) => {
		const props = propsOf<TspItemProps & { tone?: string }>(choice);
		const id = choice.key();
		const label =
			id === "deny" && term.drafting && !term.strict ? "Deny and send message" : plainText(props.label);
		const on = id === selected;
		if (on) chosen = index;
		const text = on ? theme.style("strong", theme.fg(props.tone === "error" ? "error" : "accent", label)) : label;
		const cursor = on ? theme.fg("accent", theme.symbols.symbol("nav.cursor")) : " ";
		if (!lab) return wrap(text, Math.max(1, inner - 2)).map((row, i) => `${i ? " " : cursor} ${row}`);
		const keys = chipOf(id);
		const chip = keys
			? `${bgSgr(AMBER, theme.depth)}${fgSgr(ON_AMBER, theme.depth)}${theme.style("strong", ` ${keys} `)}\x1b[39;49m`
			: "";
		return wrap(text, Math.max(1, inner - chipWidth - 4)).map(
			(row, i) => `${i ? " " : cursor} ${padTo(i ? "" : chip, chipWidth)}  ${row}`,
		);
	});

	const approve = `${approveKeys} ${term.actionLabel?.toLowerCase() ?? "approve"}`;
	const deny = `${denyKey} ${term.dismissible ? "leave pending" : "deny"}`;
	// The lab's choices carry their keys themselves.
	const keys = lab && !term.dismissible ? [] : [approve, deny];
	// Strict: Enter and the arrows answer nothing, so only the approve and deny keys are hinted.
	const hints = term.strict
		? keys
		: term.drafting
			? [`${bindingGlyph("tui.input.submit", "enter", theme)} deny and send`, ...keys]
			: [
					`${selectNavGlyphs(theme)} choose`,
					`${bindingGlyph("tui.select.confirm", "enter", theme)} select`,
					...keys,
				];
	if (term.dismissible) hints.push(`Tab draft · ${bindingGlyph("app.thinking.cycle", "shift+tab", theme)} review`);
	// A draft holds the keys: typing already steers.
	if (!term.drafting && term.draftHost && !term.strict) hints.push("type to deny and steer");
	let help = wrap(theme.fg("dim", hints.join(" · ")), inner);

	// Two rows are the edges. Where rows are short the hints go first, then the details down to one row with its sign.
	const room = (cx.height ?? Number.POSITIVE_INFINITY) - 2 - head.length - answers.length;
	if (room - help.length < 2) help = [];
	const share = Math.min(DETAIL_ROWS, Math.max(4, Math.floor(screenRows / 4) - 1));
	const limit = Math.max(1, Math.min(term.expanded ? Math.max(share, screenRows - OTHER_ROWS) : share, room - help.length));
	const signed = lines.length > limit || term.summary === true;
	const size = signed ? Math.max(1, Math.min(lines.length, limit - 1)) : lines.length;
	const start = Math.max(0, Math.min(term.offset ?? 0, lines.length - size));
	if (term.window) Object.assign(term.window, { size, total: lines.length });
	const shown = lines.slice(start, start + size);
	if (signed) {
		const below = lines.length - start - size;
		const more = expandKeyLabel(theme);
		const page = term.drafting
			? ""
			: ` · ${bindingGlyph("tui.select.pageUp", "pageUp", theme)}/${bindingGlyph("tui.select.pageDown", "pageDown", theme)} scroll`;
		const sign =
			below > 0
				? `↓ ${below} more ${below === 1 ? "row" : "rows"} · ${more} show${page}`
				: term.summary
					? `This is a summary · ${more} shows all of it`
					: `↑ ${start} ${start === 1 ? "row" : "rows"} above · ${more} back${page}`;
		shown.push(...wrap(warn(sign), inner).slice(0, 1));
	}

	const airy = lab && cx.height === undefined && screenRows >= 40 ? [""] : [];
	const content = [...head, ...shown, ...airy, ...answers, ...airy, ...help];
	const rows = askRows(theme, onEdge ? title : "", content, cx.width);
	if (cx.height === undefined || rows.length <= cx.height) return { rows, fittable: true };
	// Not even that fits: what is asked and the choice Enter takes come first.
	const tight = [...head.slice(0, 1), answers[chosen] ?? "", ...shown.slice(-1)].map(row => `  ${row}`);
	return { rows: (onEdge ? [`  ${title}`, ...tight] : tight).slice(0, cx.height), fittable: true };
});
