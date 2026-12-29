/**
 * The welcome art's colors. The trail camera has two modes, and the theme picks one:
 * a dark theme is the IR night shot (moss phosphor brightening toward the flash),
 * a light theme is the daylight shot (ink darkening toward the camera). Every stop is
 * chosen by its contrast with the background, so near always reads strongest in both.
 *
 * The one saturated color on the card is the eye: eyeshine at night, red-eye by day.
 * Each role carries a truecolor hex, a hand-picked 256 index (nearest-match turns the light ramp
 * grey) and a 16-color slot; NO_COLOR keeps the shapes, drops decoration and keeps the
 * eyes readable (reverse video in text, a lit pixel or a hole in half-block art).
 */
import { bgSgr, type ColorDepth, fgSgr } from "@thesiclab/trailcam-tui/theme/color";
import { type Theme, themeCacheId } from "@thesiclab/trailcam-tui/theme/contract";
import { ResolvedTheme } from "@thesiclab/trailcam-tui/theme/theme";

/** Depth the art paints at: the theme's, or `none` when NO_COLOR is set. */
export type InkDepth = ColorDepth | "none";

/** Flash falloff, nearest the flash first. */
export type FalloffRole = "hot" | "core" | "mid" | "edge" | "far";

/** Every color role the welcome art paints. */
export type InkRole = FalloffRole | "trunk" | "grain" | "eye" | "rec" | "hud" | "badge" | "stampText" | "stampName";

/** A role resolved for one theme, depth and NO_COLOR setting. */
export interface Ink {
	/** The IR night shot (dark theme) rather than the daylight shot. */
	readonly night: boolean;
	readonly depth: InkDepth;
	/** `text` in `role`, closing only what it opened so an enclosing background survives. */
	paint(role: InkRole, text: string): string;
	/** Foreground SGR opening `role`; "" under `none`. Close with `\x1b[39m` (and `\x1b[22m` for bold roles). */
	fg(role: InkRole): string;
	/** Background SGR of the stamp bar or a role; "" under `none`. */
	bg(role: InkRole | "stampBar"): string;
	/** One half-block cell from a top and a bottom pixel (`null` = empty). */
	cell(top: InkRole | null, bottom: InkRole | null): string;
	/** Falloff role at normalised distance `d` from the flash (0 at the flash, 1 at the edge of its light). */
	falloff(d: number): FalloffRole;
	/** Truecolor hex of a role. */
	hex(role: InkRole | "stampBar"): string;
}

/** A fixed color: truecolor hex, 256-palette index, 16-color slot (0–15), bold in 16 colors. */
interface Swatch {
	readonly hex: string;
	readonly x256: number;
	readonly ansi16: number;
	readonly bold16?: boolean;
}

type FixedRole = Exclude<InkRole, "hud" | "badge">;

const NIGHT: Readonly<Record<FixedRole | "stampBar", Swatch>> = {
	hot: { hex: "#f8f5e9", x256: 230, ansi16: 15 },
	core: { hex: "#a9cfab", x256: 151, ansi16: 2 },
	mid: { hex: "#80b48e", x256: 108, ansi16: 2 },
	edge: { hex: "#55836a", x256: 65, ansi16: 2 },
	far: { hex: "#2b4535", x256: 237, ansi16: 8 },
	trunk: { hex: "#30493a", x256: 237, ansi16: 8 },
	grain: { hex: "#3b5546", x256: 238, ansi16: 8 },
	eye: { hex: "#ffc247", x256: 221, ansi16: 11, bold16: true },
	rec: { hex: "#ff6b5b", x256: 203, ansi16: 9 },
	stampText: { hex: "#c1cbbf", x256: 251, ansi16: 7 },
	stampName: { hex: "#e0a030", x256: 179, ansi16: 3, bold16: true },
	stampBar: { hex: "#192d22", x256: 235, ansi16: 0 },
};

const DAY: Readonly<Record<FixedRole | "stampBar", Swatch>> = {
	hot: { hex: "#1f3d2b", x256: 236, ansi16: 0 },
	core: { hex: "#245735", x256: 22, ansi16: 2, bold16: true },
	mid: { hex: "#3e6b4c", x256: 23, ansi16: 2 },
	edge: { hex: "#6a806d", x256: 65, ansi16: 8 },
	far: { hex: "#c9d2c4", x256: 251, ansi16: 7 },
	trunk: { hex: "#bac5b3", x256: 250, ansi16: 7 },
	grain: { hex: "#c9d2c4", x256: 251, ansi16: 7 },
	eye: { hex: "#b3261e", x256: 124, ansi16: 1, bold16: true },
	rec: { hex: "#822f28", x256: 88, ansi16: 1 },
	stampText: { hex: "#e6e2d3", x256: 253, ansi16: 15 },
	stampName: { hex: "#e0a030", x256: 179, ansi16: 11, bold16: true },
	stampBar: { hex: "#1f3d2b", x256: 236, ansi16: 0 },
};

