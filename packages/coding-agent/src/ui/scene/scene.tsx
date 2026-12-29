/** @jsxImportSource @thesiclab/trailcam-tui */
/**
 * The top of the fullscreen screen: the tabs, the trail-camera photo with one thing for each step,
 * their names, and the stamp that says how the job stands. Every fact in the photo is also in words.
 */
import { type Accessor, type JSXNode, type UiNode, untrack } from "@thesiclab/trailcam-tui";
import { type Block, defineRolePainter, type Hit, type PaintContext } from "@thesiclab/trailcam-tui/term/paint";
import { padTo, truncate, visibleWidth } from "@thesiclab/trailcam-tui/text/width";
import { bgSgr, fgSgr } from "@thesiclab/trailcam-tui/theme/color";
import { currentTheme } from "@thesiclab/trailcam-tui/theme/runtime";
import * as path from "node:path";
import type { BlockedStatus } from "../../utils/run-status";
import type { StatusFacts } from "../status/facts";
import { termOf } from "../styles/messages/fill";
import { fitStamp, stampTime } from "../welcome/stamp";
import { MARKS, type Palette, paintHorizon, paletteOf, SASSY_WIDTH, TONES, type Walker } from "./horizon";
import { AMBER, ON_AMBER } from "./lab";
import { type Place, PLACES, type Places, type Stand } from "./page";
import { type Step, stepTitle, type StepView, viewStep } from "./steps";

/** The steps and which of them is picked; the tool pane keeps them. */
export interface Trail {
	readonly steps: Accessor<readonly Step[]>;
	/** Index of the picked step, -1 while following live. */
	readonly picked: Accessor<number>;
	/** Index of the step worked on last, -1 without one. */
	readonly current: Accessor<number>;
	/** The saved summary of the step made at `at`. */
	summary(at: number): string | undefined;
	pick(step: Step): void;
}

export interface SceneModel {
	readonly trail: Accessor<Trail | undefined>;
	/** The tabs and their pages; undefined until the session made them. */
	readonly places: Accessor<Places | undefined>;
	readonly facts: Accessor<StatusFacts | undefined>;
	/** What on this screen waits for the user. */
	readonly waiting: Accessor<BlockedStatus | undefined>;
	readonly working: Accessor<boolean>;
	readonly helpers: Accessor<number>;
	/** The screen's rows; the photo's size goes by them, not by what is left over. */
	readonly screenRows: Accessor<number>;
	readonly folded: Accessor<boolean>;
}

/** Narrowest and widest spacing of steps, and the margin that counts the ones out of view. */
const SLOT_MIN = 12;
const SLOT_MAX = 17;
const EDGE = 5;
/** Rows beside the photo: tabs, names, facts, stamp. */
const WORDS = 4;

/** `text` on a `color` bed across `width` cells; resets inside it fall back to the bed and `ink`. */
function bed(text: string, width: number, color: string, ink: string, p: Palette): string {
	const open = `${bgSgr(color, p.depth)}${fgSgr(ink, p.depth)}`;
	return `${open}${padTo(truncate(text, width), width).replace(/\x1b\[(?:0|39|49)?m/g, `$&${open}`)}\x1b[0m`;
}

const bold = (text: string): string => `\x1b[1m${text}\x1b[22m`;
const inverse = (text: string): string => `\x1b[7m${text}\x1b[27m`;

/** Move `from` toward `to`, at least one column: half the way every `half` milliseconds. */
function ease(from: number, to: number, ms: number, half: number): number {
	if (Math.abs(to - from) <= 1) return to;
	const by = (to - from) * (1 - 0.5 ** (ms / half));
	return from + (by < 0 ? Math.min(-1, Math.floor(by)) : Math.max(1, Math.ceil(by)));
}

/** Where the camera and the sasquatch are between frames, and the last photo. */
class Motion {
	camera: number | undefined;
	walker = 0;
	at = 0;
	key = "";
	place: Place = "chat";
	photo: string[] = [];
}

