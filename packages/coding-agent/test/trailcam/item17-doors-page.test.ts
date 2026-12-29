import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { stripEscapes } from "@thesiclab/trailcam-tui/text/ansi";
import { visibleWidth } from "@thesiclab/trailcam-tui/text/width";
import { loadThemeSync } from "@thesiclab/trailcam-tui/theme/loader";
import { TempDir } from "@thesiclab/trailcam-utils";
import { type AccessSite, readFacts } from "../../../../extensions/item17/access";
import { item17DoorsRows } from "../../src/trailcam/item17-doors-page";
import type { Item17Home, Item17State } from "../../src/trailcam/item17-home";

const theme = loadThemeSync("dark");
const fixtures = path.join(import.meta.dir, "fixtures/access");
const approvals = { windowUntil: null, waiting: [] };
const page = (home: Item17Home, width = 100, height = 20) =>
	item17DoorsRows(home, width, height, theme).map(row => stripEscapes(row).trimEnd());
const read = (site: Omit<AccessSite, "file">) => readFacts({ file: "/unused", ...site }, undefined, undefined).doorList;
const listed = (doors: Item17State["doors"], name: string) =>
	page({ state: { approvals, doors } }).find(row => row.startsWith(` ${name} `));

test("a site with a tier list shows its tiers and what the install test said", () => {
	const doors = read({ doors: path.join(fixtures, "doors"), tiers: path.join(fixtures, "tiers.json") });
	expect(listed(doors, "router")).toMatch(/UniFi router.* free window +ok 2026-12-12$/);
	expect(listed(doors, "cloudflare")).toMatch(/Cloudflare API.* free window +not tested$/);
	// Its file lists no actions, so nothing says which tier it has.
	expect(listed(doors, "mailroom")).toMatch(/Gmail API.* unknown +not tested$/);
	// A named tier list that cannot be read is not replaced by another source.
	const blind = read({ doors: path.join(fixtures, "doors"), tiers: path.join(fixtures, "missing.json") });
	expect(blind?.map(door => door.tiers)).toEqual([undefined, undefined, undefined, undefined]);
});

test("without a tier list the door files give the tiers, and what is missing or broken is unknown", () => {
	using temp = TempDir.createSync("item17-doors-page-");
	const dir = temp.path();
	const write = (name: string, value: unknown) =>
		fs.writeFileSync(path.join(dir, name), typeof value === "string" ? value : JSON.stringify(value));
	const rows = [
		{ id: "reports-delete", methods: ["DELETE"], path: { exact: "/report" }, tier: "touch" },
		{ id: "reports-read", methods: ["GET"], path: { prefix: "/reports" }, tier: "free" },
	];
	write("reports.json", { v: 2, door: "reports", service: "Reports\u001b[31m API\nsecond line", rows });
	write("odd.json", { v: 2, door: "odd", service: "Odd", rows: [...rows, { id: "odd-x", tier: "later" }] });
	write("failing.json", { v: 2, door: "failing", service: "Failing", rows });
	write("failing.probe.json", { status: 401 });
	write("broken.json", "{");
	write("newer.json", { v: 3, door: "newer" });
	const doors = read({ doors: dir });
	expect(listed(doors, "reports")).toMatch(/^ reports +Reports API second line +free touch +unknown$/);
	expect(listed(doors, "odd")).toMatch(/Odd +unknown +unknown$/);
	expect(listed(doors, "failing")).toMatch(/free touch +failed$/);
	for (const name of ["broken", "newer"]) expect(listed(doors, name)).toMatch(/ unknown +unknown +unknown$/);
	expect(read({ doors: path.join(dir, "missing") })).toBeUndefined();
	expect(read({})).toBeUndefined();
});

test("no doors, unreadable doors and no Item 17 read differently", () => {
	expect(page({ state: { approvals, doors: [] } }).join("\n")).toContain("No doors yet.");
	const unread = page({ state: { approvals } }).join("\n");
	expect(unread).toMatch(/Doors +unknown/);
	expect(unread).not.toContain("No doors");
	const absent = page({ host: "absent" }).join("\n");
	expect(absent).toContain("not installed");
	expect(absent).not.toMatch(/No doors|\/approvals tiers/);
	// The door files are readable without the approval service.
	const down = page({ state: { doors: [{ name: "mail", tiers: ["free"] }] } }).join("\n");
	expect(down).toContain("No answer from the approval service.");
	expect(down).toMatch(/mail +unknown +free +unknown/);
});

test("at 60 columns every fact of a door stays readable, and a low page counts the rest", () => {
	const doors = Array.from({ length: 9 }, (_, i) => ({
		name: `door-${i}`,
		service: `The service behind door number ${i}`,
		tiers: ["free", "window", "touch"],
		test: "failed" as const,
		testedAt: new Date(2026, 11, 12, 12).getTime(),
	}));
	for (const [width, height, each] of [
		[100, 9, 1],
		[60, 12, 2],
	] as const) {
		const rows = page({ state: { approvals, doors } }, width, height);
		expect(rows.length).toBeLessThanOrEqual(height);
		for (const row of rows) expect(visibleWidth(row)).toBeLessThanOrEqual(width);
		const text = rows.join("\n");
		expect(text).toMatch(/door-0 .*free window touch +failed 2026-12-12/);
		if (each === 2) expect(text).toContain("The service behind door number 0");
		const shown = rows.filter(row => /^ door-\d /.test(row)).length;
		expect(shown).toBeGreaterThan(1);
		expect(text).toContain(`and ${9 - shown} more`);
		expect(rows.at(-1)).toContain("/approvals tiers");
	}
});
