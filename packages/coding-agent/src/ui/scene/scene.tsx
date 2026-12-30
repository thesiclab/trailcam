/** @jsxImportSource @thesiclab/trailcam-tui */
/**
 * The top of the fullscreen screen: the tabs, the trail-camera photo with one thing for each chat or page entry,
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
import { formatKeyHint } from "../keys/hints";
import type { Item17State } from "../../trailcam/item17-home";
import { fitStamp, stampTime } from "../welcome/stamp";
import { MARKS, type Palette, paintHorizon, paletteOf, SASSY_WIDTH, TONES, type Walker } from "./horizon";
import { AMBER, ON_AMBER } from "./lab";
import { hasTabOnlyFooter, type Place, PLACES, type Places, type Stand, textColumns } from "./page";
import { type Step, stepTitle, type StepView, viewStep } from "./steps";

/** The steps and which of them is picked; the tool pane keeps them. */
export interface Trail {
	readonly steps: Accessor<readonly Step[]>;
	/** Index of the picked step, -1 while following live. */
	readonly picked: Accessor<number>;
	/** Index of the step worked on last, -1 without one. */
	readonly current: Accessor<number>;
	/** One call or step is pinned. */
	readonly pinned: Accessor<boolean>;
	/** The pinned call can be attached to the draft. */
	readonly reference: Accessor<boolean>;
	/** The saved summary of the step made at `at`. */
	summary(at: number): string | undefined;
	pick(step: Step): void;
}

export interface SceneModel {
	readonly trail: Accessor<Trail | undefined>;
	/** The tabs and their pages; undefined until the session made them. */
	readonly places: Accessor<Places | undefined>;
	/** The open tab; the one the screen starts on while there are no pages yet. */
	readonly place: Accessor<Place>;
	/** What Item 17 says; undefined where it is not installed. */
	readonly item17: Accessor<Item17State | undefined>;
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
const SLOT_HOME = 32;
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
	kiosk: "Kiosk",
	item17: "Item 17",
	memory: "Memory",
	helpers: "Helpers",
};
/** What the ground says where nothing stands yet. */
const EMPTY: Readonly<Partial<Record<Place, string>>> = {
	chat: "Each open chat will stand here.",
	kiosk: "Your work, across chats.",
	helpers: "Each helper will pitch a tent here.",
};

