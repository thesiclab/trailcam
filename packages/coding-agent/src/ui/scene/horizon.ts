/**
 * The horizon: a wide trail-camera photo in half-block pixels. Every thing stands on it as a
 * silhouette, the sasquatch stands by the one being worked on, and the moon wanes as the context
 * fills. Labels under the photo carry the same facts in words, so no fact lives in a colour.
 */
import { bgSgr, type ColorDepth, fgSgr } from "@thesiclab/trailcam-tui/theme/color";
import type { Theme } from "@thesiclab/trailcam-tui/theme/contract";
import { mixHex } from "@thesiclab/trailcam-utils/color";

/** What stands on the trail for a step: the silhouette says its kind. */
export type Shape =
	| "pine"
	| "pines"
	| "birch"
	| "cabin"
	| "tent"
	| "sign"
	| "stump"
	| "gate"
	| "lantern"
	| "tower"
	| "hill";
export type StepStatus = "running" | "waiting" | "done" | "failed" | "cancelled";

/** Keep the woods mostly trees. A chat keeps its landmark across tabs, renames and reordering. */
const LANDMARKS = ["pine", "pines", "birch", "pine", "cabin", "tower"] as const;
export function chatShape(id: string): Shape {
	return LANDMARKS[Number(Bun.hash(id) % BigInt(LANDMARKS.length))]!;
}

/** How a status reads in words under the photo and in lists: its mark and its color. */
export const MARKS: Readonly<Record<StepStatus, string>> = {
	running: "▸",
	waiting: "!",
	done: "✓",
	failed: "✗",
	cancelled: "–",
};
export const TONES: Readonly<Record<StepStatus, "accent" | "warn" | "good" | "bad" | "muted">> = {
	running: "accent",
	waiting: "warn",
	done: "good",
	failed: "bad",
	cancelled: "muted",
};
/** The same in a theme's color names, for the page under the photo. */
export const THEME_TONES: Readonly<Record<StepStatus, string>> = {
	running: "accent",
	waiting: "warning",
	done: "success",
	failed: "error",
	cancelled: "muted",
};

/** One thing on the horizon. */
export interface Thing {
	readonly shape: Shape;
	readonly status: StepStatus;
	/** How tall it is, 0 to 1. */
	readonly size: number;
	/** How much of it has grown, 0 to 1. */
	readonly grown: number;
	/** A light burns in it. */
	readonly lit: boolean;
	/** A job's trees, one for every step. */
	readonly trees?: readonly { readonly grown: number; readonly size: number; readonly failed: boolean }[];
}

export interface Palette {
	readonly depth: ColorDepth;
	readonly night: boolean;
	/** Base tint of the photo; also the contrasting ink on the selected tab. */
	readonly page: string;
	/** Text on the page. */
	readonly ink: string;
	readonly skyTop: string;
	readonly skyLow: string;
	readonly ridgeFar: string;
	readonly ridgeNear: string;
	readonly ground: string;
	/** A finished tree: its lit side and its shaded side. */
	readonly leaf: string;
	readonly shade: string;
	readonly bright: string;
	readonly wood: string;
	readonly faint: string;
	readonly light: string;
	readonly dead: string;
	readonly fur: string;
	readonly eye: string;
	readonly moon: string;
	readonly moonDark: string;
	/** Words on the photo's page. */
	readonly muted: string;
	/** The open place, and what runs. */
	readonly accent: string;
	readonly good: string;
	readonly bad: string;
	readonly warn: string;
}

const palettes = new WeakMap<Theme, Palette>();

export function paletteOf(theme: Theme): Palette {
	let out = palettes.get(theme);
	if (out) return out;
	const night = theme.dark;
	const page = night ? "#13282b" : "#f4f0db";
	const toward = (color: string, share: number) => mixHex(page, color, share);
	out = night
		? {
				depth: theme.depth,
				night,
				page,
				ink: "#f4f0d9",
				skyTop: toward("#050d12", 0.6),
				skyLow: toward("#6fa79a", 0.3),
				ridgeFar: toward("#6fa79a", 0.14),
				ridgeNear: toward("#050d12", 0.12),
				ground: toward("#050d12", 0.4),
				leaf: "#8cc39a",
				shade: "#4f8068",
				bright: "#d9efcf",
				wood: "#8a7a5c",
				faint: "#5f8a80",
				light: "#ffc247",
				dead: "#d08a72",
				fur: "#050b0d",
				eye: "#ffc247",
				moon: "#f8f5e9",
				moonDark: toward("#6fa79a", 0.16),
				muted: "#b6c8be",
				accent: "#f5d66d",
				good: "#ace0bf",
				bad: "#ffab92",
				warn: "#ffc982",
			}
		: {
				depth: theme.depth,
				night,
				page,
				ink: "#202e2b",
				skyTop: toward("#6d9fae", 0.42),
				skyLow: toward("#ffffff", 0.35),
				ridgeFar: toward("#5f8578", 0.24),
				ridgeNear: toward("#4b7362", 0.42),
				ground: toward("#4a4a2c", 0.42),
				leaf: "#3f7a52",
				shade: "#235236",
				bright: "#5c9a4c",
				wood: "#6b5334",
				faint: "#7b978a",
				light: "#d98a00",
				dead: "#9a4a36",
				fur: "#2a1d14",
				eye: "#ffd76a",
				moon: "#ffffff",
				moonDark: toward("#6d9fae", 0.62),
				muted: "#435956",
				accent: "#6a5000",
				good: "#285b40",
				bad: "#8a3527",
				warn: "#745007",
			};
	palettes.set(theme, out);
	return out;
}

