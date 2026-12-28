/**
 * The Treeline screen, painted whole. The top is the photo with its places, names and stamp. Under
 * the stamp is a plain page in The SiC Lab's colors: home or one job, what needs the user, the
 * input and the keys.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { Block, Hit, PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { renderDiffHunks } from "@oh-my-pi/pi-tui/text/diff";
import { renderMarkdown } from "@oh-my-pi/pi-tui/text/markdown/render";
import { padTo, truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import { bgSgr, fgSgr } from "@oh-my-pi/pi-tui/theme/color";
import { type Theme, themeCacheId } from "@oh-my-pi/pi-tui/theme/contract";
import type { ResolvedTheme } from "@oh-my-pi/pi-tui/theme/theme";
import { fitStamp } from "../../src/ui/welcome/stamp";
import { type Palette, paintHorizon, paletteOf, SASSY_WIDTH, type Walker } from "./horizon";
import type { Job, PlayedCall, Section, Status, World } from "./job";
import { AMBER, type Lab, labOf, labTheme, ON_AMBER } from "./lab";
import {
	callSections,
	clock,
	EMPTY,
	HOME_PLACES,
	JOB_PLACES,
	lineCounts,
	type Place,
	seconds,
	statusOf,
	type Thing,
	thingsOf,
	WINDOW_CLOSES,
} from "./pages";

/** What the painter reads and, for scrolling and the camera, keeps between frames. */
export interface Model {
	world: World;
	/** The open job; undefined at home. */
	job: Job | undefined;
	place: Place;
	/** The thing whose page is open, by place; undefined in `chat` means the conversation. */
	picked: Partial<Record<Place, number>>;
	/** The job the user picked at home; undefined follows what needs them first. */
	chosen: Job | undefined;
	/** Rows scrolled: up from the end in the conversation, down from the top elsewhere. */
	scroll: number;
	/** Most rows the page can scroll: set by the painter. */
	scrollMax: number;
	/** Show every tool call beside the chat when the window is wide enough. */
	details: boolean;
	/** Whether the window has room for that, and the column of the line between the sides; set by the painter. */
	wide: boolean;
	divider: number;
	/** Rows the calls are scrolled: up from the newest while live, down from the top of a picked step. */
	calls: number;
	callsMax: number;
	/** Rows of all calls at the last paint, so new ones do not move what is being read. */
	callRows: number;
	/** Keep the picked job in view at home (off once the user scrolls). */
	follow: boolean;
	folded: boolean;
	/** The mockup plays with one job instead of several. */
	single: boolean;
	/** World column at the photo's left edge and where it is heading; set by the painter, moved by the clock. */
	camera: number;
	cameraTo: number;
	/** Her world column and where she is heading. */
	walker: number;
	walkerTo: number;
	draft: string;
}

/** The job home points at: the picked one, else what needs the user first. */
export const chosenJob = ({ world, chosen }: Model): Job | undefined => chosen ?? world.order[0];

/** Whether the open page can have the tool calls beside it, and whether it has. */
export const canSplit = ({ place, wide }: Model): boolean => place === "chat" && wide;
export const isSplit = (model: Model): boolean => model.details && canSplit(model);

/** Another job that waits while this one is open. */
export const waitsElsewhere = ({ world, job }: Model): Job | undefined =>
	job && world.waiting.find(other => other !== job);

const PLACE_NAMES: Readonly<Record<Place, string>> = {
	home: "Home",
	chat: "Chat",
	changes: "Changes",
	item17: "Item 17",
	memory: "Memory",
	helpers: "Helpers",
};
const MARKS: Readonly<Record<Status, string>> = {
	next: "·",
	running: "▸",
	waiting: "!",
	done: "✓",
	failed: "✗",
	denied: "✗",
	asleep: "☾",
};
/** Styles of a status under the photo, in the photo's theme. */
const TONES: Readonly<Record<Status, string>> = {
	next: "muted",
	running: "accent strong",
	waiting: "warning strong",
	done: "success",
	failed: "error",
	denied: "error",
	asleep: "muted",
};
/** Widest line of reading text. */
const MEASURE = 100;
/** Narrowest window whose chat is split: each side then has 65 columns, enough for most lines of code. */
const SPLIT_MIN = 140;
/** Columns between the two sides, the line in their middle included. */
const SPLIT_GAP = 5;
/** Narrowest spacing of things on the horizon, and the widest in a job and at home. */
const SLOT_MIN = 12;
const SLOT_MAX = 17;
const SLOT_HOME = 32;
/** Margin that holds the count of things out of view. */
const EDGE = 5;
/** Column the conversation's words start on, after the time and the name. */
const GUTTER = 17;
/** Columns before a job's words at home: the pointer, its mark and its name. */
const NAMES = 18;

