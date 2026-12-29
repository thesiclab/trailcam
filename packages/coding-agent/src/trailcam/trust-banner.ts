import type { ExtensionAPI, ExtensionContext, ExtensionUIContext } from "@thesiclab/trailcam-coding-agent";
import { sanitizeText } from "@thesiclab/trailcam-utils/sanitize-text";
import { quotePosixArgument } from "../utils/shell-quote";
import * as fs from "node:fs";
import { errorMessage } from "@thesiclab/trailcam-utils/type-guards";
import { getAgentDir } from "@thesiclab/trailcam-utils/dirs";
import { askApproval } from "./hooks/ask";
import { whyLines } from "./hooks/change-reason";
import { approve, displayPath, fingerprint } from "./trust-store";

export type SkippedSource = {
	path: string;
	canonical: string | undefined;
	project: boolean;
	reason: "new" | "changed";
} & ({ sha256: string } | { error: string });

const skipped = new Map<string, SkippedSource>();
/** Skipped sources the user was not asked about yet. */
const unasked = new Set<SkippedSource>();
let asking = false;
let refreshBanner: (() => void) | undefined;
let started = false;
let hidden = false;
const limit = 5;
const widgetKey = "trailcam-untrusted";

const contentOf = (entry: SkippedSource) => ("sha256" in entry ? entry.sha256 : entry.error);

/** Returns whether a running screen took the entry; a caller must then not write to the terminal. */
export function recordSkipped(entry: SkippedSource): boolean {
	const known = skipped.get(entry.path);
	if (!known || contentOf(known) !== contentOf(entry)) {
		if (known) unasked.delete(known);
		skipped.set(entry.path, entry);
		unasked.add(entry);
		refreshBanner?.();
	}
	return refreshBanner !== undefined;
}

export function skippedThisLaunch(): readonly SkippedSource[] {
	return Array.from(skipped.values());
}

function approvalArgument(file: string, displayed: string): string {
	// Paths come from untrusted sources. A displayed path is not necessarily a safe shell argument.
	if (displayed === `"${file}"`) return /[$`!]/.test(file) ? quotePosixArgument(file) : displayed;
	// Keep escaped characters on one line, using Bash's ANSI-C quoting for the command.
	const escaped = displayed
		.slice(1, -1)
		.replace(/\\(?:u\{([a-f0-9]+)\}|.)|'/g, (part, hex: string | undefined) =>
			hex ? `\\U${hex.padStart(8, "0")}` : part === "'" ? "\\'" : part,
		);
	return `$'${escaped}'`;
}

function entryLines(entry: SkippedSource): string[] {
	const file = displayPath(entry.path);
	const reason = entry.reason === "changed" ? "changed since you approved it" : "not approved yet";
	return [
		`🫈 Not loaded: ${file}  (${reason})`,
		"sha256" in entry
			? `   SHA-256 now: ${entry.sha256}`
			: `   Cannot fingerprint: ${sanitizeText(entry.error).replace(/[\t\n]+/g, " ")}`,
		`   Approve: trailcam trust${entry.project ? " --project" : ""} ${approvalArgument(entry.path, file)}`,
	];
}

export function bannerLines(entries: readonly SkippedSource[]): string[] {
	if (!entries.length) return [];
	const lines = entries.slice(0, limit).flatMap(entryLines);
	if (entries.length > limit) lines.push(`…and ${entries.length - limit} more: /untrusted`);
	lines.push("   Then restart Trailcam. Dismiss with /untrusted hide.");
	return lines;
}

function showBanner(ui: ExtensionUIContext): void {
	if (!skipped.size) return ui.setWidget(widgetKey, undefined);
	const lines = bannerLines(skippedThisLaunch());
	// Plain string widgets are limited to ten lines; preserve all five entries and their remediation.
	ui.setWidget(
		widgetKey,
		(_host, theme) => ({
			render: width =>
				lines.flatMap(line =>
					Bun.wrapAnsi(line, width, { hard: true, trim: false })
						.split("\n")
						.map(row => theme.fg("warning", row)),
				),
		}),
		{ placement: "aboveEditor" },
	);
}

/** Ask about each skipped source once. What the user does not approve stays in the banner. */
async function askAboutSkipped(ui: ExtensionUIContext, agentDir: string, refresh: () => void): Promise<void> {
	if (asking) return;
	asking = true;
	try {
		for (const entry of unasked) {
			unasked.delete(entry);
			const { path: file, canonical, project, reason } = entry;
			if (!canonical || !("sha256" in entry) || !fs.existsSync(canonical)) continue;
			try {
				const print = fingerprint(canonical);
				// Changed since it was skipped: the next load reports it as it is then.
				if (print.sha256 !== entry.sha256) continue;
				const title = [
					`${reason === "new" ? "New" : "Changed"} extension, tool, tool-server or settings file`,
					...whyLines(agentDir, [{ path: canonical, sha256: print.sha256 }]),
					`File: ${displayPath(file)}`,
					"Approve it only if you know what it does. It loads after you restart Trailcam.",
				].join("\n");
				if (!(await askApproval(ui, title))) continue;
				await approve(process.cwd(), [{ path: canonical, ...print, ...(project && { project }) }]);
				if (skipped.get(file) === entry) skipped.delete(file);
				ui.notify(`Approved ${displayPath(file)}. Restart Trailcam to load it.`, "info");
				refresh();
			} catch (error) {
				ui.notify(`Could not approve ${displayPath(file)}: ${errorMessage(error)}`, "error");
			}
		}
	} finally {
		asking = false;
	}
}

export function untrusted(pi: ExtensionAPI, agentDir = getAgentDir()): void {
	let ui: ExtensionUIContext | undefined;
	const refresh = (): void => {
		if (!ui) return;
		if (!hidden && skipped.size) showBanner(ui);
		void askAboutSkipped(ui, agentDir, () => ui && !hidden && showBanner(ui));
	};
	const bind = (ctx: ExtensionContext): boolean => {
		if (!ctx.hasUI || ctx.mode !== "tui") return false;
		ui = ctx.ui;
		refreshBanner = refresh;
		return true;
	};
	pi.on("session_start", (_event, ctx) => {
		if (!bind(ctx) || started) return;
		started = true;
		refresh();
	});
	// The host clears widgets on a conversation change. Keep the existing launch banner, if not dismissed.
	pi.on("session_switch", (_event, ctx) => {
		if (started && bind(ctx)) refresh();
	});
	pi.on("session_shutdown", () => {
		if (refreshBanner === refresh) refreshBanner = undefined;
		ui = undefined;
	});
	pi.registerCommand("untrusted", {
		description: "Show what trust skipped this launch; /untrusted hide dismisses the banner",
		icon: "trailcam",
		handler: async (args, ctx) => {
			if (!bind(ctx)) return;
			switch (args.trim()) {
				case "hide":
					hidden = true;
					ctx.ui.setWidget(widgetKey, undefined);
					break;
				case "":
					hidden = false;
					if (!skipped.size) return ctx.ui.notify("Nothing was skipped this launch.", "info");
					refresh();
					for (const entry of skippedThisLaunch().slice(limit)) {
						for (const line of entryLines(entry)) ctx.ui.notify(line, "warning");
					}
					break;
				default:
					ctx.ui.notify("Usage: /untrusted [hide]", "warning");
			}
		},
	});
}