/** She walks in two frames, turns to the camera when she needs you, and sits when all is quiet. */
const WALK = [
	`
.....##..
....####.
..######.
.#######.
##.####.#
#..####.#
...####..
..##.##..
.##...##.
##....###`,
	`
.....##..
....####.
..######.
.#######.
.#.####..
.#.####..
...####..
...###...
...####..
...##.##.`,
];
const FACING = `
...###...
..#####..
..#####..
.#######.
#########
#.#####.#
#.#####.#
..##.##..
..##.##..
.###.###.`;
const SITTING = `
...###...
..#####..
..#####..
.#######.
#########
##.###.##
.#######.
###...###`;
const rowsOf = (art: string): string[] => art.trim().split("\n");
const SPRITES = { walk: WALK.map(rowsOf), facing: rowsOf(FACING), sitting: rowsOf(SITTING) };
export const SASSY_WIDTH = 9;

export interface Walker {
	/** Screen column of her left edge. */
	readonly x: number;
	readonly pose: "walk" | "facing" | "sitting";
	readonly frame: number;
	/** Strength of the light on her, 0 to 1. */
	readonly glow: number;
}

export interface View {
	/** Home shows a session's landmark even when its status says it failed. */
	readonly home: boolean;
	readonly width: number;
	/** Terminal rows of the photo. */
	readonly rows: number;
	/** World column at the left edge. */
	readonly camera: number;
	/** Screen columns of the visible slots, shared with labels and click targets. */
	readonly at: readonly number[];
	readonly things: readonly Thing[];
	readonly selected: number | undefined;
	readonly walker: Walker | undefined;
	/** Lit share of the moon: the context that is left. */
	readonly moon: number;
	/** Columns each thing has to itself. */
	readonly slot: number;
	/** Which of its two shapes a fire has now. */
	readonly flame: 0 | 1;
}

/** A repeatable 0-to-1 number for `n`. */
function noise(n: number): number {
	const s = Math.sin(n * 127.1 + 311.7) * 43758.5453;
	return s - Math.floor(s);
}