interface SceneTerm {
	readonly model: SceneModel;
	readonly motion: Motion;
}

/** The photo's rows on a screen of `screen` rows, when `room` rows are free for the whole scene. */
function photoRows(screen: number, room: number, folded: boolean): number {
	const rows = folded || screen < 22 ? 0 : screen >= 44 ? 11 : screen >= 34 ? 9 : 6;
	return rows + WORDS <= room ? rows : 0;
}

const TITLES: Readonly<Record<Place, string>> = {
	home: "Home",
	chat: "Chat",
	changes: "Changes",
	item17: "Item 17",
	memory: "Memory",
	helpers: "Helpers",
};
/** What the ground says where nothing stands yet. */
const EMPTY: Readonly<Partial<Record<Place, string>>> = {
	chat: "Each step I take will stand here.",
	changes: "Each changed file will stand here.",
	helpers: "Each helper will pitch a tent here.",
};

function tabRow(node: UiNode, model: SceneModel, width: number, p: Palette, hits: Hit[]): string {
	const places = model.places();
	const open = places?.place() ?? "chat";
	const tabs = PLACES.map(place => {
		const flag = (place !== "chat" && places?.pages[place].flag?.()) || "";
		return { place, text: ` ${TITLES[place]}${flag ? ` ${flag}` : ""} ` };
	});
	// Too narrow for all: the open one stays in sight, with the ones after it.
	let wide = tabs.reduce((sum, { text }) => sum + visibleWidth(text), 0);
	while (wide > width - 2 && tabs[0]!.place !== open) wide -= visibleWidth(tabs.shift()!.text);
	let tab = "";
	for (const { place, text } of tabs) {
		hits.push({
			node,
			row: 0,
			col: 1 + visibleWidth(tab),
			width: visibleWidth(text),
			height: 1,
			act: "place",
			value: place,
		});
		tab += place === open ? `${bgSgr(p.accent, p.depth)}${fgSgr(p.page, p.depth)}${bold(text)}\x1b[0m` : text;
	}
	const facts = model.facts();
	const quiet = (text: string): string => `${fgSgr(p.muted, p.depth)}${text}\x1b[39m`;
	const brand = bold("TRAILCAM");
	const name = facts?.sessionName;
	const title = name ? `${brand}  ${bold(truncate(name, 40))}` : brand;
	const place = facts ? path.basename(facts.cwd) : "";
	const branch = facts?.git?.branch ?? "";
	const says = facts?.model?.name ?? facts?.model?.id ?? "";
	const more = [[place, branch, says], [place, branch], [place], []].map(parts => parts.filter(Boolean).join("  "));
	const forms = [...more.map(text => (text ? `${title}  ${quiet(text)}` : title)), brand];
	const fits = forms.find(form => visibleWidth(tab) + visibleWidth(form) + 6 <= width);
	const row = ` ${tab}`;
	return bed(fits ? `${padTo(row, width - 2 - visibleWidth(fits))}${fits}` : row, width, p.skyTop, p.ink, p);
}

function stampRow(
	model: SceneModel,
	trail: Trail | undefined,
	view: StepView | undefined,
	step: Step | undefined,
	number: number,
	width: number,
	p: Palette,
): string {
	const waiting = model.waiting();
	const left: string[] = [];
	if (waiting) {
		const what = waiting.kind === "question" ? "a question" : "an approval";
		left.push(`! NEEDS YOU  ${what} is waiting below`, `! NEEDS YOU  ${what}`, "! NEEDS YOU");
	} else if (model.working()) {
		if (step && view?.status === "running") {
			const head = `● ${stampTime(new Date(view.startedAt), "clock")}  Step ${number}`;
			left.push(`${head}  ${stepTitle(step, trail?.summary(step.at))}`, head);
		} else left.push("● WORKING");
	} else left.push("○ ALL QUIET  Nothing is running, nothing waits for you", "○ ALL QUIET");
	const count = model.helpers();
	const helpers = count > 0 ? `${count} helper${count > 1 ? "s" : ""}` : "";
	const used = model.facts()?.context.percent;
	const context = used === undefined || used === null ? "" : `Context ${Math.max(0, Math.round(100 - used))}%`;
	const right = [[helpers, context && `${context} left`], [helpers, context], [context]].map(parts =>
		parts.filter(Boolean).join("   "),
	);
	const room = width - 4;
	// The title is a sentence: cut it to what the right side leaves rather than drop it whole.
	if (!waiting && left.length === 2 && step)
		left[0] = truncate(left[0]!, Math.max(1, room - visibleWidth(right[0]!) - 3));
	const body = fitStamp({ left, right }, room, 3);
	const [ink, paper] = waiting ? [ON_AMBER, AMBER] : p.night ? ["#ecebe6", "#303237"] : ["#ffffff", "#131416"];
	return bed(waiting ? bold(`  ${body}`) : `  ${body}`, width, paper, ink, p);
}