/** Roles that are scenery only: they vanish (as spaces) under NO_COLOR. */
const DECORATION: Partial<Record<InkRole, true>> = {
	far: true,
	trunk: true,
	grain: true,
};

const FG_OFF = "\x1b[39m";
const BG_OFF = "\x1b[49m";
const BOLD = "\x1b[1m";
const BOLD_OFF = "\x1b[22m";
const EYE_MONO = "\x1b[7;1m";
const EYE_MONO_OFF = "\x1b[27;22m";

function ansi16(index: number, background: boolean): string {
	const base = index < 8 ? 30 + index : 90 + index - 8;
	return `\x1b[${background ? base + 10 : base}m`;
}

function swatchFg(swatch: Swatch, depth: ColorDepth): string {
	if (depth === "truecolor") return fgSgr(swatch.hex, depth);
	if (depth === "256") return `\x1b[38;5;${swatch.x256}m`;
	return `${swatch.bold16 ? BOLD : ""}${ansi16(swatch.ansi16, false)}`;
}

function swatchBg(swatch: Swatch, depth: ColorDepth): string {
	if (depth === "truecolor") return bgSgr(swatch.hex, depth);
	if (depth === "256") return `\x1b[48;5;${swatch.x256}m`;
	return ansi16(swatch.ansi16, true);
}

class WelcomeInk implements Ink {
	readonly night: boolean;
	readonly depth: InkDepth;
	readonly #theme: Theme;
	readonly #swatches: Readonly<Record<FixedRole | "stampBar", Swatch>>;
	readonly #fg = new Map<InkRole, string>();

	constructor(theme: Theme, noColor: boolean) {
		this.#theme = theme;
		this.night = theme.dark;
		this.depth = noColor ? "none" : theme.depth;
		this.#swatches = theme.dark ? NIGHT : DAY;
	}