/** `text` on a `color` bed across `width` cells; resets inside it fall back to the bed and `ink`. */
function bed(text: string, width: number, color: string, ink: string, p: Palette): string {
	const open = `${bgSgr(color, p.depth)}${fgSgr(ink, p.depth)}`;
	return `${open}${padTo(truncate(text, width), width).replace(/\x1b\[(?:0|39|49)?m/g, `$&${open}`)}\x1b[0m`;
}

/** A row under construction whose parts may be clicked. */
class Line {
	text = "";
	readonly hits: { col: number; width: number; act: string; value?: string }[] = [];
	get width(): number {
		return visibleWidth(this.text);
	}
	add(part: string, act?: string, value?: string): this {
		if (act) this.hits.push({ col: this.width, width: visibleWidth(part), act, ...(value ? { value } : {}) });
		this.text += part;
		return this;
	}
	/** Put `other` after this one, its clickable parts included. */
	join(other: Line): this {
		for (const hit of other.hits) this.hits.push({ ...hit, col: hit.col + this.width });
		this.text += other.text;
		return this;
	}
	/** Pad to column `col`. */
	to(col: number): this {
		this.text = padTo(this.text, col);
		return this;
	}
	/** This row moved right by `by` columns. */
	indent(by: number): this {
		for (const hit of this.hits) hit.col += by;
		this.text = " ".repeat(by) + this.text;
		return this;
	}
}

const line = (text = ""): Line => new Line().add(text);

/** Everything drawn under the stamp: the lab's colors and the few styles made of them. */
class Paper {
	readonly lab: Lab;
	readonly theme: Theme;
	readonly #p: Palette;

	constructor(theme: ResolvedTheme, p: Palette) {
		this.lab = labOf(theme);
		this.theme = labTheme(theme);
		this.#p = p;
	}
	ink(hex: string, text: string): string {
		return `${fgSgr(hex, this.#p.depth)}${text}\x1b[39m`;
	}
	strong(text: string): string {
		return `\x1b[1m${text}\x1b[22m`;
	}
	quiet(text: string): string {
		return this.ink(this.lab.muted, text);
	}
	accent(text: string): string {
		return this.ink(this.lab.accent, text);
	}
	link(text: string): string {
		return this.accent(`\x1b[4m${text}\x1b[24m`);
	}
	/** What needs the user. Amber text is too pale on white, so there it stands on its own fill. */
	amber(text: string): string {
		return this.theme.dark ? this.ink(AMBER, this.strong(text)) : this.#cap(text, AMBER, ON_AMBER);
	}
	/** A key that answers; it stays grey until an answer counts. */
	key(name: string, ready: boolean): string {
		return ready ? this.#cap(` ${name} `, AMBER, ON_AMBER) : this.#cap(` ${name} `, this.lab.faint, this.lab.ink);
	}
	rule(width: number, amber = false): Line {
		return line(this.ink(amber ? AMBER : this.lab.line, "─".repeat(width)));
	}
	mark(status: Status, mark = MARKS[status]): string {
		if (status === "waiting") return this.amber(mark);
		if (status === "running") return this.accent(mark);
		if (status === "done") return this.ink(this.lab.good, mark);
		return status === "failed" || status === "denied" ? this.ink(this.lab.bad, mark) : this.quiet(mark);
	}
	#cap(text: string, fill: string, ink: string): string {
		return `${bgSgr(fill, this.#p.depth)}${fgSgr(ink, this.#p.depth)}\x1b[1m${text}\x1b[0m`;
	}
}

const markdownRows = new Map<string, readonly string[]>();

function markdown(source: string, width: number, { theme }: Paper, stream = false): readonly string[] {
	const options = { theme, colorful: false };
	if (stream) return renderMarkdown(source, width, { ...options, stream });
	const key = `${themeCacheId(theme)}|${width}|${source}`;
	let rows = markdownRows.get(key);
	if (!rows) {
		if (markdownRows.size > 200) markdownRows.clear();
		markdownRows.set(key, (rows = renderMarkdown(source, width, options)));
	}
	return rows;
}

