import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { stripEscapes } from "@thesiclab/trailcam-tui/text/ansi";
import { visibleWidth } from "@thesiclab/trailcam-tui/text/width";
import { loadThemeSync } from "@thesiclab/trailcam-tui/theme/loader";
import { TempDir } from "@thesiclab/trailcam-utils";
import { readFacts } from "../../../../extensions/item17/access";
import { type Item17Home, item17HomeRows, type Item17State } from "../../src/trailcam/item17-home";
import { item17JobsRows } from "../../src/trailcam/item17-jobs-page";

const theme = loadThemeSync("dark");
const approvals = { windowUntil: null, waiting: [] };
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const page = (home: Item17Home, width = 100, height = 60) =>
	item17JobsRows(home, width, height, theme).map(row => stripEscapes(row).trimEnd());
const read = (jobs?: string) => readFacts({ file: "/unused", jobs }, undefined, undefined).jobList;

/** Job files as `<name>: <TOML after its first lines>`, and the page's two rows for one of them. */
function site(temp: TempDir, files: Record<string, string>) {
	for (const [name, body] of Object.entries(files))
		fs.writeFileSync(
			path.join(temp.path(), `${name}.toml`),
			`schema = 1\nclass = "${name}"\nuid = 20123\ncommand = ["/bin/true"]\n${body}`,
		);
	const rows = () => page({ state: { approvals, jobs: read(temp.path()) } });
	return (name: string) => {
		const all = rows();
		const at = all.findIndex(row => row.startsWith(` ${name} `));
		return all.slice(at, at + 2).join("\n");
	};
}

test("a job shows what it does, when it runs and its doors, from its job file", () => {
	using temp = TempDir.createSync("item17-jobs-page-");
	const job = site(temp, {
		reports: `description = "Write the daily report"\n[schedule]\non_calendar = ["*-*-* 04:17:00 ${zone}"]\n[routes.reports]\nrows = ["reports-read"]\n[routes.mail]\n`,
		often: 'description = "Look for work"\n[schedule]\non_calendar = ["*:0/15"]\n',
		minute: 'description = "Tick"\n[schedule]\non_calendar = ["*-*-* *:*:00"]\n',
		week: 'description = "Weekly"\n[schedule]\non_calendar = ["Mon..Fri *-*-* 07:45:00 Antarctica/Troll"]\n',
		odd: 'description = "Quarterly"\n[schedule]\non_calendar = ["*-01,04-02 11:00:00"]\n',
		queue: 'description = "Review"\n[schedule]\nqueue_start = "json"\non_boot_sec = "2min"\non_unit_active_sec = "15min"\n',
		parts: 'description = "Parts"\n[schedule.helpers.archive]\non_calendar = ["*-*-* *:40:00"]\n',
		server: 'description = "Serve"\n[service]\nrestart_sec = 5\n',
		bare: "",
		paused: 'enabled = false\ndescription = "Paused"\n[schedule]\non_calendar = ["daily"]\n',
	});
	expect(job("reports")).toMatch(/daily 04:17 +reports, mail\n +Write the daily report$/);
	expect(job("often")).toMatch(/every 15 min +none\n/);
	expect(job("minute")).toMatch(/every minute +none\n/);
	expect(job("week")).toMatch(/Mon-Fri 07:45 Antarctica/);
	expect(job("odd")).toContain("*-01,04-02 11:00:00");
	expect(job("queue")).toMatch(/every 15 min, on a request +none\n/);
	expect(job("parts")).toMatch(/archive: hourly at :40 +none\n/);
	expect(job("server")).toMatch(/always on +none\n/);
	expect(job("bare")).toMatch(/no schedule +none\n +Its job file does not say what it does\.$/);
	expect(job("paused")).toMatch(/off at install, daily +none\n/);
});

test("a broken or newer job file is listed as unknown, and its text cannot move the cursor", () => {
	using temp = TempDir.createSync("item17-jobs-page-");
	const job = site(temp, { sly: 'description = "One\\u001b[2J\\ntwo"\n' });
	fs.writeFileSync(path.join(temp.path(), "broken.toml"), "schema = \n");
	fs.writeFileSync(path.join(temp.path(), "newer.toml"), 'schema = 2\nclass = "newer"\n');
	for (const name of ["broken", "newer"]) expect(job(name)).toMatch(/ unknown +unknown\n +unknown$/);
	expect(job("sly")).toMatch(/\n +One two$/);
});

test("no jobs, no jobs folder and no Item 17 read differently, on Jobs and on Home", () => {
	using temp = TempDir.createSync("item17-jobs-page-");
	const count = (jobs: Item17State["jobs"]) =>
		item17HomeRows({ state: { approvals, jobs } }, 100, 30, theme)
			.map(row => stripEscapes(row).trimEnd())
			.find(row => row.startsWith(" Jobs"));
	expect(page({ state: { approvals, jobs: read(temp.path()) } }).join("\n")).toContain("No jobs yet.");
	expect(count(read(temp.path()))).toMatch(/Jobs +0 +\/item17 jobs$/);
	for (const folder of [undefined, path.join(temp.path(), "missing")]) {
		const text = page({ state: { approvals, jobs: read(folder) } }).join("\n");
		expect(text).toMatch(/Jobs +unknown/);
		expect(text).not.toContain("No jobs");
		expect(count(read(folder))).toMatch(/Jobs +unknown +\/item17 jobs$/);
	}
	const absent = page({ host: "absent" }).join("\n");
	expect(absent).toContain("not installed");
	expect(absent).not.toMatch(/No jobs|job add/);
});

test("at 60 columns nothing passes the edge, cut lists say how many are left, and a low page counts the rest", () => {
	const jobs = Array.from({ length: 9 }, (_, i) => ({
		name: `job-${i}`,
		what: "Collects the numbers of the day, compares them with last week and writes one short summary",
		runs: [
			{ kind: "calendar" as const, at: `*-*-* 01:00:00 ${zone}` },
			{ kind: "calendar" as const, at: `*-*-* 06:00:00 ${zone}` },
			{ kind: "file" as const },
		],
		doors: ["anthropic", "calendar", "mail", "reports", "tracker", "website"],
	}));
	for (const [width, height] of [
		[100, 16],
		[60, 14],
	] as const) {
		const rows = page({ state: { approvals, jobs } }, width, height);
		expect(rows.length).toBeLessThanOrEqual(height);
		for (const row of rows) expect(visibleWidth(row)).toBeLessThanOrEqual(width);
		const text = rows.join("\n");
		expect(text).toMatch(/job-0 +daily 01:00.* \+\d +anthropic.* \+\d\n/);
		expect(text).toContain("short summary");
		const shown = rows.filter(row => /^ job-\d /.test(row)).length;
		expect(shown).toBeGreaterThan(1);
		expect(text).toContain(`and ${9 - shown} more`);
		expect(rows.at(-1)).toContain("trailcam item17 job add");
	}
});
