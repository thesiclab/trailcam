import { expect, test } from "bun:test";
import { stripEscapes } from "@thesiclab/trailcam-tui/text/ansi";
import { visibleWidth } from "@thesiclab/trailcam-tui/text/width";
import { loadThemeSync } from "@thesiclab/trailcam-tui/theme/loader";
import { watchSas } from "../../../../extensions/item17/sas";
import { type Item17Home, item17HomeRows, type Item17State } from "../../src/trailcam/item17-home";

const theme = loadThemeSync("dark");
const now = new Date(2026, 11, 28, 14, 0).getTime();
const until = new Date(2026, 11, 28, 18, 30).getTime();
const page = (home: Item17Home, width = 100, height = 20) =>
	item17HomeRows(home, width, height, theme, now).map(row => stripEscapes(row).trimEnd());
const row = (state: Item17State, label: string) => page({ state }).find(line => line.startsWith(` ${label}`));
const doors = (count: number) =>
	Array.from({ length: count }, (_, i) => ({ name: `door-${i}`, service: `Service ${i}` }));
const quiet: Item17State = { approvals: { windowUntil: null, waiting: [] }, sas: { on: false }, doors: doors(4) };
const request = (n: number) => ({ who: "job:publisher", operation: `POST /items/${n}`, tier: "touch" });

test("a running service shows the window, Sas Mode, doors and requests with the command for each", () => {
	expect(page({ state: quiet })[0]).toMatch(/Item 17\s+\S+ running/);
	expect(row(quiet, "Window")).toMatch(/closed\s+\/window$/);
	expect(row(quiet, "Sas Mode")).toMatch(/off\s+\/sas on$/);
	expect(row(quiet, "Doors")).toMatch(/4\s+\/item17 doors$/);
	expect(row(quiet, "Waiting")).toMatch(/nothing$/);
	const busy: Item17State = {
		approvals: { windowUntil: until, waiting: [request(42)] },
		sas: { on: true, until },
		doors: [],
	};
	expect(row(busy, "Window")).toMatch(/open until 18:30$/);
	expect(row(busy, "Sas Mode")).toMatch(/on until 18:30\s+\/sas renew · \/sas off$/);
	expect(row(busy, "Doors")).toMatch(/0\s+\/item17 doors$/);
	expect(row(busy, "Waiting")).toMatch(/1 for you\s+\/approvals$/);
	expect(page({ state: busy }).at(-1)).toMatch(/POST \/items\/42\s+job:publisher · touch$/);
});

test("what cannot be read is unknown, never closed, off, nothing or zero", () => {
	const text = page({ state: {} }).join("\n");
	expect(text).toContain("No answer from the approval service.");
	for (const label of ["Window", "Sas Mode", "Doors", "Waiting"]) expect(row({}, label)).toMatch(/ unknown/);
	expect(text).not.toMatch(/closed|\boff\b|nothing|\b0\b|running/);
	// A lease past its end says nothing about now.
	expect(row({ ...quiet, sas: { on: true, until: now - 1 } }, "Sas Mode")).toMatch(/unknown$/);
});

test("without the extension the page says what the computer reports and claims no state", () => {
	for (const [host, word] of [
		["absent", "not installed"],
		["installed", "installed, not connected"],
		["incomplete", "partly installed"],
		["outdated", "unknown"],
		[undefined, "not found"],
	] as const) {
		const rows = page({ host });
		expect(rows[0]).toContain(word);
		expect(rows.some(line => /^ (Window|Sas Mode|Doors|Waiting) /.test(line))).toBe(false);
	}
});

test("a narrow page keeps every fact and command inside its width, and a low one counts the rest", () => {
	const state: Item17State = {
		approvals: { windowUntil: null, waiting: Array.from({ length: 9 }, (_, i) => request(i)) },
		sas: { on: true, until },
		doors: doors(12),
	};
	for (const width of [80, 40, 28]) {
		const rows = page({ state }, width, 14);
		expect(rows.length).toBeLessThanOrEqual(14);
		for (const line of rows) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		const text = rows.join("\n");
		for (const part of [
			"until 18:30",
			"/window",
			"/sas renew",
			"/item17 doors",
			"/item17 jobs",
			"9 for you",
			"/approvals",
		])
			expect(text).toContain(part);
		const listed = rows.filter(line => line.includes("POST /items/")).length;
		expect(rows.at(-1)).toContain(`and ${9 - listed} more`);
	}
});

test("a Sas Mode reading is dropped as soon as the status socket stops answering", async () => {
	let wire = JSON.stringify({ mode: "active", seconds_left: 3600, valid_for_ms: 4999 });
	let polled = Promise.withResolvers<void>();
	const watch = watchSas(
		() => {},
		async () => {
			polled.resolve();
			return wire;
		},
		{ pollMs: 1 },
	);
	try {
		await watch.status();
		expect(watch.current()?.on).toBe(true);
		wire = "";
		for (let i = 0; i < 2; i++) {
			polled = Promise.withResolvers<void>();
			await polled.promise;
		}
		expect(watch.current()).toBeUndefined();
	} finally {
		watch.stop();
	}
});
