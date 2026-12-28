/**
 * Trailside's look: the longstep themes with the start screen's greens, and the trail camera's photo.
 *
 * One rule carries it: amber is the animal's eyes catching the light, and nothing else is amber.
 * When you see it, something waits for you.
 */
import { bgSgr, type ColorDepth, fgSgr } from "@oh-my-pi/pi-tui/theme/color";
import { loadThemeJsonSync } from "@oh-my-pi/pi-tui/theme/loader";
import { createTheme, type ResolvedTheme } from "@oh-my-pi/pi-tui/theme/theme";
import { truncate } from "@oh-my-pi/pi-tui/text/width";
import type { Ink, InkRole } from "../../src/ui/welcome/palette";
import { isFur, type Sprite } from "../../src/ui/welcome/sassy";

const NIGHT = {
	stock: "#0f1a15",
	bar: "#16251d",
	input: "#1e3228",
	select: "#2a4436",
	line: "#4d6b5a",
	ink: "#efecdd",
	tin: "#a8b8aa",
	ochre: "#a9cfab",
	fern: "#a9cfab",
	amber: "#ffc247",
	carmine: "#ff9f88",
	waitBed: "#2f2810",
};
const DAY: typeof NIGHT = {
	stock: "#f6f2e4",
	bar: "#eae8d6",
	input: "#dfe1cb",
	select: "#cdd6bd",
	line: "#8b9c8b",
	ink: "#1c2b22",
	tin: "#4b5d50",
	ochre: "#245735",
	fern: "#245735",
	amber: "#7d4a00",
	carmine: "#9a2f22",
	waitBed: "#fbe3ae",
};

export interface Look {
	readonly theme: ResolvedTheme;
	readonly colors: typeof NIGHT;
	/** `text` cut and padded to `width` on `bed`, whatever colors it resets inside. */
	fill(bed: string, text: string, width: number): string;
	/** `text` in `color` on its own solid `bed`. */
	solid(bed: string, color: string, text: string): string;
}

export function lookOf(dark: boolean, depth: ColorDepth): Look {
	const base = loadThemeJsonSync(dark ? "longstep-night" : "longstep-day");
	const colors = dark ? NIGHT : DAY;
	const { waitBed: _, ...vars } = colors;
	const theme = createTheme(
		{ ...base, vars: { ...base.vars, ...vars }, colors: { ...base.colors, syntaxNumber: "blue" } },
		{ depth, symbolPreset: "unicode" },
	);
	const ink = fgSgr(colors.ink, depth);
	return {
		theme,
		colors,
		fill(bed, text, width) {
			const open = bgSgr(bed, depth) + ink;
			// oxlint-disable-next-line no-control-regex
			const body = truncate(text, width, "…", true).replace(/\x1b\[(?:0|39|49)?m/g, `$&${open}`);
			return `${open}${body}\x1b[0m`;
		},
		solid: (bed, color, text) => `${bgSgr(bed, depth)}${fgSgr(color, depth)}\x1b[1m${text}\x1b[22m\x1b[39m\x1b[49m`,
	};
}

/** What one photo shows. */
export interface Photo {
	readonly width: number;
	readonly rows: number;
	/** Her left edge, in columns; absent when nothing is on camera. */
	readonly walker?: { readonly sprite: Sprite; readonly x: number; readonly eyes: boolean };
	/** Columns of ground already walked. */
	readonly walked: number;
	/** Columns kept free of trees, from the left. */
	readonly clear?: number;
}

/** Woods, ground and Sassy as half-block rows. */
export function photo(ink: Ink, { width, rows, walker, walked, clear = 0 }: Photo): string[] {
	const height = rows * 2;
	const px = Array.from<InkRole | null>({ length: width * height }).fill(null);
	const put = (x: number, y: number, role: InkRole | null) => {
		if (x >= 0 && x < width && y >= 0 && y < height) px[y * width + x] = role;
	};
	// Pines of mixed height: the same woods every time.
	for (let x = clear + 3, i = 0; x < width - 2; i++) {
		const tall = Math.min(height - 2, 5 + ((i * 7) % 8));
		for (let y = 0; y < tall; y++) {
			const half = y >= tall - 2 ? 0 : Math.floor((y + 1) / 2.6);
			for (let dx = -half; dx <= half; dx++) put(x + dx, height - 1 - tall + y, "trunk");
		}
		x += 6 + ((i * 5) % 7);
	}
	for (let x = 0; x < width; x++) put(x, height - 1, x < walked ? "mid" : "trunk");
	if (walker) {
		const { sprite, x: left, eyes } = walker;
		const top = height - sprite.height;
		for (let y = 0; y < sprite.height; y++)
			for (let x = -1; x <= sprite.width; x++) {
				if (isFur(sprite, x, y)) put(left + x, top + y, y < sprite.height / 2 ? "core" : "mid");
				// A clear edge keeps the trees off her outline.
				else if (y < sprite.height - 1 && (isFur(sprite, x - 1, y) || isFur(sprite, x + 1, y)))
					put(left + x, top + y, null);
			}
		if (eyes) for (const [x, y] of sprite.eyes) put(left + x, top + y, ink.night ? "eye" : "stampName");
	}
	return Array.from({ length: rows }, (_, row) => {
		let out = "";
		for (let x = 0; x < width; x++) out += ink.cell(px[row * 2 * width + x]!, px[(row * 2 + 1) * width + x]!);
		return out;
	});
}
