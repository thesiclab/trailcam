import type { ExtensionAPI, ExtensionContext, ExtensionUIContext } from "@oh-my-pi/pi-coding-agent";
import { sanitizeText } from "@oh-my-pi/pi-utils/sanitize-text";
import { quotePosixArgument } from "../utils/shell-quote";
import { displayPath } from "./trust-store";

export type SkippedSource = {
	path: string;
	canonical: string | undefined;
	project: boolean;
	reason: "new" | "changed";
} & ({ sha256: string } | { error: string });

const skipped = new Map<string, SkippedSource>();
let refreshBanner: (() => void) | undefined;
let started = false;
let hidden = false;
const limit = 5;
const widgetKey = "trailcam-untrusted";

/** Returns whether a running screen took the entry; a caller must then not write to the terminal. */
export function recordSkipped(entry: SkippedSource): boolean {
	if (!skipped.has(entry.path)) {
		skipped.set(entry.path, entry);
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
	if (!skipped.size) return;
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

export function untrusted(pi: ExtensionAPI): void {
	let ui: ExtensionUIContext | undefined;
	const refresh = (): void => {
		if (ui && !hidden) showBanner(ui);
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