function tabRow(node: UiNode, model: SceneModel, width: number, p: Palette, page: Palette, hits: Hit[]): string {
	const places = model.places();
	const open = model.place();
	const tabs = PLACES.map(place => {
		const flag = (place !== "chat" && places?.pages[place].flag?.()) || "";
		return { place, text: ` ${TITLES[place]}${flag ? ` ${flag}` : ""} ` };
	});
	// Too narrow for all: the open one stays in sight, with the ones after it.
	let wide = tabs.reduce((sum, { text }) => sum + visibleWidth(text) + 1, -1);
	while (wide > width - 2 && tabs[0]!.place !== open) wide -= visibleWidth(tabs.shift()!.text) + 1;
	let tab = "";
	for (const { place, text } of tabs) {
		if (tab) tab += " ";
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
	const quiet = (text: string): string => `${fgSgr(page.muted, p.depth)}${text}\x1b[39m`;
	const brand = bold("TRAILCAM");
	// Home is about every job: there only the model is said.
	const home = open === "home";
	const name = home ? undefined : facts?.sessionName;
	const title = name ? `${brand}  ${bold(truncate(name, 40))}` : brand;
	const place = facts ? path.basename(facts.cwd) : "";
	const branch = facts?.git?.branch ?? "";
	const says = facts?.model?.name ?? facts?.model?.id ?? "";
	const more = (home ? [[says], []] : [[place, branch, says], [place, branch], [place], []]).map(parts =>
		parts.filter(Boolean).join("  "),
	);
	const forms = [...more.map(text => (text ? `${title}  ${quiet(text)}` : title)), brand];
	const fits = forms.find(form => visibleWidth(tab) + visibleWidth(form) + 6 <= width);
	const row = ` ${tab}`;
	return bed(fits ? `${padTo(row, width - 2 - visibleWidth(fits))}${fits}` : row, width, "", page.ink, page);
}

function stampRow(
	model: SceneModel,
	trail: Trail | undefined,
	view: StepView | undefined,
	step: Step | undefined,
	number: number,
	stand: Stand | undefined,
	width: number,
	p: Palette,
): string {
	const waiting = model.waiting();
	const item17 = model.item17();
	const requests = item17?.approvals?.waiting.length ?? 0;
	const left: string[] = [];
	let jobsWaiting = 0;
	let jobsRunning = 0;
	let tracked = 0;
	const home = model.place() === "home";
	const kiosk = model.place() === "kiosk";
	if (stand && (home || kiosk || model.place() === "chat" || model.place() === "memory"))
		for (let i = stand.count() - 1; i >= 0; i--) {
			const row = stand.view(i);
			const { status } = row;
			if (status === "waiting") jobsWaiting++;
			else if (kiosk && row.tracked) tracked++;
			else if (status === "running") jobsRunning++;
		}
	const amber = waiting !== undefined || requests > 0 || jobsWaiting > 0;
	if (kiosk && jobsWaiting > 0) {
		const questions = `${jobsWaiting} question${jobsWaiting === 1 ? "" : "s"}`;
		left.push(`! NEEDS YOU  ${questions} waiting below`, `! NEEDS YOU  ${questions}`, "! NEEDS YOU");
	} else if (jobsWaiting > 0 && (home || !waiting)) {
		const chats = `${jobsWaiting} chat${jobsWaiting > 1 ? "s" : ""}`;
		left.push(
			`! NEEDS YOU  ${chats} waiting ${home ? "below" : "in the forest"}`,
			`! NEEDS YOU  ${chats}`,
			"! NEEDS YOU",
		);
	} else if (waiting) {
		const what = waiting.kind === "question" ? "a question" : "an approval";
		left.push(
			`! NEEDS YOU  ${what} is waiting ${model.place() === "memory" ? "in Chat" : "below"}`,
			`! NEEDS YOU  ${what}`,
			"! NEEDS YOU",
		);
	} else if (requests > 0) {
		const what = `${requests} Item 17 request${requests > 1 ? "s" : ""}`;
		left.push(`! NEEDS YOU  ${what} waiting for you`, `! NEEDS YOU  ${what}`, "! NEEDS YOU");
	} else if (kiosk && jobsRunning > 0) {
		left.push(
			`● RUNNING  ${jobsRunning} job${jobsRunning === 1 ? "" : "s"}${tracked ? ` · ${tracked} in flight` : ""}`,
			"● RUNNING",
		);
	} else if (kiosk && tracked > 0) {
		left.push(`● IN FLIGHT  ${tracked} work item${tracked === 1 ? "" : "s"}`, "● IN FLIGHT");
	} else if (jobsRunning > 0 && (home || !model.working())) {
		const jobs = `${jobsRunning} chat${jobsRunning > 1 ? "s" : ""} running`;
		left.push(`● WORKING  ${jobs}, nothing waits for you`, `● WORKING  ${jobs}`, "● WORKING");
	} else if (model.working()) {
		if (step && view?.status === "running") {
			const head = `● ${stampTime(new Date(view.startedAt), "clock")}  Step ${number}`;
			left.push(`${head}  ${stepTitle(step, trail?.summary(step.at))}`, head);
		} else left.push("● WORKING");
	} else
		left.push(
			"○ ALL QUIET  Nothing is running, nothing waits for you",
			"○ ALL QUIET  Nothing waits for you",
			"○ ALL QUIET",
		);
	const count = model.helpers();
	const helpers = count > 0 ? `${count} helper${count > 1 ? "s" : ""}` : "";
	const used = model.facts()?.context.percent;
	const context = used === undefined || used === null ? "" : `Context ${Math.max(0, Math.round(100 - used))}%`;
	// What Item 17 did not say is left out: a missing window is not a closed one.
	const time = (ms: number): string => stampTime(new Date(ms), "clock");
	const now = Date.now();
	const until = item17?.approvals?.windowUntil ?? 0;
	const window = item17?.approvals && (until > now ? time(until) : "closed");
	const lease = item17?.sas;
	const sas = !lease || (lease.on && lease.until <= now) ? undefined : lease.on ? "on" : "off";
	const right = [
		[
			helpers,
			window && (until > now ? `Window open until ${window}` : "Window closed"),
			sas && `Sas Mode ${sas}${lease?.on ? ` until ${time(lease.until)}` : ""}`,
			context && `${context} left`,
		],
		[helpers, window && `Window ${window}`, sas && `Sas ${sas}`, context],
		[helpers, sas && `Sas ${sas}`, context],
		[context],
	].map(parts => parts.filter(Boolean).join("   "));
	const room = width - 4;
	// The title is a sentence: cut it to what the right side leaves rather than drop it whole.
	if (!amber && left.length === 2 && step)
		left[0] = truncate(left[0]!, Math.max(1, room - visibleWidth(right[0]!) - 3));
	const body = fitStamp({ left, right }, room, 3);
	const [ink, paper] = amber ? [ON_AMBER, AMBER] : p.night ? ["#ecebe6", "#303237"] : ["#ffffff", "#131416"];
	return bed(amber ? bold(`  ${body}`) : `  ${body}`, width, paper, ink, p);
}

function paintScene(node: UiNode, cx: PaintContext): Block {
	const { model, motion } = termOf<SceneTerm>(node) as SceneTerm;
	const { width } = cx;
	// The photo keeps the theme's own light: only the page under it takes the lab's colors.
	const p = paletteOf(currentTheme());
	const page = paletteOf(cx.theme);
	const hits: Hit[] = [];
	const rows = [tabRow(node, model, width, p, page, hits)];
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
	const place = model.place();
	const asks = waiting !== undefined || (model.item17()?.approvals?.waiting.length ?? 0) > 0;
	const stand = places?.stand();
	const count = stand?.count() ?? 0;
	const picked = stand?.picked() ?? -1;
	const current = stand?.current?.() ?? -1;
	const still = cx.reduceMotion;

	// Whole slots only; with more steps than fit, two margins count the hidden ones.
	const fitsAll = count * SLOT_MIN <= width;
	const fit = fitsAll ? Math.max(1, count) : Math.max(1, Math.floor((width - 2 * EDGE) / SLOT_MIN));
	const slot = Math.min(
		place === "home" ? SLOT_HOME : SLOT_MAX,
		Math.max(SLOT_MIN, Math.floor((width - (fitsAll ? 0 : 2 * EDGE)) / fit)),
	);
	const shown = picked >= 0 ? picked : Math.max(0, current);
	const first = Math.max(0, Math.min(count - fit, shown - Math.floor(fit / 2)));
	const views = stand ? Array.from({ length: Math.min(fit, count - first) }, (_, i) => stand.view(first + i)) : [];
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
				: place === "home"
					? beside - Math.floor(slot / 2) + 1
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
			pose: moving ? "walk" : asks ? "facing" : working ? "walk" : "sitting",
			frame: moving ? Math.floor(clock / 180) % 2 : 0,
			glow: asks && !moving ? 0.55 : 0,
		};
		const used = model.facts()?.context.percent ?? 0;
		const view = {
			home: place === "home",
			width,
			rows: art,
			camera: motion.camera,
			at,
			things: views.map(({ shape, status, size, grown, lit, trees }) => ({
				shape,
				status,
				size,
				grown,
				lit,
				...(trees && { trees }),
			})),
			slot,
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
		`${fgSgr(page[key], page.depth)}${text}\x1b[39m`;
	let names = "";
	let marks = "";
	if (count === 0) names = `  ${color("muted", EMPTY[place] ?? "")}`;
	if (first > 0) {
		names = bold(`‹+${first}`);
		hits.push({ node, row: photoTop, col: 0, width: EDGE, height: art + 2, act: "pick", value: String(first - 1) });
	}
	views.forEach((view, i) => {
		const name = ` ${truncate(view.name, slot - 2)} `;
		const marked =
			place === "home" || place === "chat" || place === "memory" || place === "helpers" || view.status === "waiting";
		const fact = truncate(marked ? `${MARKS[view.status]} ${view.fact}` : view.fact, slot - 1);
		const words = first + i === picked ? inverse(bold(name)) : bold(name);
		names = padTo(names, at[i]! - Math.floor(visibleWidth(name) / 2)) + words;
		marks =
			padTo(marks, at[i]! - Math.floor(visibleWidth(fact) / 2)) + color(marked ? TONES[view.status] : "muted", fact);
		hits.push({
			node,
			row: photoTop,
			col: at[i]! - Math.floor(slot / 2),
			width: slot,
			height: art + 2,
			act: "pick",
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
			act: "pick",
			value: String(first + views.length),
		});
	}
	rows.push(bed(names, width, "", page.ink, page), bed(marks, width, "", page.ink, page));
	const busy = steps[busyAt];
	rows.push(stampRow(model, trail, busy && viewAt(busyAt), busy, busyAt + 1, stand, width, p));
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
				if (act === "pick") places?.pick(Number(event.value));
			}}
		/>
	);
}