/** The line that names a call: how it stands, what it is and how long it took. */
function callHead({ call, status, ms }: PlayedCall, width: number, paper: Paper): Line[] {
	const held = status === "waiting" ? "needs you" : status === "denied" ? "denied" : seconds(ms);
	const mark = paper.mark(status, status === "waiting" && call.tool === "Ask" ? "?" : undefined);
	let said = `${paper.quiet(call.tool)} ${call.what}`;
	if (call.file && status === "done") {
		const { added, removed } = lineCounts(call.file);
		said += `  ${paper.ink(paper.lab.good, `+${added}`)} ${paper.ink(paper.lab.bad, `-${removed}`)}`;
	}
	return wrap(said, width - held.length - 4).map((row, i) =>
		i === 0
			? line(`${mark} ${row}`)
					.to(width - held.length)
					.add(paper.quiet(held))
			: line(`  ${row}`),
	);
}

function sectionRows(section: Section, width: number, paper: Paper): Line[] {
	switch (section.kind) {
		case "text":
			return markdown(section.text, width, paper).map(row => line(row));
		case "call":
			return callHead(section.played, width, paper);
		case "output":
			return section.text.split("\n").flatMap(row => {
				const status = row.startsWith("✓")
					? "done"
					: row.startsWith("✗")
						? "failed"
						: row.startsWith("▸")
							? "running"
							: undefined;
				const rows = wrap(status ? `${paper.mark(status)}${row.slice(1)}` : paper.quiet(row), width - 2);
				return rows.map(part => line(`  ${part}`));
			});
		case "facts": {
			const label = Math.min(24, Math.floor(width / 3), Math.max(...section.rows.map(([name]) => name.length)));
			return section.rows.flatMap(([name, value]) =>
				wrap(value, width - label - 3).map((row, i) =>
					line(padTo(i === 0 ? paper.quiet(truncate(name, label)) : "", label + 3) + row),
				),
			);
		}
		case "diff": {
			const { hunks, path } = section.file;
			return renderDiffHunks(hunks, width, { theme: paper.theme, path }).map(row => line(row));
		}
	}
}

function pageRows(thing: Thing, width: number, paper: Paper): Line[] {
	const rows = wrap(paper.strong(thing.title), width).map(row => line(row));
	if (thing.about) for (const row of wrap(paper.quiet(thing.about), width)) rows.push(line(row));
	rows.push(...blocks(thing.page(), width, paper));
	return rows;
}

/** `sections`, each after an empty row; what a call printed or changed belongs to the line above it. */
function blocks(sections: readonly Section[], width: number, paper: Paper): Line[] {
	const rows: Line[] = [];
	let above: Section["kind"] | undefined;
	for (const section of sections) {
		if (above !== "call" || (section.kind !== "output" && section.kind !== "diff")) rows.push(line());
		rows.push(...sectionRows(section, width, paper));
		above = section.kind;
	}
	return rows;
}

/** Every call of the job so far, under the step it belongs to. */
function streamRows(job: Job, width: number, paper: Paper): Line[] {
	const rows: Line[] = [];
	job.spec.steps.forEach((step, index) => {
		if (job.status[index] === "next") return;
		if (rows.length > 0) rows.push(line());
		rows.push(line().add(paper.strong(truncate(step.title, width)), "thing", String(index)));
		rows.push(...blocks(callSections(job, index), width, paper));
	});
	return rows.length > 0 ? rows : [line(paper.quiet("Every tool call shows here as it happens."))];
}

/** `space` rows of `body` from row `top`; the first or last one says when there is more past it. */
function windowed(body: readonly Line[], top: number, space: number, paper: Paper): Line[] {
	const below = body.length - top - space;
	return Array.from({ length: space }, (_, i) => {
		if (i === space - 1 && below > 0) return line(paper.quiet(`↓ ${below + 1} more lines`));
		if (i === 0 && top > 0) return line(paper.quiet(`↑ ${top + 1} earlier lines`));
		return body[top + i] ?? line();
	});
}

/** The right side of a split chat: every call as it happens, or those of the picked step. */
function detailRows(
	model: Model,
	job: Job,
	thing: Thing | undefined,
	width: number,
	height: number,
	paper: Paper,
): Line[] {
	const body = thing ? pageRows(thing, width, paper) : streamRows(job, width, paper);
	const space = Math.max(1, height - 2);
	model.callsMax = Math.max(0, body.length - space);
	if (!thing) {
		if (model.calls > 0) model.calls += Math.max(0, body.length - model.callRows);
		model.callRows = body.length;
	}
	model.calls = Math.min(model.calls, model.callsMax);
	let head: Line;
	if (thing) {
		const live = `${paper.strong("Esc")} ${paper.quiet("live")}`;
		head = line(paper.quiet(`Step ${model.picked.chat! + 1} of ${job.spec.steps.length}`))
			.to(width - visibleWidth(live))
			.add(live, "back");
	} else {
		const count = job.spec.steps.reduce((sum, _, index) => sum + job.calls(index).length, 0);
		const up = model.calls > 0;
		head = line(paper.quiet(`Tool calls, ${up ? "scrolled up" : job.ended ? `all ${count} of this job` : "live"}`));
		const live = `${paper.strong("→")} ${paper.quiet(job.ended ? "newest" : "live")}`;
		if (up) head.to(width - visibleWidth(live)).add(live, "live");
	}
	return [head, line(), ...windowed(body, thing ? model.calls : model.callsMax - model.calls, space, paper)];
}

