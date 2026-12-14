/**
 * The welcome card as one trail-camera photograph.
 *
 * A letterbox frame as wide as the terminal, Sassy on its right-third line, a clearing on the
 * left for the `TRAILCAM` wordmark and the tip, the camera's HUD on the top edge and the burned-in
 * stamp as the bottom edge. Sassy is lit by the IR flash. This module is the geometry and the
 * pixels; `styles/welcome/welcome.ts` paints them.
 *
 * Rules the layout keeps:
 * - first paint is final geometry: the intro changes colours, never a cell's place;
 * - one left edge: the wordmark and the tip start on the column the prompt's text does;
 * - trees only on wide frames, behind everything, never behind text or the figure.
 */
import type { Ink, InkRole } from "./palette";
import { isFur, type Layer, motionSmear, SASSY_STRIDE, SASSY_STRIDE_SMALL, type Sprite } from "./sassy";

/** Length of the intro: the camera trips, the flash fires and settles. */
export const EVIDENCE_INTRO_MS = 700;
/** Terminal rows of the photo above the stamp: the HUD edge, the wordmark under a blank row, and a tip. */
export const SCENE_ROWS = 10;
/** Pixel rows of the photo (two per terminal row). */
export const SCENE_PX = SCENE_ROWS * 2;
/** Narrowest frame that holds a scene; narrower shows the stamp alone. */
export const FRAME_MIN = 40;
/** Frames this wide get a treeline. */
const WOODS_MIN = 120;
/** Frames narrower than this use the small sprite. */
const SMALL_BELOW = 60;
/** Pixels of motion smear behind her (none when the photo is sharp). */
const SMEAR = 2;
/** Frame column the clearing starts on: the prompt's text column, one in from the frame's own. */
export const CLEAR_X = 2;
/** Columns kept clear between the clearing and the smear (2 keeps the wordmark in an 80-column fullscreen with its scrollbar). */
const CLEAR_GAP = 2;
/** Columns at the frame's right end the HUD badge and corner take on the top edge. */
const BADGE_ROOM = 10;
/** Narrowest clearing that holds the tip. */
export const TIP_MIN_MEASURE = 30;
/** Widest any tip wraps (today's measure). */
export const TIP_MEASURE = 72;
/** `TRAILCAM` in half-block capitals (6 px tall, 3 rows): the wordmark variant's logo. */
export const LETTERING: readonly string[] = [
	"▀▀█▀▀ █▀▀▀▄ ▄▀▀▀▄ ▀█▀ █     ▄▀▀▀▀ ▄▀▀▀▄ █▄ ▄█",
	"  █   █▀█▀  █▄▄▄█  █  █     █     █▄▄▄█ █ ▀ █",
	"  █   █  ▀▄ █   █ ▄█▄ █▄▄▄▄ ▀▄▄▄▄ █   █ █   █",
];
/** Columns of {@link LETTERING}. */
export const LETTERING_WIDTH = 45;

/** Where everything sits in a frame `width` columns wide. */
export interface Scene {
	/** Frame columns. */
	readonly width: number;
	readonly sprite: Sprite;
	/** Frame column of the sprite's left edge. */
	readonly spriteX: number;
	/** Pixel row of the sprite's top: every sprite stands on the ground row. */
	readonly spriteY: number;
	/** Smear pixels behind her: 0 when the photo is sharp. */
	readonly smear: number;
	/** Columns the clearing may use, from {@link CLEAR_X}; 0 when there is none. */
	readonly clearing: number;
	/** Whether the lettering heads the clearing. */
	readonly lettering: boolean;
	/** Whether the frame carries trees. */
	readonly woods: boolean;
}

/** The scene for a frame `width` columns wide, or undefined below {@link FRAME_MIN}. */
export function sceneFor(width: number, sharp: boolean): Scene | undefined {
	if (width < FRAME_MIN) return undefined;
	const sprite = width < SMALL_BELOW ? SASSY_STRIDE_SMALL : SASSY_STRIDE;
	const smear = sharp ? 0 : SMEAR;
	const rightmost = width - sprite.width - BADGE_ROOM;
	// The subject's centre on the right-third line: off-centre is what reads as a photo, not a logo.
	let spriteX = Math.min(rightmost, Math.round((width * 2) / 3 - sprite.width / 2));
	// The lettering takes the clearing when she can step right to make room for it, short of the badge.
	const letteringX = CLEAR_X + LETTERING_WIDTH + CLEAR_GAP + smear;
	const lettering = letteringX <= rightmost;
	if (lettering) spriteX = Math.max(spriteX, letteringX);
	return {
		width,
		sprite,
		spriteX,
		spriteY: SCENE_PX - sprite.height,
		smear,
		clearing: Math.max(0, Math.min(TIP_MEASURE, spriteX - smear - CLEAR_GAP - CLEAR_X)),
		lettering,
		woods: width >= WOODS_MIN,
	};
}

/** Frame columns the top edge's caption may reach: two short of her smear. */
export function captionLimit(scene: Scene): number {
	return scene.spriteX - scene.smear - 2;
}

