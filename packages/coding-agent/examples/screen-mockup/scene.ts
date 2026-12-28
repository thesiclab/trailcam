/**
 * The trail along the top of the station: one stretch of woods per job, on one ground line.
 *
 * - needs you: Sassy stands still, looks into the camera with lit eyes, inside focus brackets;
 * - moving: she walks from left to right as the job gets on;
 * - done: she has passed, her footprints are left;
 * - asleep: the moon.
 *
 * Every picture has the same words below it on the station, so nothing depends on it.
 */
import { SASSY_STRIDE_SMALL } from "../../src/ui/welcome/sassy";
import type { InkRole } from "../../src/ui/welcome/palette";
import type { Pen } from "./paper";
import type { Job } from "./sim";

export const SCENE_ROWS = 7;
const HEIGHT = SCENE_ROWS * 2;
const GROUND = HEIGHT - 1;

/** Mid-step: the legs pass each other. */
const PASSING = [
	...SASSY_STRIDE_SMALL.rows.slice(0, 8),
	"...######...",
	"...#####....",
	"....####....",
	"....#####...",
];
const MOON = [".##.", "##..", "##..", ".##."];

/** Columns of each job's stretch. */
export function stretch(width: number, count: number): number {
	return Math.floor(width / Math.max(1, count));
}

export function scene(jobs: readonly Job[], width: number, now: number, pen: Pen): string[] {
	const px: (InkRole | null)[] = Array.from({ length: width * HEIGHT }, () => null);
	/** Text drawn over the pixels: focus brackets. */
	const over = new Map<number, string>();
	const put = (x: number, y: number, role: InkRole | null): void => {
		if (x >= 0 && x < width && y >= 0 && y < HEIGHT) px[y * width + x] = role;
	};
	const each = stretch(width, jobs.length);

	const { width: wide, height: high, eyes } = SASSY_STRIDE_SMALL;
	jobs.forEach((job, index) => {
		const from = index * each;
		const state = job.state;
		const still = state === "waiting";
		const at = from + 2 + Math.round((each - wide - 4) * (still ? 0.5 : job.covered(now)));
		// Whole trees only, their branches high enough to walk under; low ones where the moon is.
		for (let x = from + 3, i = 0; x < from + each - 3; i++) {
			const roll = (job.number * 7919 + i * 104_729) % 97;
			const tall = 7 + (roll % (state === "asleep" ? 1 : 6));
			const top = GROUND - tall;
			// None inside the focus brackets.
			const hidden = still && x > at - 5 && x < at + wide + 4;
			for (let y = top; y < GROUND && !hidden; y++) {
				const half = y >= GROUND - 3 ? 0 : Math.min(2, Math.floor((y - top + 1) / 1.8));
				for (let dx = -half; dx <= half; dx++) put(x + dx, y, "trunk");
			}
			x += 6 + (roll % 8);
		}

		if (state === "asleep") {
			const left = from + Math.floor(each / 2) - 2;
			MOON.forEach((line, y) => [...line].forEach((c, x) => c === "#" && put(left + x, y + 1, "mid")));
			return;
		}
		if (state === "done") {
			for (let x = from + 2, i = 0; x < from + each - 3; x += 4, i++) {
				put(x, GROUND - 1 - (i % 2), "mid");
				put(x + 1, GROUND - 1 - (i % 2), "mid");
			}
			return;
		}

		const rows = still || at % 2 === 0 ? SASSY_STRIDE_SMALL.rows : PASSING;
		const top = GROUND - high;
		const fur = (x: number, y: number): boolean => rows[y]?.[x] === "#";
		for (let y = -1; y < high; y++)
			for (let x = -1; x <= wide; x++) {
				if (fur(x, y)) put(at + x, top + y, still ? (y < 5 ? "core" : "mid") : "edge");
				// A dark edge all round keeps her apart from the trees behind her.
				else if ([-1, 0, 1].some(d => fur(x + d, y - 1) || fur(x + d, y) || fur(x + d, y + 1)))
					put(at + x, top + y, null);
			}
		if (!still) return;
		for (const [x, y] of eyes) {
			put(at + x, top + y, "eye");
			put(at + x, top + y + 1, null);
		}
		put(at + 7, top + 2, null);
		put(at + 7, top + 3, null);
		const right = at + wide + 1;
		over.set(at - 2, "┌").set(right, "┐");
		over.set((SCENE_ROWS - 2) * width + at - 2, "└").set((SCENE_ROWS - 2) * width + right, "┘");
	});
	for (let x = 0; x < width; x++) put(x, GROUND, "edge");

	return Array.from({ length: SCENE_ROWS }, (_, r) => {
		let out = "";
		for (let x = 0; x < width; x++) {
			const mark = over.get(r * width + x);
			out += mark ? pen.lit(mark) : pen.ink.cell(px[r * 2 * width + x]!, px[(r * 2 + 1) * width + x]!);
		}
		return out;
	});
}
