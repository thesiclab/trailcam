import { describe, expect, test } from "bun:test";
import type { ColorDepth } from "@thesiclab/trailcam-tui/theme/color";
import { createTheme } from "@thesiclab/trailcam-tui/theme/theme";
import { trailcamThemes } from "../../../src/trailcam/themes";
import {
	brandTheme,
	flashScale,
	type InkRole,
	rainbowTag,
	unbranded,
	welcomeInk,
} from "../../../src/ui/welcome/palette";

const ROLES: readonly InkRole[] = [
	"hot",
	"core",
	"mid",
	"edge",
	"far",
	"trunk",
	"grain",
	"eye",
	"rec",
	"hud",
	"badge",
	"stampText",
	"stampName",
];
const NO_ENV = {};

function theme(mode: "dark" | "light", depth: ColorDepth = "truecolor") {
	return createTheme(trailcamThemes[mode], { depth });
}

/** WCAG contrast ratio of two `#rrggbb` colors. */
function contrast(a: string, b: string): number {
	const luminance = (hex: string) => {
		const [r, g, b] = [1, 3, 5].map(i => {
			const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
			return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
		});
		return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
	};
	const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
	return (hi! + 0.05) / (lo! + 0.05);
}

/** Every SGR parameter list in `text`. */
function sgrs(text: string): string[] {
	return [...text.matchAll(/\x1b\[([\d;:]*)m/g)].map(match => match[1]!);
}

describe("welcome ink", () => {
	test("the dark theme is the night shot, the light theme the day shot", () => {
		expect(welcomeInk(theme("dark"), NO_ENV).night).toBe(true);
		expect(welcomeInk(theme("light"), NO_ENV).night).toBe(false);
	});

	for (const mode of ["dark", "light"] as const) {
		const background = trailcamThemes[mode].vars.background;

		test(`${mode}: the falloff reads strongest nearest the flash, every lit stop at 3:1 or more`, () => {
			const ink = welcomeInk(theme(mode), NO_ENV);
			const ratios = (["hot", "core", "mid", "edge"] as const).map(role => contrast(ink.hex(role), background));
			for (let i = 1; i < ratios.length; i++) expect(ratios[i]!).toBeLessThan(ratios[i - 1]!);
			expect(ratios.at(-1)!).toBeGreaterThanOrEqual(3);
		});

		test(`${mode}: the eye and the REC light stand off the background`, () => {
			const ink = welcomeInk(theme(mode), NO_ENV);
			for (const role of ["eye", "rec"] as const) {
				expect(contrast(ink.hex(role), background)).toBeGreaterThanOrEqual(3);
			}
		});

		test(`${mode}: scenery stays behind the subject`, () => {
			const ink = welcomeInk(theme(mode), NO_ENV);
			for (const role of ["far", "trunk", "grain"] as const) {
				expect(contrast(ink.hex(role), background)).toBeLessThan(2.5);
			}
		});

		test(`${mode}: stamp text reads on the stamp bar`, () => {
			const ink = welcomeInk(theme(mode), NO_ENV);
			expect(contrast(ink.hex("stampText"), ink.hex("stampBar"))).toBeGreaterThanOrEqual(4.5);
			expect(contrast(ink.hex("stampName"), ink.hex("stampBar"))).toBeGreaterThanOrEqual(4.5);
		});

		test(`${mode}: 16 colors get only 16-color codes`, () => {
			const ink = welcomeInk(theme(mode, "16"), NO_ENV);
			let out = ROLES.map(role => ink.paint(role, "█") + ink.cell(role, "eye") + ink.bg(role)).join("");
			out += ink.bg("stampBar") + rainbowTag("NEW!", 0.3, ink);
			for (const params of sgrs(out)) expect(params).not.toMatch(/^(38|48)[;:]/);
		});

		test(`${mode}: 256 colors never fall back to truecolor`, () => {
			const ink = welcomeInk(theme(mode, "256"), NO_ENV);
			const out = ROLES.map(role => ink.paint(role, "█") + ink.bg(role)).join("") + rainbowTag("NEW!", 0, ink);
			for (const params of sgrs(out)) expect(params).not.toMatch(/^(38|48);2;/);
		});

		test(`${mode}: NO_COLOR keeps the shapes, drops scenery and inverts the eyes`, () => {
			const ink = welcomeInk(theme(mode), { NO_COLOR: "1" });
			expect(ink.depth).toBe("none");
			const out =
				ROLES.map(role => ink.paint(role, "▲▲")).join("") + ink.bg("stampBar") + rainbowTag("NEW!", 0, ink);
			for (const params of sgrs(out)) expect(params).toMatch(/^(1|22|7;1|27;22)$/);
			expect(ink.paint("far", "▲▲")).toBe("  ");
			expect(ink.paint("core", "██")).toBe("██");
			expect(ink.paint("eye", "●")).toBe("\x1b[7;1m●\x1b[27;22m");
			expect(ink.cell("edge", "far")).toBe("▀");
			expect(ink.cell("core", "eye")).toBe("▀");
			expect(ink.cell("eye", null)).toBe("\x1b[1m▀\x1b[22m");
		});
	}

	test("an empty NO_COLOR is not set", () => {
		expect(welcomeInk(theme("dark"), { NO_COLOR: "" }).depth).toBe("truecolor");
	});

	test("paint closes only what it opened, so an enclosing stamp bar survives", () => {
		const ink = welcomeInk(theme("dark", "16"), NO_ENV);
		for (const role of ROLES) {
			const params = sgrs(ink.paint(role, "x"));
			expect(params).not.toContain("0");
			expect(params).not.toContain("49");
			expect(params.at(-1) === "39" || params.at(-1) === "22").toBe(true);
		}
	});

	test("a half-block cell with one lit pixel never paints a background", () => {
		const ink = welcomeInk(theme("light"), NO_ENV);
		for (const role of ROLES) {
			for (const cell of [ink.cell(role, null), ink.cell(null, role), ink.cell(role, role)]) {
				for (const params of sgrs(cell)) expect(params).not.toMatch(/^(4[0-7]|10[0-7]|48)/);
			}
		}
		expect(ink.cell(null, null)).toBe(" ");
		expect(ink.cell("core", "hot")).toContain("▀");
		expect(sgrs(ink.cell("core", "hot")).some(params => params.startsWith("48;2;"))).toBe(true);
	});

	test("the light rainbow tag reads on ivory at every hue", () => {
		const ink = welcomeInk(theme("light"), NO_ENV);
		for (let step = 0; step < 24; step++) {
			const tag = rainbowTag("N", step / 24, ink);
			const [, r, g, b] = /38;2;(\d+);(\d+);(\d+)/.exec(tag)!.map(Number);
			const hex = `#${[r, g, b].map(c => c!.toString(16).padStart(2, "0")).join("")}`;
			expect(contrast(hex, trailcamThemes.light.vars.background)).toBeGreaterThanOrEqual(4.5);
		}
	});
});

describe("brand theme", () => {
	for (const mode of ["dark", "light"] as const) {
		for (const depth of ["truecolor", "256", "16"] as const) {
			test(`${mode} at ${depth}: the accent is Sassy's green, every other color the theme's`, () => {
				const base = theme(mode, depth);
				const brand = brandTheme(base);
				// 16 colors: the ink also bolds the day green; the accent keeps only its color.
				expect(brand.fgSgr("accent")).toBe(welcomeInk(base, NO_ENV).fg("core").replace("\x1b[1m", ""));
				for (const key of ["muted", "success", "borderAccent", "text"])
					expect(brand.fgSgr(key)).toBe(base.fgSgr(key));
			});
		}
	}

	test("one branded theme per theme, and previews get the user's theme back", () => {
		const base = theme("dark");
		const brand = brandTheme(base);
		expect(brandTheme(base)).toBe(brand);
		expect(brandTheme(brand)).toBe(brand);
		expect(unbranded(brand)).toBe(base);
		expect(unbranded(base)).toBe(base);
	});
});

describe("flash scale", () => {
	test("dark at the trigger, overshoots, settles to rest", () => {
		expect(flashScale(0)).toBe(0);
		const samples = Array.from({ length: 101 }, (_, i) => flashScale(i / 100));
		expect(Math.max(...samples)).toBeGreaterThan(1.2);
		expect(samples.at(-1)).toBe(1);
		expect(flashScale(0.999)).toBeCloseTo(1, 2);
		for (let i = 1; i < samples.length; i++) expect(Math.abs(samples[i]! - samples[i - 1]!)).toBeLessThan(0.15);
	});
});