function paintScene(node: UiNode, cx: PaintContext): Block {
	const { model, motion } = termOf<SceneTerm>(node) as SceneTerm;
	const { width } = cx;
	// The photo keeps the theme's own light: only the page under it takes the lab's colors.
	const p = paletteOf(currentTheme());
	const hits: Hit[] = [];
	const rows = [tabRow(node, model, width, p, hits)];
	const room = cx.height ?? Number.POSITIVE_INFINITY;
	if (room < WORDS) return { rows: rows.slice(0, room), hits: room > 0 ? hits : [] };
	const trail = model.trail();
	const steps = trail?.steps() ?? [];
	const busyAt = trail?.current() ?? -1;
	const waiting = model.waiting();
	const working = model.working();
	const now = (): number => cx.now();
	const viewAt = (index: number): StepView => viewStep(steps[index]!, waiting, now);
	const places = model.places();
	const place = places?.place() ?? "chat";
	const stand: Omit<Stand, "pick"> = places?.page()?.stand ?? {
		count: () => steps.length,
		picked: () => trail?.picked() ?? -1,
		current: () => busyAt,
		view: viewAt,
	};
	const count = stand.count();
	const picked = stand.picked();
	const current = stand.current?.() ?? -1;
	const still = cx.reduceMotion;

	// Whole slots only; with more steps than fit, two margins count the hidden ones.
	const fitsAll = count * SLOT_MIN <= width;
	const fit = fitsAll ? Math.max(1, count) : Math.max(1, Math.floor((width - 2 * EDGE) / SLOT_MIN));
	const slot = Math.min(SLOT_MAX, Math.max(SLOT_MIN, Math.floor((width - (fitsAll ? 0 : 2 * EDGE)) / fit)));
	const shown = picked >= 0 ? picked : Math.max(0, current);
	const first = Math.max(0, Math.min(count - fit, shown - Math.floor(fit / 2)));
	const views = Array.from({ length: Math.min(fit, count - first) }, (_, i) => stand.view(first + i));
	const left = Math.floor((width - views.length * slot) / 2);
	const at = views.map((_, i) => left + i * slot + Math.floor(slot / 2));

	const art = photoRows(model.screenRows(), room, model.folded());
	const photoTop = rows.length;
	if (art > 0) {
		// The camera slides over the ridges by the steps gone by; she stands before the current step.
		const cameraTo = first * slot;
		const beside = current >= first && current < first + views.length ? at[current - first]! : undefined;
		const walkerTo =
			beside === undefined
				? views.length > 0
					? width + 4
					: Math.floor((width - SASSY_WIDTH) / 2)
				: Math.max(0, beside - Math.floor((slot + SASSY_WIDTH) / 2));
		// Another tab is another photo: she does not walk there.
		if (still || motion.camera === undefined || motion.place !== place) {
			motion.place = place;
			motion.camera = cameraTo;
			motion.walker = walkerTo;
		}
		let moving = motion.camera !== cameraTo || motion.walker !== walkerTo;
		const clock = still || !(moving || working) ? 0 : cx.now();
		if (moving) {
			const passed = Math.min(Math.max(16, clock - motion.at), 250);
			motion.camera = ease(motion.camera, cameraTo, passed, 70);
			motion.walker = ease(motion.walker, walkerTo, passed, 200);
			moving = motion.camera !== cameraTo || motion.walker !== walkerTo;
		}
		motion.at = clock;
		const walker: Walker = {
			x: motion.walker,
			pose: moving ? "walk" : waiting ? "facing" : working ? "walk" : "sitting",
			frame: moving ? Math.floor(clock / 180) % 2 : 0,
			glow: waiting && !moving ? 0.55 : 0,
		};
		const used = model.facts()?.context.percent ?? 0;
		const view = {
			width,
			rows: art,
			camera: motion.camera,
			at,
			things: views.map(({ shape, status, size, grown, lit }) => ({ shape, status, size, grown, lit })),
			selected: picked >= first ? picked - first : undefined,
			walker,
			moon: Math.max(0, Math.min(1, 1 - used / 100)),
			// Only a tent has a fire: nothing else needs the photo drawn again for it.
			flame: (views.some(view => view.shape === "tent" && view.lit) ? Math.floor(clock / 220) % 2 : 0) as 0 | 1,
		};
		// Ticks come far more often than the photo changes.
		const key = JSON.stringify([view, p.night, p.depth]);
		if (key !== motion.key) {
			motion.key = key;
			motion.photo = paintHorizon(view, p);
		}
		rows.push(...motion.photo);
	}

	const color = (key: "accent" | "warn" | "good" | "bad" | "muted", text: string): string =>
		`${fgSgr(p[key], p.depth)}${text}\x1b[39m`;
	let names = "";
	let marks = "";
	if (count === 0) names = `  ${color("muted", EMPTY[place] ?? "")}`;
	if (first > 0) {
		names = bold(`‹+${first}`);
		hits.push({ node, row: photoTop, col: 0, width: EDGE, height: art + 2, act: "step", value: String(first - 1) });
	}
	views.forEach((view, i) => {
		const name = ` ${truncate(view.name, slot - 2)} `;
		const fact = truncate(`${MARKS[view.status]} ${view.fact}`, slot - 1);
		const words = first + i === picked ? inverse(bold(name)) : bold(name);
		names = padTo(names, at[i]! - Math.floor(visibleWidth(name) / 2)) + words;
		marks = padTo(marks, at[i]! - Math.floor(visibleWidth(fact) / 2)) + color(TONES[view.status], fact);
		hits.push({
			node,
			row: photoTop,
			col: at[i]! - Math.floor(slot / 2),
			width: slot,
			height: art + 2,
			act: "step",
			value: String(first + i),
		});
	});
	const after = count - first - views.length;
	if (after > 0) {
		names = padTo(names, width - EDGE) + bold(`+${after}›`);
		hits.push({
			node,
			row: photoTop,
			col: width - EDGE,
			width: EDGE,
			height: art + 2,
			act: "step",
			value: String(first + views.length),
		});
	}
	rows.push(bed(names, width, p.page, p.ink, p), bed(marks, width, p.page, p.ink, p));
	const busy = steps[busyAt];
	rows.push(stampRow(model, trail, busy && viewAt(busyAt), busy, busyAt + 1, width, p));
	return { rows, hits };
}

defineRolePainter("col", "trailcam.scene", paintScene);

export function Scene(props: { readonly model: SceneModel }): JSXNode {
	const term = { model: props.model, motion: new Motion() };
	return (
		<col
			role="trailcam.scene"
			term={term}
			onAction={(act, event) => {
				const places = untrack(props.model.places);
				if (act === "place") return places?.go(event.value as Place);
				if (places && untrack(places.page)) return places.pick(Number(event.value));
				const trail = untrack(props.model.trail);
				const step = trail && untrack(trail.steps)[Number(event.value)];
				if (step) trail.pick(step);
			}}
		/>
	);
}
