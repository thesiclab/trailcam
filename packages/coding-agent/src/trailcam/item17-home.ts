/** The data of the `/item17` pages and the rows of Home. Where a page is mounted is up to the caller. */
import { padTo, truncate, visibleWidth, wrap } from "@thesiclab/trailcam-tui/text/width";
import type { Theme } from "@thesiclab/trailcam-tui/theme/contract";
import { sanitizeText } from "@thesiclab/trailcam-utils";
import type { HostState } from "./item17-install";

/** Event bus channels: the page asks once when it opens, the Item 17 extension answers and sends every new reading. */
export const ITEM17_ASK = "item17:ask";
export const ITEM17_STATE = "item17:state";

/** One enrolled door. What could not be read is absent. */
export interface Item17Door {
	readonly name: string;
	/** What it reaches. */
	readonly service?: string;
	/** The tiers of its actions, loosest first. */
	readonly tiers?: readonly string[];
	/** How its one test at install went; nothing tests a door after that. */
	readonly test?: "ok" | "failed" | "not tested";
	readonly testedAt?: number;
	/** Who its key acts as. */
	readonly account?: string;
	/** What it may do. Without a tier, how that is approved could not be read. */
	readonly actions?: readonly { readonly id: string; readonly what: string; readonly tier?: string }[];
}

/** One thing that starts a job, or its helper `part`. `at` is a systemd calendar time or a time span. */
export interface Item17Run {
	readonly kind: "calendar" | "every" | "boot" | "queue" | "file" | "always";
	readonly at?: string;
	readonly part?: string;
}

/** One installed job, as its job file says. What could not be read is absent. */
export interface Item17Job {
	readonly name: string;
	/** What it does; empty when its file does not say. */
	readonly what?: string;
	readonly runs?: readonly Item17Run[];
	/** Installed with its schedule off. */
	readonly off?: boolean;
	readonly doors?: readonly string[];
}

/** One request that waits for the user. */
export interface Item17Request {
	readonly who: string;
	readonly operation: string;
	readonly tier: string;
}

/** What the Item 17 extension reads. A value it could not read is absent, never closed, off or zero. Times are in ms. */
export interface Item17State {
	/** The approval service's last answer. */
	readonly approvals?: {
		readonly windowUntil: number | null;
		readonly windowOpened?: number;
		readonly waiting: readonly Item17Request[];
	};
	/** The requests of this session that were answered or ran out, newest first. */
	readonly decided?: readonly {
		readonly at: number;
		readonly operation: string;
		readonly word: "approved" | "refused" | "expired";
	}[];
	readonly sas?: { readonly on: false } | { readonly on: true; readonly until: number };
	readonly doors?: readonly Item17Door[];
	readonly jobs?: readonly Item17Job[];
}

/** The extension's readings or, without them, what this computer says about Item 17. */
export type Item17Home =
	| { readonly state: Item17State }
	| { readonly state?: undefined; readonly host: HostState | "outdated" | "checking" | "unknown" | undefined };

/** Facts and their commands stay close together on a wide terminal. */
const MAX_WIDTH = 76;
const LABEL = 10;

/** Door and job files are text from outside: one row, no control characters. */
export const plain = (text: string | undefined): string => sanitizeText(text ?? "unknown").replace(/\s+/g, " ");

export const clock = (ms: number): string => new Date(ms).toTimeString().slice(0, 5);

function heading(home: Item17Home): { word: string; symbol: string; color: string; note?: string } {
	if (home.state) {
		if (home.state.approvals) return { word: "running", symbol: "status.enabled", color: "success" };
		return {
			word: "unknown",
			symbol: "status.warning",
			color: "warning",
			note: "No answer from the approval service.",
		};
	}
	switch (home.host) {
		case "checking":
			return {
				word: "checking",
				symbol: "status.running",
				color: "muted",
				note: "Looking for Item 17 on this computer.",
			};
		case "unknown":
			return {
				word: "unknown",
				symbol: "status.warning",
				color: "warning",
				note: "The item17 command on this computer gave no answer.",
			};
		case "outdated":
			return {
				word: "unknown",
				symbol: "status.warning",
				color: "warning",
				note: "The Item 17 extension in this session is from another release. Copy the one from this release and trust it.",
			};
		case "installed":
			return {
				word: "installed, not connected",
				symbol: "status.warning",
				color: "warning",
				note: "This session runs without the Item 17 extension, so the window, Sas Mode and requests are unknown.",
			};
		case "incomplete":
			return {
				word: "partly installed",
				symbol: "status.warning",
				color: "warning",
				note: "To finish, run in a terminal: trailcam item17 install",
			};
		default:
			return {
				word: home.host === "absent" ? "not installed" : "not found",
				symbol: "status.shadowed",
				color: "muted",
				note: "To install it, run in a terminal: trailcam item17 install",
			};
	}
}