/** What decides which keys work. */
export interface KeysModel {
	readonly place: Accessor<Place>;
	readonly trail: Accessor<Trail | undefined>;
	/** The input has the keys; a dialog in its place says its own. */
	readonly typing: Accessor<"empty" | "draft" | "page" | undefined>;
	readonly working: Accessor<boolean>;
	/** The tool calls: beside the chat, in its place, or hidden. */
	readonly pane: Accessor<"beside" | "over" | undefined>;
	readonly screen: Accessor<{ readonly columns: number; readonly rows: number }>;
	/** The keys that interrupt and that clear the draft, as they are bound. */
	readonly interrupt: Accessor<string | undefined>;
	readonly clear: Accessor<string | undefined>;
	press(key: string): void;
}

/** A key as it is shown, what it does, and the key a click presses. */
type KeyWord = readonly [shown: string, does: string, press?: string];

const NEXT_TAB: KeyWord = ["F2", "next tab", "f2"];

function keyWords(
	model: KeysModel,
	typing: "empty" | "draft" | "page" | undefined,
	working: boolean,
	reserveTrail = false,
): KeyWord[] {
	const place = model.place();
	if (hasTabOnlyFooter(place)) return [NEXT_TAB];
	const pane = model.pane();
	const chat = place === "chat";
	const keys: KeyWord[] = [];
	if (typing && place === "home") keys.push(["↑↓", "choose"], ["Enter", "open", "enter"]);
	else if (chat && typing === "draft") keys.push(["Enter", "send", "enter"]);
	else if (typing && place === "helpers") keys.push(["Enter", "show its chat", "enter"]);
	if (typing && (chat || place === "home")) keys.push(["Shift+F5", "new chat", "shift+f5"]);
	if (chat) {
		const trail = model.trail();
		const pinned = trail?.pinned() === true;
		if (typing) keys.push(["PgUp/PgDn", "scroll chat"]);
		keys.push(["Shift+F4", "Kiosk", "shift+f4"], ["Shift+F7/F8", "switch chats"]);
		if (trail && (reserveTrail || trail.steps().length)) keys.push(["F7/F8", "one call"]);
		if (pinned) keys.push(["F9", "live", "f9"]);
		if (pinned && pane) {
			keys.push(["Shift+PgUp/PgDn", "scroll calls"]);
			if (trail?.reference()) keys.push(["F10", "reference", "f10"]);
		}
	} else {
		if (place === "memory") keys.push(["Shift+F7/F8", "switch chats"]);
		else if (place !== "home") keys.push(["F7/F8", "previous or next"]);
		if (typing) keys.push([place === "home" ? "PgUp/PgDn" : "↑↓ PgUp/PgDn", "scroll"]);
	}
	const interrupt = model.interrupt();
	if (working && interrupt) keys.push([formatKeyHint(interrupt), "stop", interrupt]);
	keys.push(NEXT_TAB, ["F4", place === "home" ? "back to the chat" : "home", "f4"]);
	keys.push(["F3", "woods on/off", "f3"]);
	if (chat) keys.push(["F6", pane === "over" ? "chat" : "tool calls on/off", "f6"]);
	const clear = model.clear();
	if (typing && clear) {
		const shown = formatKeyHint(clear);
		keys.push(typing === "draft" ? [shown, "clear", clear] : [`${shown} twice`, "quit"]);
	}
	return keys;
}

