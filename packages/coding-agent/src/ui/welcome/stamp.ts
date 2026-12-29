/**
 * The trail camera's burned-in stamp and the lore around it: the moon phase,
 * the launch time, the caption tag and the easter eggs.
 *
 * Everything here is a pure function of a `Date` (local time zone) and a
 * roll: no I/O, no state. The card computes one {@link Sighting} when it is
 * built and every repaint reads that, so the stamp stays frozen at launch
 * like a photo. Nothing personal goes in the frame: no host, user, path,
 * project or branch is ever read here.
 */
import { spaces, truncate, visibleWidth } from "@thesiclab/trailcam-tui/text/width";
import captionsText from "./captions.txt" with { type: "text" };

/** Mean synodic month, days. */
const SYNODIC_DAYS = 29.530588853;
/** A known new moon: 2000-01-06 18:14 UTC. */
const NEW_MOON_EPOCH_MS = Date.UTC(2000, 0, 6, 18, 14);
const DAY_MS = 86_400_000;
/** New, quarter and full name the day either side of their instant; the days between are crescent or gibbous. */
const PRINCIPAL_WINDOW_DAYS = 1;

export type MoonPhase =
	| "new"
	| "waxing-crescent"
	| "first-quarter"
	| "waxing-gibbous"
	| "full"
	| "waning-gibbous"
	| "last-quarter"
	| "waning-crescent";

/** The phase at each quarter of the month, from new. */
const PRINCIPAL: readonly MoonPhase[] = ["new", "first-quarter", "full", "last-quarter"];
/** The phase between each quarter and the next. */
const BETWEEN: readonly MoonPhase[] = ["waxing-crescent", "waxing-gibbous", "waning-gibbous", "waning-crescent"];

export interface Moon {
	/** Days since the new moon, in [0, 29.53). */
	readonly age: number;
	/** Lit fraction of the disc, in [0, 1]. */
	readonly illumination: number;
	readonly phase: MoonPhase;
	readonly waxing: boolean;
}

/** The moon at `at`, from the mean synodic month (good to within a day, which is all a stamp needs). */
export function moonAt(at: Date): Moon {
	const days = (at.getTime() - NEW_MOON_EPOCH_MS) / DAY_MS;
	const age = ((days % SYNODIC_DAYS) + SYNODIC_DAYS) % SYNODIC_DAYS;
	const illumination = (1 - Math.cos((2 * Math.PI * age) / SYNODIC_DAYS)) / 2;
	const quarter = SYNODIC_DAYS / 4;
	const nearest = Math.round(age / quarter);
	const phase =
		Math.abs(age - nearest * quarter) <= PRINCIPAL_WINDOW_DAYS
			? PRINCIPAL[nearest % 4]!
			: BETWEEN[Math.floor(age / quarter)]!;
	return { age, illumination, phase, waxing: age < SYNODIC_DAYS / 2 };
}

/**
 * One-cell glyph of the moon's lit side. `dark`: the glyph's filled half draws in the bright
 * foreground, so filled = lit; on a light theme filled = ink = shadow. Empty under the ascii preset.
 */
export function moonGlyph(moon: Moon, opts: { readonly dark: boolean; readonly ascii?: boolean }): string {
	if (opts.ascii) return "";
	const lit = moon.phase === "full" ? "full" : moon.phase === "new" ? "new" : moon.waxing ? "right" : "left";
	if (opts.dark) return lit === "full" ? "●" : lit === "new" ? "○" : lit === "right" ? "◑" : "◐";
	return lit === "full" ? "○" : lit === "new" ? "●" : lit === "right" ? "◐" : "◑";
}

export type Egg = "confirmed" | "bluff-creek" | "april-fools" | "full-moon";

/** The tag each egg puts on the frame's edge. */
export const EGG_CAPTIONS: Readonly<Record<Egg, string>> = {
	confirmed: "CONFIRMED SIGHTING",
	"bluff-creek": "BLUFF CREEK 1967-10-20",
	"april-fools": "IT'S JUST A GUY IN A SUIT.",
	"full-moon": "FULL MOON. SHE'S OUT.",
};

/** The caption pool: one line of `captions.txt` each. */
export const CAPTIONS: readonly string[] = captionsText
	.split("\n")
	.map(line => line.trim())
	.filter(line => line.length > 0);

/** Everything the card needs from the clock, computed once at card build. */
export interface Sighting {
	/** Launch time, frozen like a photo stamp. */
	readonly at: Date;
	readonly moon: Moon;
	/** The highest-priority egg of the moment: confirmed > bluff-creek > april-fools > full-moon. */
	readonly egg: Egg | undefined;
	/** 03:00–03:59 local: the smear is off and she is in focus. */
	readonly sharp: boolean;
	/** 19:00–05:59 local: eyeshine allowed (night camera mode only). */
	readonly night: boolean;
	/** The frame's tag: the egg's line, else the latched caption. */
	readonly caption: string;
	/** `MOTION` while the 3 AM egg holds. */
	readonly trigger: "MOTION" | undefined;
}

