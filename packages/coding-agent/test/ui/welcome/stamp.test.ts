import { describe, expect, test } from "bun:test";
import { visibleWidth } from "@thesiclab/trailcam-tui/text/width";
import {
	CAPTIONS,
	EGG_CAPTIONS,
	fitStamp,
	moonAt,
	moonGlyph,
	sightingAt,
	stampMoonForms,
	stampRightForms,
	stampTime,
} from "../../../src/ui/welcome/stamp";

/** A local wall-clock time (the stamp is local time). */
const local = (y: number, m: number, d: number, h = 12, min = 0, s = 0) => new Date(y, m - 1, d, h, min, s);

describe("moon", () => {
	// Published lunations (UTC): new 2026-12-09 00:52, full 2026-12-24 01:28; full 2024-04-23 23:49.
	test("is new on 2026-12-09 and full on 2026-12-24", () => {
		const newMoon = moonAt(new Date(Date.UTC(2026, 11, 9, 0, 52)));
		expect(newMoon.phase).toBe("new");
		expect(newMoon.illumination).toBeLessThan(0.02);
		const fullMoon = moonAt(new Date(Date.UTC(2026, 11, 24, 1, 28)));
		expect(fullMoon.phase).toBe("full");
		expect(fullMoon.illumination).toBeGreaterThan(0.98);
		expect(moonAt(new Date(Date.UTC(2024, 3, 23, 23, 49))).phase).toBe("full");
	});

	test("waxes after new and wanes after full; new and full name only the day either side", () => {
		expect(moonAt(new Date(Date.UTC(2026, 11, 16))).waxing).toBe(true);
		expect(moonAt(new Date(Date.UTC(2026, 11, 30))).waxing).toBe(false);
		// Two days past new is a thin crescent, not "NEW MOON".
		expect(moonAt(new Date(Date.UTC(2026, 11, 11, 5, 35))).phase).toBe("waxing-crescent");
		expect(moonAt(new Date(Date.UTC(2026, 11, 27))).phase).toBe("waning-gibbous");
	});

	test("glyph shows the lit side for the theme, nothing under ascii", () => {
		const waxing = moonAt(new Date(Date.UTC(2026, 11, 16)));
		expect(moonGlyph(waxing, { dark: true })).toBe("◑");
		expect(moonGlyph(waxing, { dark: false })).toBe("◐");
		expect(moonGlyph(waxing, { dark: true, ascii: true })).toBe("");
	});
});

describe("sighting", () => {
	test("3 AM is a confirmed, sharp sighting with MOTION, outranking every date egg", () => {
		const s = sightingAt(local(2026, 10, 20, 3, 14, 7), 0.5);
		expect(s.egg).toBe("confirmed");
		expect(s.sharp).toBe(true);
		expect(s.trigger).toBe("MOTION");
		expect(s.caption).toBe(EGG_CAPTIONS.confirmed);
		expect(sightingAt(local(2026, 10, 20, 2, 59, 59), 0.5).sharp).toBe(false);
		expect(sightingAt(local(2026, 10, 20, 4, 0, 0), 0.5).trigger).toBeUndefined();
	});

	test("date eggs: Bluff Creek on Oct 20, the suit on Apr 1, full moon within a day", () => {
		expect(sightingAt(local(2026, 10, 20), 0).caption).toBe("BLUFF CREEK 1967-10-20");
		expect(sightingAt(local(2027, 4, 1), 0).egg).toBe("april-fools");
		expect(sightingAt(new Date(Date.UTC(2026, 11, 24, 12)), 0).egg).toBe("full-moon");
		expect(sightingAt(new Date(Date.UTC(2026, 11, 16, 12)), 0).egg).toBeUndefined();
	});

	test("night runs 19:00 to 05:59", () => {
		expect(sightingAt(local(2026, 12, 10, 18, 59), 0).night).toBe(false);
		expect(sightingAt(local(2026, 12, 10, 19, 0), 0).night).toBe(true);
		expect(sightingAt(local(2026, 12, 10, 5, 59), 0).night).toBe(true);
		expect(sightingAt(local(2026, 12, 10, 6, 0), 0).night).toBe(false);
	});

	test("the roll picks every caption, edges included", () => {
		const at = local(2026, 12, 16, 12);
		const picked = new Set(CAPTIONS.map((_, i) => sightingAt(at, (i + 0.5) / CAPTIONS.length).caption));
		expect(picked.size).toBe(CAPTIONS.length);
		expect(sightingAt(at, 0).caption).toBe(CAPTIONS[0]!);
		expect(sightingAt(at, 0.999999).caption).toBe(CAPTIONS.at(-1)!);
	});

	test("every frame tag is short single-width ASCII caps, so it fits a frame edge in any terminal", () => {
		for (const line of [...CAPTIONS, ...Object.values(EGG_CAPTIONS)]) {
			expect(line).toMatch(/^[ -~]{1,34}$/);
			expect(line).toBe(line.toUpperCase());
		}
	});
});

describe("stamp text", () => {
	test("time is 24-hour local", () => {
		const at = local(2026, 12, 10, 23, 4, 9);
		expect(stampTime(at, "full")).toBe("2026-12-10 23:04:09");
		expect(stampTime(at, "minute")).toBe("2026-12-10 23:04");
		expect(stampTime(at, "clock")).toBe("23:04");
	});

	test("moon and right-slot forms run widest first", () => {
		const s = sightingAt(new Date(Date.UTC(2026, 11, 13, 12)), 0);
		const moon = stampMoonForms(s.moon, { dark: true });
		expect(moon[0]).toMatch(/^◑ WAXING \d+%$/);
		expect(stampMoonForms(s.moon, { dark: true, ascii: true })[1]).toMatch(/^MOON \d+%$/);
		const right = stampRightForms(s, { dark: true });
		for (let i = 1; i < right.length; i++) expect(visibleWidth(right[i]!)).toBeLessThan(visibleWidth(right[i - 1]!));
		expect(right.at(-1)).toBe(stampTime(s.at, "clock"));
	});
});

describe("fitStamp", () => {
	const slots = {
		left: ["TRAILCAM v19.4.11 → v19.5.0 62%", "TRAILCAM v19.4.11"],
		center: ["THE SIC LAB"],
		right: ["◑ 41%  2026-12-10 03:14:07", "03:14"],
	};

	test("is always exactly the width", () => {
		for (const width of [1, 8, 20, 40, 64, 78, 110, 158]) expect(visibleWidth(fitStamp(slots, width))).toBe(width);
	});

	test("drops the centre first, then shrinks right, then left, then truncates", () => {
		expect(fitStamp(slots, 110)).toContain("THE SIC LAB");
		const mid = fitStamp(slots, 64);
		expect(mid).not.toContain("THE SIC LAB");
		expect(mid.startsWith("TRAILCAM v19.4.11 → v19.5.0 62%")).toBe(true);
		expect(mid.endsWith("2026-12-10 03:14:07")).toBe(true);
		expect(fitStamp(slots, 40).endsWith("03:14")).toBe(true);
		expect(fitStamp(slots, 24)).toBe("TRAILCAM v19.4.11  03:14");
		expect(fitStamp(slots, 18).trimEnd()).toBe("TRAILCAM v19.4.11");
		expect(fitStamp(slots, 8)).toBe("TRAILCA…");
	});

	test("measures styled forms by visible width", () => {
		const row = fitStamp({ left: ["\x1b[1mTRAILCAM\x1b[22m"], right: ["\x1b[2m03:14\x1b[22m"] }, 20);
		expect(visibleWidth(row)).toBe(20);
	});
});
