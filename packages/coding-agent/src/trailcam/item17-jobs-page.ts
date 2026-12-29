/** The Jobs page of `/item17`. It only lists: `trailcam item17 job add` installs a job. */
import { padTo, truncate, visibleWidth, wrap } from "@thesiclab/trailcam-tui/text/width";
import type { Theme } from "@thesiclab/trailcam-tui/theme/contract";
import { type Item17Home, type Item17Job, type Item17Run, item17Sheet, plain } from "./item17-home";

const GAP = 2;

/** The common systemd calendar times in words; any other stays as the job file has it. */
function calendar(text: string): string {
	const match =
		/^(?:([A-Z][\w.,]*) )?(?:([^ :]+-[^ :]+-[^ :]+) )?([^ :]+):([^ :]+)(?::([^ :]+))?(?: ([A-Z]\S*))?$/.exec(text);
	if (!match) return text;
	const [, days, date = "*-*-*", hour = "", minute = "", second = "00", zone] = match;
	if (date !== "*-*-*" || !/^0+$/.test(second)) return text;
	const number = /^\d+$/;
	if (number.test(hour) && number.test(minute)) {
		const away = zone && zone !== Intl.DateTimeFormat().resolvedOptions().timeZone ? ` ${zone}` : "";
		return `${days?.replace("..", "-") ?? "daily"} ${hour.padStart(2, "0")}:${minute.padStart(2, "0")}${away}`;
	}
	if (hour !== "*" || days) return text;
	if (minute === "*") return "every minute";
	if (number.test(minute)) return `hourly at :${minute.padStart(2, "0")}`;
	const step = /^0+\/(\d+)$/.exec(minute)?.[1];
	return step ? `every ${step} min` : text;
}

const RUNS: Readonly<Record<Item17Run["kind"], (at: string) => string>> = {
	calendar,
	every: at => `every ${at.replace(/(\d)([a-z])/g, "$1 $2")}`,
	boot: () => "at boot",
	queue: () => "on a request",
	file: () => "on a file change",
	always: () => "always on",
};

/** When a job runs, in words. */
export function runsOf({ runs, off }: Item17Job): string[] {
	if (!runs) return ["unknown"];
	const list = runs.map(({ kind, at = "", part }) => plain(`${part ? `${part}: ` : ""}${RUNS[kind](at)}`));
	if (!list.length) list.push("no schedule");
	return off ? ["off at install", ...list] : list;
}

/** As many of `items` as fit in `room`, and how many more there are. */
function fitted(items: readonly string[], room: number): string {
	for (let shown = items.length; shown > 1; shown--) {
		const text = items.slice(0, shown).join(", ") + (shown < items.length ? ` +${items.length - shown}` : "");
		if (visibleWidth(text) <= room) return text;
	}
	const more = items.length > 1 ? ` +${items.length - 1}` : "";
	return truncate(items[0] ?? "", room - more.length) + more;
}

/** The page at `width`, in at most `height` rows while that leaves room for one job. */
export function item17JobsRows(home: Item17Home, width: number, height: number, theme: Theme): string[] {
	const sheet = item17Sheet(home, "Item 17 · Jobs", "/item17 home · /item17 closes", width, theme);
	const { rows, inner, muted, add, line } = sheet;
	if (!home.state) return rows;
	const { jobs } = home.state;
	rows.push("");
	if (!jobs) add(`${muted("Jobs")}  unknown: site.json names no jobs folder, or it cannot be read.`);
	else if (!jobs.length) add("No jobs yet.");
	else {
		const all = jobs.map(job => ({
			name: plain(job.name),
			runs: runsOf(job),
			doors: job.doors ? (job.doors.length ? job.doors.map(plain) : ["none"]) : ["unknown"],
			what: job.what === "" ? "Its job file does not say what it does." : plain(job.what),
		}));
		const longest = (values: readonly string[]): number => Math.max(...values.map(visibleWidth));
		const name = Math.min(Math.floor(inner / 3), longest(["Job", ...all.map(job => job.name)]));
		const rest = inner - name - 2 * GAP;
		const runs = Math.min(Math.floor(rest * 0.55), longest(["Runs", ...all.map(job => job.runs.join(", "))]));
		const cell = (text: string, room: number): string => padTo(truncate(text, room), room + GAP);
		add(muted(cell("Job", name) + cell("Runs", runs) + "Doors"));
		// The command under the list stays in view, and the count of the jobs left out.
		const end = height - 1;
		for (const [index, job] of all.entries()) {
			const what = wrap(job.what, inner - GAP);
			const last = index === all.length - 1;
			if (index > 0 && rows.length + 1 + what.length > (last ? end : end - 1)) {
				add(muted(`and ${all.length - index} more`));
				break;
			}
			add(cell(job.name, name) + cell(fitted(job.runs, runs), runs) + fitted(job.doors, rest - runs));
			for (const row of what) add(`${" ".repeat(GAP)}${muted(row)}`);
		}
	}
	line("Add a job, in a terminal", "trailcam item17 job add <file>");
	return rows;
}
