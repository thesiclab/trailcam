/** Skill invocations (`card` `omp.skill`): a callout box or an inline chip in the user bubble, the skill prompt when expanded. */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { type CopyRow, placeCopyRows } from "@oh-my-pi/pi-tui/text/copy-rows";
import { wrap } from "@oh-my-pi/pi-tui/text/width";
import type { RichTextTermChip } from "../../../atoms";
import { fillRow, termOf } from "./fill";
import { fileLink } from "../tools/file-common";
import { bubbleMarkdown, glowKeywords } from "./user";
import type { GlowingKeyword } from "../../composer/magic-keywords";

interface SkillTerm {
	label: string;
	/** The skill's SKILL.md: the pill links to it. */
	path?: string;
	lines?: string;
	leading: boolean;
	draft: string;
	chips: readonly RichTextTermChip[];
	prompt: string;
	promptChips?: readonly RichTextTermChip[];
	expanded: boolean;
	/** Magic keywords that glow in the draft. */
	keywords?: readonly GlowingKeyword[];
}

const BG = "userMessageBg";

function paintSkill(node: UiNode, cx: PaintContext): Block {
	const theme = cx.theme;
	const term = termOf<SkillTerm>(node);
	const width = cx.width;
	const boxWidth = Math.max(1, width - 1);
	const inner = Math.max(1, boxWidth - 2);
	const pill = fileLink(
		cx,
		theme.bg("customMessageBg", theme.fg("customMessageLabel", `\x1b[1m${term.label ?? ""}\x1b[22m`)),
		term.path,
		1,
	);
	const header = term.lines ? `${pill}  ${theme.fg("muted", term.lines)}` : pill;
<<<<<<< 8dc8fde6d6953f47df7e4a7ca5c5fa20f0b31683
	const rows: string[] = [];
	let copyRows: (CopyRow | undefined)[] | undefined;
	const markdown = (text: string, chips: readonly RichTextTermChip[] | undefined, rail?: string): void => {
		const block = bubbleMarkdown(theme, text, rail === undefined ? width : inner, {
			chips,
			hyperlinks: cx.hyperlinks,
			padding: rail === undefined ? 1 : 0,
		});
		if (block.copyRows) placeCopyRows((copyRows ??= []), block.copyRows, rows.length, rail === undefined ? 0 : 2);
		for (const row of block.rows)
			rows.push(
				rail === undefined ? fillRow(theme, BG, row, width) : rail + fillRow(theme, BG, ` ${row}`, boxWidth),
			);
	};
	if (!term.leading && term.draft) markdown(term.draft, term.chips);
	if (term.leading || term.expanded) {
		const rail = theme.bg(BG, theme.fg("customMessageLabel", theme.symbols.symbol("skill.rail")));
		const line = (text = ""): void => {
			rows.push(rail + fillRow(theme, BG, text ? ` ${text}` : "", boxWidth));
		};
		line();
		for (const title of wrap(header, inner)) line(title);
		if (term.leading && term.draft) {
			line();
			markdown(term.draft, term.chips, rail);
		}
		if (term.expanded && term.prompt) {
			line();
			line(theme.fg("muted", "prompt"));
			line();
			markdown(term.prompt, term.promptChips, rail);
		}
		line();
	}
	return { rows, copyRows };
=======
	const content: string[] = [...wrap(header, inner)];
	const paintProse = term.draft ? glowKeywords(cx, term.draft, term.keywords ?? [], term.chips ?? []) : undefined;
	if (term.leading && term.draft)
		content.push(
			"",
			...bubbleMarkdown(theme, term.draft, inner, { chips: term.chips, paintProse, hyperlinks: cx.hyperlinks }),
		);
	if (term.expanded && term.prompt) {
		const rows = bubbleMarkdown(theme, term.prompt, inner, { chips: term.promptChips, hyperlinks: cx.hyperlinks });
		content.push("", theme.fg("muted", "prompt"), "", ...rows);
	}
	const rail = theme.bg(BG, theme.fg("customMessageLabel", theme.symbols.symbol("skill.rail")));
	const callout = ["", ...content, ""].map(row => rail + fillRow(theme, BG, row === "" ? "" : ` ${row}`, boxWidth));
	if (term.leading) return { rows: callout };
	const bubble = term.draft
		? bubbleMarkdown(theme, term.draft, width, {
				chips: term.chips,
				paintProse,
				padding: 1,
				hyperlinks: cx.hyperlinks,
			}).map(row => fillRow(theme, BG, row, width))
		: [];
	return { rows: term.expanded ? [...bubble, ...callout] : bubble };
>>>>>>> 5ab17fa19e9128932c8cf8a923704e82870fd913
}

defineRolePainter("card", "omp.skill", paintSkill);