/** A small seeded PRNG (mulberry32): the same woods all day, new woods tomorrow. */
function seeded(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** The date as a seed: `YYYYMMDD` in local time. */
export function daySeed(at: Date): number {
	return at.getFullYear() * 10000 + (at.getMonth() + 1) * 100 + at.getDate();
}

/** What the camera saw, per pixel, before the flash colours it. */
const enum Px {
	Clear = 0,
	Fur = 1,
	Eye = 2,
	Smear1 = 3,
	Smear2 = 4,
	Ground = 5,
	Tree = 6,
}

/**
 * The scene's pixels (`y * width + x`), independent of colour and of the intro.
 * `keepClear(x)` marks frame columns that must stay empty (text sits there).
 */
export function scenePixels(scene: Scene, seed: number, keepClear: (x: number) => boolean): Uint8Array {
	const { width, sprite, spriteX, spriteY, smear } = scene;
	const px = new Uint8Array(width * SCENE_PX);
	const random = seeded(seed);
	const groundRow = (SCENE_PX - 1) * width;
	const figureFrom = spriteX - smear - 3;
	const figureTo = spriteX + sprite.width + 2;
	const free = (x: number) => !keepClear(x) && (x < figureFrom || x > figureTo);

	if (scene.woods) {
		// An irregular far treeline: pines of mixed height, never behind the clearing or the figure.
		let x = 4 + Math.floor(random() * 4);
		while (x < width - 3) {
			const tall = 7 + Math.floor(random() * 7);
			const top = SCENE_PX - tall;
			const span = 1 + Math.floor(tall / 3.2);
			if (free(x - span) && free(x + span)) {
				for (let y = top; y < SCENE_PX - 1; y++) {
					const trunk = y >= SCENE_PX - 3;
					const half = trunk ? 0 : Math.min(span, Math.floor((y - top + 1) / 2.4));
					for (let dx = -half; dx <= half; dx++) px[y * width + x + dx] = Px.Tree;
				}
			}
			x += 5 + Math.floor(random() * 9);
		}
	}

	// The ground: an unbroken line under the woods; on a bare frame solid near her, broken up further out.
	const centre = spriteX + sprite.width / 2;
	for (let x = 1; x < width - 1; x++) {
		const solid = scene.woods || Math.abs(x - centre) < 16 * 0.9;
		if (!keepClear(x) && (solid || random() < 0.38)) px[groundRow + x] = Px.Ground;
	}

	if (smear > 0) {
		const layer: Layer = motionSmear(sprite, smear);
		for (let y = 0; y < layer.height; y++)
			for (let x = 0; x < layer.width; x++) {
				const k = layer.data[y * layer.width + x]!;
				if (k > 0) px[(spriteY + y) * width + spriteX + layer.offsetX + x] = k === 1 ? Px.Smear1 : Px.Smear2;
			}
	}

	for (let y = 0; y < sprite.height; y++)
		for (let x = 0; x < sprite.width; x++) if (isFur(sprite, x, y)) px[(spriteY + y) * width + spriteX + x] = Px.Fur;

	// The eyes sit in a dark cavity, never on fur: clear the face between and under them.
	for (const [ex, ey] of sprite.eyes) {
		px[(spriteY + ey) * width + spriteX + ex] = Px.Eye;
		px[(spriteY + ey + 1) * width + spriteX + ex] = Px.Clear;
	}
	if (sprite.eyes.length === 2) {
		const [[ax, ay], [bx]] = sprite.eyes as [readonly [number, number], readonly [number, number]];
		for (let x = ax + 1; x < bx; x++) {
			px[(spriteY + ay) * width + spriteX + x] = Px.Clear;
			px[(spriteY + ay + 1) * width + spriteX + x] = Px.Clear;
		}
	}
	return px;
}

/** Pixels below the ground the flash fires from: the camera stands a few steps in front of her. */
const FLASH_DEPTH = 5;
/** Pixel distance at which the flash's light runs out (falloff 1): just past the top of her head. */
const FLASH_REACH = 16 + FLASH_DEPTH + 1;

/** How the intro stands at one paint. */
export interface Exposure {
	/** Flash reach (1 at rest, 0 = dark before the flash: only the eyes show). */
	readonly flash: number;
}

/**
 * The colour role of every pixel. Brightness is distance from the flash, which fires from in front
 * of and below her feet; the smear and the trees stay scenery.
 */
export function sceneRoles(scene: Scene, px: Uint8Array, ink: Ink, exposure: Exposure): (InkRole | null)[] {
	const { width, sprite, spriteX } = scene;
	const roles: (InkRole | null)[] = new Array(px.length).fill(null);
	const centre = spriteX + sprite.width / 2;
	const { flash } = exposure;
	for (let y = 0; y < SCENE_PX; y++)
		for (let x = 0; x < width; x++) {
			const i = y * width + x;
			switch (px[i]) {
				case Px.Fur:
				case Px.Ground:
					roles[i] =
						flash <= 0
							? "far"
							: ink.falloff(Math.hypot(x - centre, SCENE_PX + FLASH_DEPTH - y) / FLASH_REACH / flash);
					break;
				case Px.Eye:
					roles[i] = "eye";
					break;
				case Px.Smear1:
					roles[i] = "grain";
					break;
				case Px.Smear2:
					roles[i] = "far";
					break;
				case Px.Tree:
					roles[i] = "trunk";
					break;
			}
		}
	return roles;
}