function chatRows(job: Job, width: number, paper: Paper): Line[] {
	const { steps } = job.spec;
	const wide = width >= 84;
	const lead = wide ? GUTTER : 0;
	const measure = width - lead;
	const rows: Line[] = [];
	for (const message of job.messages) {
		if (rows.length > 0) rows.push(line());
		if (message.walked) {
			const [from, to] = message.walked;
			const row = line(paper.quiet("Walked "));
			for (let i = from; i <= to; i++) {
				const status = job.status[i]!;
				row.add(" ").add(`${paper.mark(status)} ${paper.quiet(steps[i]!.name)}`, "thing", String(i));
				if (i < to) row.add(" ");
			}
			rows.push(row.indent(lead), line());
		}
		const mine = message.who === "you";
		const name = mine ? paper.strong("You") : paper.accent(paper.strong("Trailcam"));
		const head = `${paper.quiet(clock(job.wall(message.born)))}  ${name}`;
		const shown = job.shown(message);
		const body = mine
			? wrap(paper.strong(shown), measure)
			: markdown(shown, measure, paper, shown.length < message.text.length);
		if (!wide) rows.push(line(head));
		body.forEach((row, i) => rows.push(line((wide ? padTo(i === 0 ? head : "", GUTTER) : "") + row)));
	}
	const at = job.current;
	if (at !== undefined && job.status[at] === "running") {
		const step = steps[at]!;
		const now = `${paper.mark("running")} ${paper.strong(step.title)}  ${paper.quiet(step.doing)}`;
		rows.push(line(), line().add(truncate(now, measure), "thing", String(at)).indent(lead));
	}
	return rows;
}

/** The answers to what `job` asks; `brief` leaves out what the chat already says. */
function answerRows(model: Model, job: Job, width: number, airy: boolean, paper: Paper, brief = false): Line[] {
	const { ask } = job;
	if (!ask) return [];
	const ready = model.world.ready(job);
	const id = String(model.world.jobs.indexOf(job));
	if (ask.kind === "question") {
		const label = Math.max(...ask.options.map(option => option.label.length));
		const fits = ask.options.every(option => label + 8 + visibleWidth(option.why) <= width);
		const rows = ask.options.flatMap((option, i) => {
			const row = line().add(
				`${paper.key(String(i + 1), ready)}  ${padTo(option.label, label)}`,
				"answer",
				`${id}:${i}`,
			);
			if (fits) return [row.add(`   ${paper.quiet(option.why)}`, "answer", `${id}:${i}`)];
			// No room beside the answer: the reason goes under it, whole.
			return [row, ...wrap(option.why, width - 5).map(part => line(`     ${paper.quiet(part)}`))];
		});
		// At home the input starts a new job; in a job it takes the answer itself.
		if (!model.job && airy) rows.push(line());
		if (!model.job) rows.push(line(paper.quiet("To answer in your own words, open the job.")));
		return rows;
	}
	return [
		...wrap(paper.strong(ask.command), width - 2).map((row, i) => line((i === 0 ? paper.quiet("$ ") : "  ") + row)),
		...(brief ? [] : wrap(paper.quiet(ask.detail), width).map(row => line(row))),
		...(airy ? [line()] : []),
		line()
			.add(`${paper.key("Ctrl+Q", ready)}  Approve`, "approve", id)
			.add("    ")
			.add(`${paper.key("Ctrl+X", ready)}  Deny`, "deny", id)
			.add("    ")
			.add(job.files().length > 0 && model.place !== "changes" ? paper.link("See the changes") : "", "look", id),
	];
}

const askMark = (job: Job): string => (job.ask?.kind === "question" ? "?" : "!");