/** The photo as `view.rows` terminal rows, each `view.width` cells. */
export function paintHorizon(view: View, p: Palette): string[] {
	const { width, camera } = view;
	const height = view.rows * 2;
	if (height === 0) return [];
	const px: string[] = Array.from({ length: width * height });
	const ground = height - 2;
	for (let y = 0; y < height; y++)
		px.fill(
			y >= ground ? p.ground : p.depth === "16" ? p.page : mixHex(p.skyTop, p.skyLow, (y / ground) ** 1.5),
			y * width,
			(y + 1) * width,
		);
	let top = 0;
	const set = (x: number, y: number, color: string): void => {
		const col = Math.round(x);
		if (col >= 0 && col < width && y >= top && y < height) px[y * width + col] = color;
	};

	if (p.night)
		for (let i = 0; i < width / 7; i++) set(noise(i) * width, Math.floor(noise(i + 900) * ground * 0.6), p.faint);

	// The moon hangs clear of the right edge; its lit part shrinks as the context fills.
	const r = height >= 20 ? 3.4 : 2.4;
	const mx = width - 11;
	const my = Math.ceil(r) + 1;
	for (let dy = -4; dy <= 4; dy++)
		for (let dx = -4; dx <= 4; dx++) {
			if (Math.hypot(dx, dy) > r) continue;
			const half = Math.sqrt(r * r - dy * dy);
			set(mx + dx, my + dy, dx >= half * (1 - 2 * view.moon) - 0.01 ? p.moon : p.moonDark);
		}

	// Two far tree lines: they pan slower than the trail.
	for (const [share, color, scale, seed] of [
		[0.25, p.ridgeFar, 0.62, 50],
		[0.5, p.ridgeNear, 0.2, 400],
	] as const) {
		for (let x = 0; x < width; x++) {
			const world = x + Math.round(camera * share);
			const tree = Math.floor(world / 5);
			// Never high enough to cover the moon.
			const tall = Math.min(ground - my - Math.ceil(r), ground * scale * (0.55 + 0.45 * noise(tree + seed)));
			const edge = Math.abs((((world % 5) + 5) % 5) - 2);
			for (let y = Math.round(ground - tall + edge * 1.7); y < ground; y++) set(x, y, color);
		}
	}

	const pine = (cx: number, h: number, lit: string, dark: string, room = 4): void => {
		const half = Math.min(room, 4, Math.max(1, Math.round(h / 3.2)));
		const crown = Math.max(1, h - 2);
		for (let y = 0; y < crown; y++) {
			const reach = Math.min(room, Math.max(0, Math.round((y / crown) * half + ((y % 3) - 1) * 0.6)));
			for (let dx = -reach; dx <= reach; dx++) set(cx + dx, ground - h + y, dx > 0 || reach === 0 ? lit : dark);
		}
		set(cx, ground - 1, p.wood);
		if (h > 2) set(cx, ground - 2, p.wood);
	};
	const box = (x: number, y: number, w: number, h: number, color: string): void => {
		for (let dy = 0; dy < h; dy++) for (let dx = 0; dx < w; dx++) set(x + dx, y + dy, color);
	};

	view.things.forEach((thing, index) => {
		const cx = Math.round(view.at[index]!);
		if (cx < -8 || cx > width + 8) return;
		const { shape, status, lit, trees } = thing;
		const busy = status === "running" || status === "waiting";
		const leaf = busy ? p.light : view.selected === index ? p.bright : p.leaf;
		const shade = busy ? mixHex(p.light, p.shade, 0.5) : view.selected === index ? p.leaf : p.shade;
		const room = ground - 2;
		const tall = Math.max(5, Math.round(room * (0.35 + 0.6 * thing.size)));
		const grown = Math.max(3, Math.round(tall * thing.grown));
		const small = Math.min(room, 7);
		// Built things rise from the ground as they progress.
		top = ["pine", "pines", "birch"].includes(shape) ? 0 : ground - Math.max(1, Math.ceil(room * thing.grown));
		if (status === "failed" && !view.home) {
			// A bare, broken tree.
			box(cx, ground - tall, 1, tall, p.dead);
			for (const [dy, side] of [
				[2, 1],
				[4, -1],
				[6, 1],
			] as const)
				if (dy < tall - 2) {
					set(cx + side, ground - tall + dy, p.dead);
					set(cx + side * 2, ground - tall + dy - 1, p.dead);
				}
		} else if (shape === "pine") pine(cx, grown, leaf, shade);
		else if (shape === "pines") {
			pine(cx - 3, Math.max(3, Math.round(grown * 0.62)), shade, shade);
			pine(cx + 3, Math.max(3, Math.round(grown * 0.74)), leaf, shade);
			pine(cx, grown, leaf, shade);
		} else if (shape === "birch") {
			const crown = Math.min(3, grown / 3);
			for (let y = ground - grown + 1; y < ground; y++) set(cx, y, (ground - y) % 4 === 2 ? p.wood : p.moon);
			for (let dy = -3; dy <= 3; dy++)
				for (let dx = -3; dx <= 3; dx++)
					if (Math.hypot(dx, dy * 0.85) <= crown)
						set(cx + dx, ground - grown + Math.round(crown) + dy, dx > 0 ? leaf : shade);
		} else if (shape === "cabin") {
			for (let y = 0; y < 3; y++) box(cx - 1 - y * 1.5, ground - small + y, 3 + y * 3, 1, shade);
			box(cx - 3, ground - small + 3, 7, small - 3, p.wood);
			box(cx - 1, ground - small + 4, 2, 2, lit ? p.light : p.ground);
		} else if (shape === "tent") {
			for (let y = 0; y < 5; y++)
				for (let dx = -y; dx <= y; dx++) set(cx - 1 + dx, ground - 5 + y, dx > 0 ? leaf : shade);
			box(cx - 1, ground - 2, 1, 2, p.ground);
			if (lit) {
				set(cx + 5, ground - 1, p.light);
				set(cx + 6, ground - 1, p.dead);
				set(cx + 5 + view.flame, ground - 2, p.light);
			}
		} else if (shape === "sign") {
			box(cx, ground - small, 1, small, p.wood);
			box(cx - 3, ground - small, 7, 3, leaf);
			box(cx - 2, ground - small + 1, 5, 1, p.ground);
		} else if (shape === "gate") {
			for (const x of [cx - 4, cx + 4]) box(x, ground - small + 1, 1, small - 1, p.wood);
			box(cx - 3, ground - small + 3, 7, 1, leaf);
			box(cx - 3, ground - 2, 7, 1, shade);
			for (const dx of [-2, 0, 2]) set(cx + dx, ground - 3, shade);
			if (lit) box(cx - 5, ground - small, 2, 2, p.light);
		} else if (shape === "lantern") {
			box(cx, ground - small + 2, 1, small - 2, p.wood);
			box(cx - 1, ground - small - 1, 3, 3, lit ? p.light : p.shade);
		} else if (shape === "tower") {
			const h = Math.min(room, 11);
			box(cx - 3, ground - h, 7, 1, shade);
			box(cx - 2, ground - h + 1, 5, 2, lit ? p.light : p.shade);
			box(cx - 3, ground - h + 3, 7, 1, p.wood);
			for (let y = ground - h + 4; y < ground; y++) {
				set(cx - 2, y, p.wood);
				set(cx + 2, y, p.wood);
				set(cx - 2 + ((y - ground + h) % 5), y, p.wood);
			}
		} else if (shape === "hill") {
			const h = Math.max(4, Math.round(room * 0.4));
			for (let y = 0; y < h; y++) {
				const reach = Math.round(5 * Math.sqrt(1 - ((h - 1 - y) / h) ** 2));
				for (let dx = -reach; dx <= reach; dx++) set(cx + dx, ground - h + y, dx > 1 ? leaf : shade);
			}
			if (lit) box(cx, ground - h - 2, 1, 2, p.light);
		} else {
			box(cx - 2, ground - 4, 5, 4, p.wood);
			box(cx - 2, ground - 4, 5, 1, leaf);
		}
		top = 0;
		if (trees) {
			// Home keeps the landmark behind the steps. Even the smallest slot leaves
			// two columns beside it for short saplings and failed steps.
			const right = cx + Math.ceil(view.slot / 2) - 2;
			const gap = trees.length > 1 ? Math.min(4, (right - cx - 3) / (trees.length - 1)) : 0;
			const start = Math.min(cx + 4, right - gap * (trees.length - 1));
			const chosen = view.selected === index;
			// A short step can share its column with a later sapling or the lantern post.
			// Paint the tallest failure in each column last, below the lantern light.
			let failures: Map<number, number> | undefined;
			trees.forEach((tree, i) => {
				const x = Math.round(start + i * gap);
				if (tree.grown === 0) {
					// Steps to come, where there is room to tell them apart.
					if (gap >= 2) box(x, ground - 2, 1, 2, p.faint);
					return;
				}
				const full = (ground - 2) * (0.3 + 0.5 * tree.size) * (0.8 + 0.2 * noise(i + index * 7));
				const h = Math.max(3, Math.round(full * tree.grown));
				const space = right + 1 - x;
				if (tree.failed) {
					failures ??= new Map();
					failures.set(x, Math.max(h, failures.get(x) ?? 0));
				} else if (tree.grown < 1) pine(x, h, p.light, mixHex(p.light, p.shade, 0.5), space);
				else pine(x, h, chosen ? p.bright : p.leaf, chosen ? p.leaf : p.shade, space);
			});
			const lantern =
				status === "waiting" ? Math.min(right, Math.round(start + (trees.length - 1) * gap) + 2) : undefined;
			if (lantern !== undefined) box(lantern, ground - 5, 1, 5, p.wood);
			failures?.forEach((h, x) => box(x, ground - h, 1, h, p.dead));
			if (lantern !== undefined) box(lantern - 1, ground - 8, 3, 3, p.light);
		}
	});

	if (view.walker) {
		const { pose, frame, glow } = view.walker;
		const art = pose === "walk" ? SPRITES.walk[frame % 2]! : SPRITES[pose];
		const left = Math.round(view.walker.x);
		const from = height - 1 - art.length;
		if (glow > 0)
			for (let y = 0; y < height; y++)
				for (let x = Math.max(0, left - 9); x < Math.min(width, left + SASSY_WIDTH + 9); x++) {
					const d = Math.hypot(x - left - 4, y - from - 4) / 12;
					if (d < 1) px[y * width + x] = mixHex(px[y * width + x]!, p.light, glow * (1 - d));
				}
		art.forEach((row, y) => {
			for (let x = 0; x < row.length; x++) if (row[x] === "#") set(left + x, from + y, p.fur);
		});
		const eyes = pose === "walk" ? [5, 7] : [3, 5];
		// Asleep when all is quiet: the eyes are there, without their shine.
		for (const x of eyes) set(left + x, from + 1, pose === "sitting" ? p.wood : p.eye);
	}

	const rows: string[] = [];
	for (let row = 0; row < view.rows; row++) {
		let out = "";
		let upper = "";
		let lower = "";
		for (let x = 0; x < width; x++) {
			const a = px[row * 2 * width + x]!;
			const b = px[(row * 2 + 1) * width + x]!;
			if (a !== upper) out += fgSgr((upper = a), p.depth);
			if (b !== lower) out += bgSgr((lower = b), p.depth);
			out += "▀";
		}
		rows.push(`${out}\x1b[0m`);
	}
	return rows;
}