	fg(role: InkRole): string {
		if (this.depth === "none") return "";
		let open = this.#fg.get(role);
		if (open === undefined) {
			if (role === "hud") open = this.#theme.fgSgr("muted");
			else if (role === "badge") open = BOLD + this.#theme.fgSgr("muted");
			else open = swatchFg(this.#swatches[role], this.depth);
			this.#fg.set(role, open);
		}
		return open;
	}

	bg(role: InkRole | "stampBar"): string {
		if (this.depth === "none" || role === "hud" || role === "badge") return "";
		return swatchBg(this.#swatches[role], this.depth);
	}

	paint(role: InkRole, text: string): string {
		if (this.depth === "none") {
			if (DECORATION[role]) return " ".repeat(Bun.stringWidth(text));
			if (role === "eye") return `${EYE_MONO}${text}${EYE_MONO_OFF}`;
			if (role === "badge" || role === "stampName") return `${BOLD}${text}${BOLD_OFF}`;
			return text;
		}
		const open = this.fg(role);
		return `${open}${text}${FG_OFF}${open.startsWith(BOLD) ? BOLD_OFF : ""}`;
	}

	cell(top: InkRole | null, bottom: InkRole | null): string {
		if (this.depth === "none") {
			const t = top !== null && !DECORATION[top] ? top : null;
			const b = bottom !== null && !DECORATION[bottom] ? bottom : null;
			const eyeTop = t === "eye";
			const eyeBottom = b === "eye";
			// An eye beside lit fur reads as a hole in it; an eye in an empty cavity reads as a lit pixel.
			if (eyeTop && b && !eyeBottom) return "▄";
			if (eyeBottom && t && !eyeTop) return "▀";
			const glyph = t && b ? "█" : t ? "▀" : b ? "▄" : " ";
			return eyeTop || eyeBottom ? `${BOLD}${glyph}${BOLD_OFF}` : glyph;
		}
		if (top === null && bottom === null) return " ";
		if (top === null) return this.paint(bottom!, "▄");
		if (bottom === null || bottom === top) return this.paint(top, bottom === null ? "▀" : "█");
		const open = this.fg(top);
		return `${open}${this.bg(bottom)}▀${FG_OFF}${BG_OFF}${open.startsWith(BOLD) ? BOLD_OFF : ""}`;
	}

	falloff(d: number): FalloffRole {
		if (d < 0.32) return "hot";
		if (d < 0.55) return "core";
		if (d < 0.8) return "mid";
		if (d < 1.05) return "edge";
		return "far";
	}

	hex(role: InkRole | "stampBar"): string {
		if (role === "hud" || role === "badge") return this.#theme.hex("muted");
		return this.#swatches[role].hex;
	}
}

const inks = new Map<string, Ink>();

/** The ink for `theme`, cached per theme and NO_COLOR setting; cheap to call on every paint. */
export function welcomeInk(theme: Theme, env: Readonly<Record<string, string | undefined>> = Bun.env): Ink {
	const noColor = (env.NO_COLOR ?? "") !== "";
	const key = `${themeCacheId(theme)}:${noColor ? 1 : 0}`;
	let ink = inks.get(key);
	if (ink === undefined) {
		if (inks.size >= 16) inks.clear();
		ink = new WelcomeInk(theme, noColor);
		inks.set(key, ink);
	}
	return ink;
}

const branded = new WeakMap<Theme, Theme>();
const unbrandedOf = new WeakMap<Theme, Theme>();

/**
 * `theme` with its accent in the start screen's green, Sassy's `core` (moss on the night shot,
 * forest on the daylight shot): the setup screens' look. The same object for the same theme;
 * a branded theme stays as it is.
 */
export function brandTheme(theme: Theme): Theme {
	if (unbrandedOf.has(theme) || !(theme instanceof ResolvedTheme)) return theme;
	let out = branded.get(theme);
	if (out === undefined) {
		const core = (theme.dark ? NIGHT : DAY).core;
		out = theme.withColors({
			accent: theme.depth === "truecolor" ? core.hex : theme.depth === "256" ? core.x256 : core.ansi16,
		});
		branded.set(theme, out);
		unbrandedOf.set(out, theme);
	}
	return out;
}

/** The theme {@link brandTheme} made `theme` from, else `theme`: previews of the user's look draw in it. */
export function unbranded(theme: Theme): Theme {
	return unbrandedOf.get(theme) ?? theme;
}

/** Share of the intro the flash takes to fire; the rest settles from the overshoot. */
const FLASH_FIRE = 0.35;
/** How far past its resting reach the flash throws light at its peak. */
const FLASH_PEAK = 1.3;

/**
 * Flash reach at intro progress `progress` in [0, 1]: dark at 0 (only the eyes show),
 * firing to {@link FLASH_PEAK} and settling back to 1; 1 at rest. Divide flash distances by it.
 */
export function flashScale(progress: number): number {
	if (progress >= 1) return 1;
	if (progress <= 0) return 0;
	if (progress < FLASH_FIRE) {
		const t = progress / FLASH_FIRE;
		return FLASH_PEAK * (1 - (1 - t) ** 3);
	}
	const t = (progress - FLASH_FIRE) / (1 - FLASH_FIRE);
	return FLASH_PEAK - (FLASH_PEAK - 1) * (1 - (1 - t) ** 2);
}

/** Light-theme rainbow: twelve hues each solved to 4.5:1 or better on cream. */
const RAINBOW_DAY = [
	"#db0c0c",
	"#a85809",
	"#717106",
	"#417c07",
	"#077f07",
	"#077e43",
	"#067b7b",
	"#0b6cce",
	"#3d3df5",
	"#9434f4",
	"#c00ac0",
	"#d40b6f",
];
/** Rainbow on 16 colors: the six chromatic bright slots, round the wheel. */
const RAINBOW_16 = [9, 11, 10, 14, 12, 13];

/** The rainbow `text` at hue offset `phase` (wrapping at 1), bold. */
export function rainbowTag(text: string, phase: number, ink: Ink): string {
	const depth = ink.depth;
	if (depth === "none") return `${BOLD}${text}${BOLD_OFF}`;
	const chars = [...text];
	const shift = ((phase % 1) + 1) % 1;
	let out = BOLD;
	for (let i = 0; i < chars.length; i++) {
		const at = (i / chars.length + shift) % 1;
		let open: string;
		if (depth === "16") open = ansi16(RAINBOW_16[Math.floor(at * RAINBOW_16.length)]!, false);
		else {
			const color = ink.night
				? (Bun.color(`hsl(${Math.round(at * 360)}, 95%, 60%)`, "hex") ?? "#ffffff")
				: RAINBOW_DAY[Math.floor(at * RAINBOW_DAY.length)]!;
			open = fgSgr(color, depth);
		}
		out += `${open}${chars[i]}`;
	}
	return `${out}${FG_OFF}${BOLD_OFF}`;
}