/** What waits, over the input in every place of a job: another job in one line, then this job's ask. */
function dockRows(model: Model, width: number, airy: boolean, brief: boolean, paper: Paper): Line[] {
	const { world, job } = model;
	const other = waitsElsewhere(model);
	const rows: Line[] = [];
	if (other) {
		const more = world.waiting.length - (job?.ask ? 2 : 1);
		const name = `${other.spec.name}${more > 0 ? ` and ${more} more` : ""}`;
		const go = `${paper.strong("Ctrl+N")} ${paper.quiet("go there")}`;
		const said = `${paper.amber(askMark(other))} ${paper.strong(name)}  ${other.ask!.title}`;
		const room = width - visibleWidth(go) - 2;
		rows.push(line().add(padTo(truncate(said, room), room + 2) + go, "next"));
	}
	if (job?.ask) {
		if (other) rows.push(paper.rule(width));
		const title = wrap(paper.strong(job.ask.title), width - 2);
		rows.push(...title.map((row, i) => line((i === 0 ? `${paper.amber(askMark(job))} ` : "  ") + row)));
		if (airy) rows.push(line());
		rows.push(...answerRows(model, job, width - 2, airy, paper, brief).map(row => row.indent(2)));
	}
	return rows;
}

const waited = (ms: number): string => (ms < 60_000 ? `${Math.floor(ms / 1000)}s` : `${Math.floor(ms / 60_000)} min`);

/** Home: every job, what needs the user first and open to answer. `at` is where the picked one is. */
function homeRows(
	model: Model,
	width: number,
	airy: boolean,
	paper: Paper,
): { rows: Line[]; at: readonly [number, number] } {
	const { world } = model;
	const chosen = chosenJob(model);
	const rows: Line[] = [];
	let at: readonly [number, number] = [0, 0];
	if (airy)
		rows.push(line(`${paper.strong("Treeline")}  ${paper.quiet("a screen for Trailcam, by The SiC Lab")}`), line());
	const entry = (job: Job, said: string, right: string): void => {
		const from = rows.length;
		const status = statusOf(job);
		const mine = job === chosen;
		const id = String(world.jobs.indexOf(job));
		const name = truncate(job.spec.name, NAMES - 6);
		const row = line(mine ? paper.accent("› ") : "  ")
			.add(`${paper.mark(status, job.ask ? askMark(job) : undefined)} `)
			.add(mine ? paper.accent(paper.strong(name)) : paper.strong(name))
			.to(NAMES);
		const room = width - NAMES - visibleWidth(right) - 2;
		const open = mine && job.ask !== undefined;
		const [first = "", ...rest] = open ? wrap(said, room).map(part => paper.strong(part)) : [truncate(said, room)];
		row.add(first).to(width - visibleWidth(right));
		rows.push(line().add(row.text + paper.quiet(right), "open", id));
		for (const more of rest) rows.push(line(" ".repeat(NAMES) + more));
		if (open) {
			const inset = width >= 84 ? NAMES : 4;
			if (airy) rows.push(line());
			rows.push(...answerRows(model, job, width - inset, airy, paper).map(answer => answer.indent(inset)));
			if (airy) rows.push(line());
		}
		if (mine) at = [from, rows.length];
	};
	const section = (name: string, jobs: readonly Job[], add: (job: Job) => void): void => {
		if (jobs.length === 0) return;
		if (rows.length > 0 && rows.at(-1)!.text !== "" && airy) rows.push(line());
		rows.push(line(`  ${name}`));
		for (const job of jobs) add(job);
	};
	const { waiting, live } = world;
	section(paper.amber("Needs you"), waiting, job =>
		entry(job, job.ask!.title, `waiting ${waited(job.now - job.askedAt)}`),
	);
	if (waiting.length === 0) rows.push(line(`  ${paper.quiet("Nothing needs you.")}`));
	section(
		paper.quiet("Running"),
		live.filter(job => job.state === "running"),
		job => {
			const now = job.current;
			const step = now === undefined ? undefined : job.spec.steps[now]!;
			const said = step ? `${step.title}  ${paper.quiet(step.doing)}` : paper.quiet("writing to you");
			const helpers = job.helpersRunning;
			const with_ = helpers > 0 && width >= 84 ? `${helpers} helper${helpers > 1 ? "s" : ""}, ` : "";
			entry(job, said, `${with_}step ${job.newest + 1} of ${job.spec.steps.length}`);
		},
	);
	section(
		paper.quiet("Resting"),
		live.filter(job => job.state === "done" || job.state === "asleep"),
		job =>
			entry(
				job,
				paper.quiet(job.spec.outcome(job)),
				job.state === "asleep" ? `wakes ${job.spec.wakes}` : `ended ${clock(job.wall(job.stamp))}`,
			),
	);
	return { rows, at };
}