/** `words` on as many rows of `width` as they need. */
function layKeys(words: readonly KeyWord[], width: number): { word: KeyWord; col: number }[][] {
	const rows: { word: KeyWord; col: number }[][] = [[]];
	let col = 0;
	for (const word of words) {
		const wide = visibleWidth(word[0]) + 1 + visibleWidth(word[1]);
		if (col > 0 && col + wide > width) {
			rows.push([]);
			col = 0;
		}
		rows.at(-1)!.push({ word, col });
		col += wide + 3;
	}
	return rows;
}

/** The line under the input and the keys that work right now, most useful first. */
defineRolePainter("col", "trailcam.keys", (node, cx) => {
	const model = termOf<{ model: KeysModel }>(node).model as KeysModel;
	const { theme, width } = cx;
	const { columns, rows: height } = model.screen();
	const beside = model.pane() === "beside";
	const middle = textColumns(columns, true).chat + 2;
	const line = beside ? `${"─".repeat(middle)}┴${"─".repeat(Math.max(0, width - middle - 1))}` : "─".repeat(width);
	const typing = model.typing();
	const working = model.working();
	// Reserve room for typing, a run and its first trail step so the input stays where it is.
	const states = typing && model.place() === "chat" ? (["empty", "draft"] as const) : [typing];
	const most = Math.max(
		...states.flatMap(state => [true, false].map(busy => layKeys(keyWords(model, state, busy, true), width).length)),
	);
	const room = height < 22 ? 1 : most;
	const laid = layKeys(keyWords(model, typing, working), width);
	const rows = [truncate(theme.fg("border", line), width, "")];
	const hits: Hit[] = [];
	for (let y = 0; y < room; y++) {
		let row = "";
		for (const { word, col } of laid[y] ?? []) {
			const [shown, does, press] = word;
			const text = `${theme.style("strong", shown)} ${theme.fg("muted", does)}`;
			if (press)
				hits.push({
					node,
					row: rows.length,
					col,
					width: visibleWidth(text),
					height: 1,
					act: "press",
					value: press,
				});
			row = padTo(row, col) + text;
		}
		rows.push(truncate(row, width));
	}
	return { rows, hits };
});

export function KeyRows(props: { readonly model: KeysModel }): JSXNode {
	return (
		<col
			role="trailcam.keys"
			term={{ model: props.model }}
			onAction={(act, event) => {
				if (act === "press" && event.value) props.model.press(event.value);
			}}
		/>
	);
}
