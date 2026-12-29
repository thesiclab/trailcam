/**
 * The SiC Lab's colors for everything under the photo, from thesiclab.ai. The page is real black in
 * the dark theme. The accent is for small things; amber means "needs you" and nothing else.
 */
import type { Theme } from "@thesiclab/trailcam-tui/theme/contract";
import { ResolvedTheme } from "@thesiclab/trailcam-tui/theme/theme";

export interface Lab {
	readonly page: string;
	readonly ink: string;
	readonly muted: string;
	/** Rules between parts. */
	readonly line: string;
	/** Behind a key. */
	readonly faint: string;
	readonly accent: string;
	/** Added, passed. */
	readonly good: string;
	/** Removed, failed. */
	readonly bad: string;
}

/** Fill of whatever needs the user, and the text on it: the same in both themes. */
export const AMBER = "#f0b13c";
export const ON_AMBER = "#1d1503";

const DARK: Lab = {
	page: "#000000",
	ink: "#ecebe6",
	muted: "#a4a6ab",
	line: "#3a3c41",
	faint: "#303237",
	accent: "#ff8f66",
	good: "#7ccf93",
	bad: "#ff7085",
};
const LIGHT: Lab = {
	page: "#ffffff",
	ink: "#131416",
	muted: "#55585e",
	line: "#c9c9c4",
	faint: "#d6d6d1",
	accent: "#b4380e",
	good: "#1d7140",
	bad: "#b0123b",
};

export const labOf = (theme: Theme): Lab => (theme.dark ? DARK : LIGHT);

const themes = new WeakMap<Theme, Theme>();
const made = new WeakSet<Theme>();

/** Whether `theme` is one of {@link labTheme}'s: the block it paints stands on the lab's page. */
export const isLabTheme = (theme: Theme): boolean => made.has(theme);

/** `theme` with the lab's colors: what replies, diffs and the input are drawn in. */
export function labTheme(theme: Theme): Theme {
	if (!(theme instanceof ResolvedTheme)) return theme;
	let out = themes.get(theme);
	if (!out) {
		const { page, ink, muted, line, faint, accent, good, bad } = labOf(theme);
		out = theme.withColors({
			text: ink,
			muted,
			dim: muted,
			accent,
			border: line,
			borderAccent: accent,
			borderMuted: line,
			warning: theme.dark ? AMBER : "#7a5200",
			assistantMessageText: ink,
			thinkingText: muted,
			userMessageText: ink,
			customMessageText: ink,
			customMessageLabel: accent,
			toolTitle: ink,
			toolOutput: ink,
			success: good,
			error: bad,
			mdHeading: ink,
			mdLink: accent,
			mdLinkUrl: muted,
			mdCode: ink,
			mdCodeBlock: ink,
			mdCodeBlockBorder: line,
			mdQuote: muted,
			mdQuoteBorder: line,
			mdHr: line,
			mdListBullet: muted,
			toolDiffAdded: good,
			toolDiffRemoved: bad,
			toolDiffContext: muted,
			// Unchanged lines stay one quiet color, so the changed ones stand out.
			syntaxComment: muted,
			syntaxKeyword: muted,
			syntaxFunction: muted,
			syntaxVariable: muted,
			syntaxString: muted,
			syntaxNumber: muted,
			syntaxType: muted,
			syntaxOperator: muted,
			syntaxPunctuation: muted,
			selectedBg: faint,
			userMessageBg: faint,
			customMessageBg: faint,
			toolPendingBg: page,
			toolSuccessBg: page,
			toolErrorBg: page,
			statusLineBg: page,
			statusLineSep: line,
			statusLineModel: ink,
			statusLinePath: muted,
			statusLineGitClean: good,
			statusLineGitDirty: muted,
			statusLineContext: muted,
			statusLineSpend: muted,
			statusLineStaged: good,
			statusLineDirty: bad,
			statusLineUntracked: muted,
			statusLineOutput: muted,
			statusLineCost: muted,
			statusLineSubagents: accent,
		});
		themes.set(theme, out);
		made.add(out);
	}
	return out;
}