/** The keys that work right now, most useful first, on as many rows as they need. */
function keyRows(model: Model, width: number, paper: Paper): Line[] {
	const { place, job } = model;
	const typing = model.draft !== "";
	const split = isSplit(model);
	const keys: [string, string, string?][] = [];
	if (place === "home") {
		if (typing) keys.push(["Enter", "start this job", "send"]);
		else keys.push(["↑↓", "choose"], ["Enter", "open", "send"]);
	} else {
		if (typing)
			keys.push(["Enter", !job ? "start this job" : job.ask?.kind === "question" ? "answer" : "send", "send"]);
		else keys.push(["←→", "walk the trail"], ["↑↓", split ? "scroll chat" : "scroll"]);
		if (split) keys.push(["PgUp/PgDn", "scroll calls"]);
		const picked = model.picked.chat !== undefined && place === "chat";
		keys.push(["Esc", !picked ? "home" : split ? "live" : "chat", "back"]);
	}
	keys.push(["Tab", "places", "tab"], ["F2", paper.theme.dark ? "day" : "night", "theme"]);
	keys.push(["F3", "woods on/off", "fold"]);
	keys.push(["F4", model.single ? "five jobs" : "one job", "single"]);
	keys.push(["F5", "replay", "replay"]);
	if (canSplit(model)) keys.push(["F6", "tool calls on/off", "details"]);
	keys.push(["Ctrl+C", typing ? "clear" : "quit", "quit"]);
	const rows = [line()];
	for (const [key, label, act] of keys) {
		const part = `${paper.strong(key)} ${paper.quiet(label)}`;
		let row = rows.at(-1)!;
		if (row.width + 3 + visibleWidth(part) > width) rows.push((row = line()));
		row.add(row.text === "" ? "" : "   ").add(part, act);
	}
	return rows;
}

function stampRow(model: Model, width: number, p: Palette): string {
	const { world, job } = model;
	const left: string[] = [];
	const at = job?.current;
	const waiting = job ? job.ask !== undefined : world.waiting.length > 0;
	if (!job) {
		const count = world.waiting.length;
		const moving = world.live.filter(each => each.state === "running").length;
		const jobs = `${moving} job${moving === 1 ? "" : "s"} running`;
		if (count > 0) left.push(`! NEEDS YOU  ${count} job${count > 1 ? "s are" : " is"} waiting below`, "! NEEDS YOU");
		else if (moving > 0) left.push(`● WORKING  ${jobs}, nothing waits for you`, `● WORKING  ${jobs}`, "● WORKING");
	} else if (job.ask) {
		const what = job.ask.kind === "question" ? "a question" : "an approval";
		left.push(`! NEEDS YOU  ${what} is waiting below`, `! NEEDS YOU  ${what}`, "! NEEDS YOU");
	} else if (at !== undefined) {
		const step = `● ${clock(job.wall(job.stamp))}  Step ${at + 1} of ${job.spec.steps.length}`;
		left.push(`${step}  ${job.spec.steps[at]!.title}`, step);
	} else if (job.moving) left.push("● WORKING");
	if (left.length === 0)
		left.push(
			"○ ALL QUIET  Nothing is running, nothing waits for you",
			"○ ALL QUIET  Nothing waits for you",
			"○ ALL QUIET",
		);
	const running = job?.helpersRunning ?? 0;
	const helpers = running > 0 ? `${running} helper${running > 1 ? "s" : ""}   ` : "";
	const context = job ? `   Context ${Math.round(job.context * 100)}%` : "";
	const right = [
		`${helpers}Window open until ${WINDOW_CLOSES}   Sas Mode off${context && `${context} left`}`,
		`${helpers}Window ${WINDOW_CLOSES}   Sas off${context}`,
		`${helpers}Sas off${context}`,
		context.trim() || "Sas off",
	];
	const body = fitStamp({ left, right }, width - 4, 3);
	const [ink, paper] = waiting ? [ON_AMBER, AMBER] : p.night ? ["#ecebe6", "#303237"] : ["#ffffff", "#131416"];
	return bed(`${waiting ? "\x1b[1m" : ""}  ${body}`, width, paper, ink, p);
}