/** The sighting at `at`; `captionRoll` in [0, 1) picks the caption (latch it per session). */
export function sightingAt(at: Date, captionRoll: number): Sighting {
	const hour = at.getHours();
	const month = at.getMonth();
	const day = at.getDate();
	const moon = moonAt(at);
	const sharp = hour === 3;
	const egg: Egg | undefined = sharp
		? "confirmed"
		: month === 9 && day === 20
			? "bluff-creek"
			: month === 3 && day === 1
				? "april-fools"
				: moon.phase === "full"
					? "full-moon"
					: undefined;
	const pick = Math.min(CAPTIONS.length - 1, Math.max(0, Math.floor(captionRoll * CAPTIONS.length)));
	return {
		at,
		moon,
		egg,
		sharp,
		night: hour >= 19 || hour < 6,
		caption: egg ? EGG_CAPTIONS[egg] : CAPTIONS[pick]!,
		trigger: sharp ? "MOTION" : undefined,
	};
}

export const STAMP_BRAND = "TRAILCAM";
export const STAMP_LAB = "THE SIC LAB";

const pad2 = (n: number) => String(n).padStart(2, "0");

/** The time as the camera burns it, 24-hour local: `2026-12-10 03:14:07`, `2026-12-10 03:14` or `03:14`. */
export function stampTime(at: Date, form: "full" | "minute" | "clock"): string {
	const clock = `${pad2(at.getHours())}:${pad2(at.getMinutes())}`;
	if (form === "clock") return clock;
	const date = `${at.getFullYear()}-${pad2(at.getMonth() + 1)}-${pad2(at.getDate())}`;
	return form === "minute" ? `${date} ${clock}` : `${date} ${clock}:${pad2(at.getSeconds())}`;
}

const PHASE_LABELS: Readonly<Record<MoonPhase, string>> = {
	new: "NEW MOON",
	"waxing-crescent": "WAXING",
	"first-quarter": "FIRST QUARTER",
	"waxing-gibbous": "WAXING",
	full: "FULL MOON",
	"waning-gibbous": "WANING",
	"last-quarter": "LAST QUARTER",
	"waning-crescent": "WANING",
};

/** Moon forms, widest first: `◑ WAXING 41%`, `◑ 41%`, `◑`; ascii: `WAXING 41%`, `MOON 41%`, `41%`. */
export function stampMoonForms(moon: Moon, opts: { readonly dark: boolean; readonly ascii?: boolean }): string[] {
	const percent = `${Math.round(moon.illumination * 100)}%`;
	const label = PHASE_LABELS[moon.phase];
	const named = moon.phase === "new" || moon.phase === "full" ? label : `${label} ${percent}`;
	const glyph = moonGlyph(moon, opts);
	if (!glyph) return [named, `MOON ${percent}`, percent];
	return [`${glyph} ${named}`, `${glyph} ${percent}`, glyph];
}

/** Right-slot forms, widest first: the moon and the launch time, shrinking together. */
export function stampRightForms(s: Sighting, opts: { readonly dark: boolean; readonly ascii?: boolean }): string[] {
	const [long, short, least] = stampMoonForms(s.moon, opts) as [string, string, string];
	const full = stampTime(s.at, "full");
	const minute = stampTime(s.at, "minute");
	const clock = stampTime(s.at, "clock");
	const forms = [
		`${long}  ${full}`,
		`${short}  ${full}`,
		`${short}  ${minute}`,
		`${least}  ${minute}`,
		`${least}  ${clock}`,
		clock,
	];
	return [...new Set(forms)];
}

/**
 * One stamp row, exactly `width` columns, from slot forms (each widest first; entries may be
 * pre-styled). Takes the widest combination that fits: drops `center` first, then steps `right`
 * down its forms, then `left`, then drops `right`, and finally truncates the last left form.
 * Left is left-aligned, center centred on the row, right right-aligned; slots keep `gap` apart.
 */
export function fitStamp(
	slots: {
		readonly left: readonly string[];
		readonly center?: readonly string[];
		readonly right?: readonly string[];
	},
	width: number,
	gap = 2,
): string {
	if (width <= 0) return "";
	const lefts = slots.left.length > 0 ? slots.left : [""];
	const left0 = lefts[0]!;
	const right0 = slots.right?.[0];
	const center0 = slots.center?.[0];
	if (center0 !== undefined && right0 !== undefined) {
		const lw = visibleWidth(left0);
		const cw = visibleWidth(center0);
		const rw = visibleWidth(right0);
		const start = Math.floor((width - cw) / 2);
		if (lw + gap <= start && start + cw + gap <= width - rw) {
			return left0 + spaces(start - lw) + center0 + spaces(width - rw - start - cw) + right0;
		}
	}
	for (const left of lefts) {
		const lw = visibleWidth(left);
		for (const right of slots.right ?? []) {
			const rw = visibleWidth(right);
			if (lw + gap + rw <= width) return left + spaces(width - lw - rw) + right;
		}
	}
	for (const left of lefts) {
		const lw = visibleWidth(left);
		if (lw <= width) return left + spaces(width - lw);
	}
	return truncate(lefts.at(-1)!, width, "…", true);
}