/** The rows of a page `width` wide. Every page starts with its title, the state of Item 17 and how to leave. */
export function item17Sheet(home: Item17Home, title: string, leave: string, width: number, theme: Theme) {
	const inner = Math.max(1, Math.min(width - 2, MAX_WIDTH));
	const muted = (text: string): string => theme.fg("muted", text);
	const rows: string[] = [];
	const add = (text: string): void => void rows.push(` ${truncate(text, inner)}`);
	/** `command` ends the row, or takes the next one when it does not fit. */
	const line = (text: string, command = "", indent = 0): void => {
		const gap = inner - visibleWidth(text) - visibleWidth(command);
		if (command && gap >= 2) return add(`${text}${" ".repeat(gap)}${muted(command)}`);
		add(text);
		if (command) add(`${" ".repeat(indent)}${muted(command)}`);
	};
	const { word, symbol, color, note } = heading(home);
	line(`${theme.style("strong", title)}  ${theme.fg(color, `${theme.symbols.symbol(symbol)} ${word}`)}`, leave);
	if (note) for (const row of wrap(muted(note), inner)) add(row);
	return { rows, inner, muted, add, line };
}

/** The page at `width`, in at most `height` rows while that leaves room for one waiting request. */
export function item17HomeRows(
	home: Item17Home,
	width: number,
	height: number,
	theme: Theme,
	now = Date.now(),
	/** What ends the first row, and the rows of the doors and the jobs. */
	{ leave, toDoors, toJobs } = { leave: "/item17 closes", toDoors: "/item17 doors", toJobs: "/item17 jobs" },
): string[] {
	const { rows, inner, muted, add, line } = item17Sheet(home, "Item 17", leave, width, theme);
	const fact = (label: string, value: string, color: string, command?: string): void =>
		line(padTo(muted(label), LABEL) + theme.fg(color, value), command, LABEL);

	/** How many there are, and how many of those are only a name because their file cannot be read. */
	const count = (label: string, all: readonly unknown[] | undefined, unread: number, command: string): void =>
		fact(
			label,
			all ? `${all.length}${unread ? `, ${unread} cannot be read` : ""}` : "unknown",
			all ? "text" : "muted",
			command,
		);

	if (home.state) {
		const { approvals, sas, doors, jobs } = home.state;
		rows.push("");
		if (!approvals) fact("Window", "unknown", "muted");
		else if (approvals.windowUntil !== null && approvals.windowUntil > now)
			fact("Window", `open until ${clock(approvals.windowUntil)}`, "success");
		else fact("Window", "closed", "text", "/window");
		// A lease past its end is not a reading of what holds now.
		if (!sas || (sas.on && sas.until <= now)) fact("Sas Mode", "unknown", "muted");
		else if (sas.on) fact("Sas Mode", `on until ${clock(sas.until)}`, "warning", "/sas renew · /sas off");
		else fact("Sas Mode", "off", "text", "/sas on");
		count("Doors", doors, doors?.filter(door => door.service === undefined).length ?? 0, toDoors);
		count("Jobs", jobs, jobs?.filter(job => job.runs === undefined).length ?? 0, toJobs);
		const waiting = approvals?.waiting;
		if (!waiting) fact("Waiting", "unknown", "muted");
		else if (!waiting.length) fact("Waiting", "nothing", "text");
		else {
			fact("Waiting", `${waiting.length} for you`, "warning", "/approvals");
			const room = Math.max(1, height - rows.length);
			const shown = waiting.length > room ? Math.max(1, room - 1) : waiting.length;
			for (const { who, operation, tier } of waiting.slice(0, shown)) {
				const by = `${who} · ${tier}`;
				const space = Math.max(Math.floor(inner / 2), inner - visibleWidth(by) - 4);
				add(`  ${truncate(operation, space)}  ${muted(by)}`);
			}
			if (shown < waiting.length) add(muted(`  and ${waiting.length - shown} more`));
		}
	}
	return rows;
}