export function paintScreen(node: UiNode, cx: PaintContext, model: Model, theme: ResolvedTheme): Block {
	const width = cx.width;
	const height = cx.height ?? 24;
	const p = paletteOf(theme);
	const paper = new Paper(theme, p);
	const { world, job, place } = model;
	const rows: string[] = [];
	const hits: Hit[] = [{ node, row: 0, col: 0, width, height }];
	const push = (row: Line, inset: number, color: string, ink = p.ink): void => {
		for (const hit of row.hits) hits.push({ ...hit, node, row: rows.length, col: hit.col + inset, height: 1 });
		rows.push(bed(" ".repeat(inset) + row.text, width, color, ink, p));
	};

	// Places on the left, the job and its project on the right.
	const head = line();
	(job ? JOB_PLACES : HOME_PLACES).forEach((name, i) => {
		const count = name === "changes" ? job!.files().length : name === "helpers" ? job!.helpersRunning : 0;
		const asks = world.waiting.some(each => each.ask?.kind === "approval" && (!job || each === job));
		const flag = name === "item17" && asks ? " !" : count > 0 ? ` ${count}` : "";
		const label = ` ${PLACE_NAMES[name]}${flag} `;
		if (i > 0) head.add(" ");
		head.add(name === place ? theme.style("accent strong inverse", label) : theme.fg("text", label), "place", name);
	});
	const brand = theme.style("strong", "TRAILCAM");
	const title = job ? `${brand}  ${theme.style("strong", job.spec.name)}` : brand;
	const project = job
		? [
				`${title}  ${theme.fg("muted", `${job.spec.project}  ${job.spec.branch(job)}  Claude Opus 5.6`)}`,
				`${title}  ${theme.fg("muted", `${job.spec.project}  ${job.spec.branch(job)}`)}`,
				`${title}  ${theme.fg("muted", job.spec.project)}`,
				title,
				theme.style("strong", job.spec.name),
			]
		: [`${brand}  ${theme.fg("muted", "Claude Opus 5.6")}`, brand];
	const fits = project.find(form => head.width + visibleWidth(form) + 6 <= width);
	if (fits) head.to(width - 3 - visibleWidth(fits)).add(fits);
	push(head, 1, p.skyTop);

	// The horizon.
	const things = thingsOf(place, world, job);
	const home = place === "home";
	const fitsAll = things.length * SLOT_MIN <= width;
	// More things than fit: whole slots only, between two margins that count the hidden ones.
	const fit = fitsAll ? Math.max(1, things.length) : Math.floor((width - 2 * EDGE) / SLOT_MIN);
	const slot = Math.min(
		home ? SLOT_HOME : SLOT_MAX,
		Math.max(SLOT_MIN, Math.floor((width - (fitsAll ? 0 : 2 * EDGE)) / fit)),
	);
	const span = things.length * slot;
	const at = things.map((_, i) => i * slot + Math.floor(slot / 2));
	const chosen = chosenJob(model);
	const picked = home ? chosen && world.live.indexOf(chosen) : model.picked[place];
	const busy = place === "chat" ? Math.max(0, job!.current ?? job!.newest) : (picked ?? 0);
	const first = Math.max(0, Math.min(things.length - fit, (picked ?? busy) - Math.floor(fit / 2)));
	model.cameraTo = fitsAll ? -Math.floor((width - span) / 2) : first * slot - Math.floor((width - fit * slot) / 2);
	const art = model.folded || height < 22 ? 0 : height >= 44 ? 11 : height >= 34 ? 9 : 6;
	let walker: Walker | undefined;
	const seen = home ? chosen : place === "chat" ? job : undefined;
	if (seen) {
		// In a job she stands before the step; at home, in the left part of the job's place.
		model.walkerTo = home ? Math.max(0, picked!) * slot + 1 : at[busy]! - Math.floor((slot + SASSY_WIDTH) / 2);
		const moving = model.walker !== model.walkerTo;
		const quiet = home ? world.order.every(each => !each.ask && each.ended) : !seen.moving && !seen.ask;
		walker = {
			x: model.walker,
			pose: moving ? "walk" : seen.ask ? "facing" : quiet ? "sitting" : "walk",
			frame: moving ? Math.floor(Date.now() / 180) : 0,
			glow: seen.ask ? 0.55 : 0,
		};
	}
	const photoTop = rows.length;
	rows.push(
		...paintHorizon(
			{
				width,
				rows: art,
				camera: model.camera,
				at,
				things,
				selected: picked,
				slot,
				walker,
				moon: job?.context ?? 1,
				now: Date.now(),
			},
			p,
		),
	);

	// Names and facts under the photo.
	const names = line();
	const marks = line();
	if (!fitsAll && first > 0) names.add(theme.style("strong", `‹+${first}`), "thing", String(first - 1));
	things.forEach((thing, i) => {
		const middle = at[i]! - model.camera;
		const from = middle - Math.floor(slot / 2);
		if (from < 0 || from + slot > width) return;
		const name = ` ${truncate(thing.name, slot - 2)} `;
		const style = picked === i ? "strong inverse" : thing.status === "next" ? "muted" : "strong";
		names.to(middle - Math.floor(visibleWidth(name) / 2)).add(theme.style(style, name));
		const marked = home || place === "chat" || place === "helpers" || thing.status === "waiting";
		const fact = truncate(marked ? `${MARKS[thing.status]} ${thing.fact}` : thing.fact, slot - 1);
		marks
			.to(middle - Math.floor(visibleWidth(fact) / 2))
			.add(theme.style(marked ? TONES[thing.status] : "muted", fact));
		hits.push({
			node,
			row: photoTop,
			col: from,
			width: slot,
			height: art + 2,
			act: home ? "open" : "thing",
			value: String(home ? world.jobs.indexOf(world.live[i]!) : i),
		});
	});
	const after = things.length - first - fit;
	if (!fitsAll && after > 0)
		names.to(width - 4).add(theme.style("strong", `+${after}›`), "thing", String(first + fit));
	if (things.length > 0) {
		push(names, 0, p.page);
		push(marks, 0, p.page);
	}
	rows.push(stampRow(model, width, p));

	// Bottom up: keys, input, what waits. The page takes what is left.
	const { page, ink } = paper.lab;
	model.wide = width >= SPLIT_MIN;
	const split = isSplit(model);
	const full = Math.min(split ? 2 * MEASURE + SPLIT_GAP : MEASURE, width - 4);
	const inset = Math.floor((width - full) / 2);
	const put = (row: Line): void => push(row, inset, page, ink);
	/** Columns of the page itself: with a split, the left side. */
	const measure = split ? Math.floor((full - SPLIT_GAP) / 2) : full;
	const middle = measure + Math.floor(SPLIT_GAP / 2);
	model.divider = inset + middle;
	const airy = height >= 34;
	const editor = cx.paint(node.children()[0]!, measure - 2);
	const keys = keyRows(model, full, paper);
	const thing = home || picked === undefined ? undefined : things[picked];
	const chat = place === "chat" && (split || !thing);
	// An open page needs the rows more than the ask does: there the ask keeps to its title, command and keys.
	const dock = dockRows(model, measure, airy && chat, !chat, paper);
	const pad = airy ? 1 : 0;
	const bottom = (dock.length > 0 ? dock.length + 1 + 2 * pad : pad) + 1 + editor.rows.length + 1 + keys.length;
	const room = Math.max(1, height - rows.length - bottom);

	let body: readonly Line[];
	if (home) {
		const list = homeRows(model, measure, airy, paper);
		body = list.rows;
		if (model.follow) {
			const [from, to] = list.at;
			const space = room - (room > 6 ? 1 : 0) - 1;
			model.scroll = Math.max(0, Math.min(Math.max(model.scroll, to - space), Math.max(0, from - 1)));
		}
	} else if (chat) body = chatRows(job!, measure, paper);
	else if (thing) body = pageRows(thing, measure, paper);
	else body = markdown(EMPTY[place] ?? "", measure, paper).map(row => line(row));
	const lead = room > 6 ? 1 : 0;
	const space = room - lead;
	model.scrollMax = Math.max(0, body.length - space);
	model.scroll = Math.min(model.scroll, model.scrollMax);

	// The page, what waits and the input, top to bottom; a split puts the calls beside all three.
	const sheet: Line[] = lead ? [line()] : [];
	sheet.push(...windowed(body, chat ? model.scrollMax - model.scroll : model.scroll, space, paper));
	if (dock.length > 0) {
		if (airy) sheet.push(line());
		sheet.push(paper.rule(measure, true), ...dock);
	}
	if (airy) sheet.push(line());
	sheet.push(paper.rule(measure));
	const editorTop = rows.length + sheet.length;
	sheet.push(...editor.rows.map((row, i) => line(`${i === 0 ? paper.accent("› ") : "  "}${row}`)));
	const end = paper.rule(full);
	if (split) {
		const side = detailRows(model, job!, thing, full - measure - SPLIT_GAP, sheet.length - lead, paper);
		const rule = paper.ink(paper.lab.line, "│");
		sheet.forEach((row, i) => {
			// A wrapped bold row may end still bold: the reset keeps that out of the right side.
			sheet[i] = line()
				.join(row)
				.add("\x1b[0m")
				.to(middle)
				.add(rule)
				.to(measure + SPLIT_GAP);
			const beside = side[i - lead];
			if (beside) sheet[i]!.join(beside);
		});
		end.text = paper.ink(paper.lab.line, `${"─".repeat(middle)}┴${"─".repeat(full - middle - 1)}`);
	}
	for (const row of sheet) put(row);
	hits.push({
		node: node.children()[0]!,
		row: editorTop,
		col: inset + 2,
		width: measure - 2,
		height: editor.rows.length,
	});
	put(end);
	for (const row of keys) put(row);

	const cursor = editor.cursor && { row: editor.cursor.row + editorTop, col: editor.cursor.col + inset + 2 };
	return { rows: rows.slice(0, height), hits, ...(cursor ? { cursor } : {}) };
}
