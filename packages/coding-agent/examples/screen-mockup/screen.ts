/**
 * The Singletrack screen: what is open, picked and scrolled ({@link Screen}) and
 * how it is drawn ({@link paintScreen}).
 *
 * From top to bottom: the chat, what needs you, the box you write in, and one row
 * that names the pages. A page covers the lower part of the chat and nothing
 * under it moves, so closing it puts you back exactly where you were.
 */
import { signal, type UiNode } from "@oh-my-pi/pi-tui";
import type { Block, Hit, PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { padTo, truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import { bgSgr, fgSgr } from "@oh-my-pi/pi-tui/theme/color";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import type { ColorValue } from "@oh-my-pi/pi-tui/theme/schema";
import { ResolvedTheme } from "@oh-my-pi/pi-tui/theme/theme";
import {
	daySeed,
	LETTERING,
	LETTERING_WIDTH,
	sceneFor,
	scenePixels,
	sceneRoles,
	SCENE_ROWS,
} from "../../src/ui/welcome/evidence";
import { welcomeInk } from "../../src/ui/welcome/palette";
import { moonAt, stampMoonForms, stampTime } from "../../src/ui/welcome/stamp";
import { ends, type LineLook, lineRows, markOf, MEASURE, noteColumn, type Row } from "./lines";
import { isLine, PAGES, type PageId, pageRows } from "./pages";
import { clock, REQUEST, STEP_TITLES, Story } from "./story";

export const NAME = "Singletrack";
/** Widest the column gets. */
const COLUMN_MAX = 148;
/** Rows of chat that stay in sight above a page. */
const PEEK = 3;
/** An answer key this soon after a question appeared was meant for the box. */
const ANSWER_GUARD_MS = 600;
const SPINNER_MS = 160;
/** Shortest terminal that shows the photo. */
const PHOTO_MIN = 23;
/** Where she stands before a job begins, as a share of the trail. */
const START_AT = 0.12;

/** The top row on screen: a row of a chat block, so growth elsewhere never moves it. */
interface Anchor {
	readonly block: number;
	readonly row: number;
}

export class Screen {
	story: Story;
	/** Bumped when something other than the story changes. */
	readonly version = signal(0);
	draft = { text: REQUEST, cursor: REQUEST.length };
	page: PageId | undefined;
	picked: string | undefined;
	/** The place the reader holds; undefined follows the newest row. */
	anchor: Anchor | undefined;
	pageTop = 0;
	/** Lines the person opened or folded, against their default. */
	readonly #turned = new Map<string, boolean>();
	/** Bring the picked line into view on the next paint. */
	reveal = false;
	/** A line was just folded: follow the newest row again if the fold ends there. */
	folded = false;
	/** What the last paint showed, for keys that move through it. */
	view = { picks: [] as string[], starts: [0], top: 0, maxTop: 0, room: 1, pageMax: 0 };

	constructor(readonly now: () => number) {
		this.story = new Story(now);
	}

	changed(): void {
		this.version.set(this.version.peek() + 1);
	}

	restart(): void {
		this.story = new Story(this.now);
		this.draft = { text: REQUEST, cursor: REQUEST.length };
		this.page = this.picked = this.anchor = undefined;
		this.pageTop = 0;
		this.#turned.clear();
		this.changed();
	}

	isOpen(id: string): boolean {
		const turned = this.#turned.get(id);
		if (turned !== undefined || id !== "job") return turned ?? false;
		// A finished job folds to one line, unless the person is reading inside it.
		return this.story.phase !== "finished" || this.story.stepLines().some(line => this.#turned.get(line.id));
	}

	show(page: PageId | undefined): void {
		this.page = page === this.page ? undefined : page;
		this.picked = undefined;
		this.pageTop = 0;
		this.changed();
	}

	turn(by: number): void {
		const at = PAGES.findIndex(page => page.id === this.page);
		this.show(PAGES[at < 0 ? (by > 0 ? 0 : PAGES.length - 1) : (at + by + PAGES.length) % PAGES.length]!.id);
	}

	pick(by: number): void {
		const { picks } = this.view;
		if (picks.length === 0) return;
		const at = this.picked ? picks.indexOf(this.picked) : -1;
		// Nothing picked yet: a page is read from its top, the chat from its newest line.
		const from = at >= 0 ? at + by : this.page && by > 0 ? 0 : picks.length - 1;
		this.picked = picks[Math.max(0, Math.min(picks.length - 1, from))];
		this.reveal = true;
		this.changed();
	}

	/** Run what a click or Enter on `item` means. */
	run(item: string): void {
		const split = item.indexOf(":");
		const id = item.slice(split + 1);
		switch (item.slice(0, split)) {
			case "line":
				this.#hold();
				this.folded = this.isOpen(id);
				this.#turned.set(id, !this.folded);
				this.picked = item;
				this.reveal = true;
				break;
			case "option":
				this.answer(Number(id));
				break;
			case "page":
				this.show(id as PageId);
				break;
			case "newest":
				this.anchor = undefined;
				break;
		}
		this.changed();
	}

	answer(option: number): void {
		const { ask, t, askedAt } = this.story;
		if (!ask || t - askedAt < ANSWER_GUARD_MS) return;
		this.picked = this.anchor = undefined;
		this.story.answer(option);
	}

	send(): void {
		const { ask, t, askedAt } = this.story;
		if (ask && t - askedAt < ANSWER_GUARD_MS) return;
		const text = this.draft.text.trim();
		if (this.story.phase === "start") this.story.begin(text || REQUEST);
		else if (text) this.story.tell(text);
		else if (this.picked) this.run(this.picked);
		if (text) this.anchor = undefined;
		this.draft = { text: "", cursor: 0 };
		this.changed();
	}

	/** Keep the rows on screen where they are while the job goes on. */
	#hold(): void {
		if (!this.page && !this.anchor) this.#seek(this.view.top);
	}

	#seek(row: number): void {
		const { starts } = this.view;
		const block = Math.max(
			0,
			starts.findLastIndex(start => start <= row),
		);
		this.anchor = { block, row: row - starts[block]! };
	}

	scroll(by: number): void {
		const { top, maxTop, pageMax } = this.view;
		if (this.page) this.pageTop = Math.max(0, Math.min(pageMax, this.pageTop + by));
		else if (top + by >= maxTop) this.anchor = undefined;
		else this.#seek(Math.max(0, top + by));
		this.changed();
	}
}

// ─── The chat ───────────────────────────────────────────────────────────────

function chatBlocks(screen: Screen, look: LineLook, photo: Row[]): Row[][] {
	const { story } = screen;
	const { theme, width } = look;
	const blocks: Row[][] = [photo];
	for (const entry of story.chat) {
		if (entry.kind === "you") {
			const time = theme.fg("muted", clock(entry.at));
			blocks.push(
				wrap(theme.style("strong", entry.text), Math.min(MEASURE, width - 9)).map((row, i) => ({
					text: ends(` ${row}`, i === 0 ? `${time} ` : "", width),
					bed: "userMessageBg",
				})),
			);
		} else if (entry.kind === "agent") {
			const text = entry.text
				.slice(0, story.spoken(entry))
				.replace(/github\.com\/\S+/g, url => theme.style("underline", theme.fg("mdLink", url)));
			blocks.push(wrap(text, Math.min(MEASURE, width)).map(row => ({ text: row })));
		} else if (entry.kind === "memory") blocks.push(lineRows(story.memoryLine(), look, 0));
		else blocks.push(jobRows(screen, look));
	}
	return blocks;
}

function jobRows(screen: Screen, look: LineLook): Row[] {
	const { story } = screen;
	const { theme, width } = look;
	const job = story.jobLine();
	const open = screen.isOpen("job");
	const [head, ...rest] = lineRows({ ...job, body: [] }, look, 0);
	const target = { item: "line:job", pick: "line:job" };
	const rows: Row[] = [{ ...head!, ...target }, ...rest.map(row => ({ ...row, item: "line:job" }))];
	if (!open) return rows;
	if (story.phase !== "finished") {
		const walked = Math.round((story.distance / story.steps) * width);
		rows.push({
			text: theme.fg("success", "━".repeat(walked)) + theme.fg("border", "┄".repeat(Math.max(0, width - walked))),
		});
	}
	const steps = story.stepLines();
	const shown = steps.filter(line => line.mark !== "next");
	const column = noteColumn(STEP_TITLES, width - 2);
	const inner = { ...look, isOpen: look.isOpen, width: width - 2 };
	for (const line of shown)
		for (const row of lineRows(line, inner, column)) rows.push({ ...row, text: `  ${row.text}` });
	const next = steps.filter(line => line.mark === "next");
	if (next.length > 0) {
		const names = next.map(line => (line.note ? `${line.title} (${line.note})` : line.title)).join(", ");
		wrap(names, width - 10).forEach((row, i) =>
			rows.push({ text: theme.fg("muted", `  ${i === 0 ? "· Next  " : "        "}${row}`) }),
		);
	}
	return rows;
}

// ─── The woods ──────────────────────────────────────────────────────────────

/** Sassy on her trail: the start screen's photo without its frame. She walks as far as the job has come. */
function woods(theme: Theme, width: number, at: number, walked: number): Row[] {
	const still = sceneFor(width, false);
	if (!still) return [];
	const from = still.smear + 1;
	const to = width - still.sprite.width - 1;
	const scene = { ...still, woods: true, spriteX: Math.round(from + (to - from) * walked) };
	const ink = welcomeInk(theme);
	const roles = sceneRoles(
		scene,
		scenePixels(scene, daySeed(new Date(at)), () => false),
		ink,
		{ flash: 1 },
	);
	return Array.from({ length: SCENE_ROWS }, (_, row) => {
		let text = "";
		for (let x = 0; x < width; x++) text += ink.cell(roles[row * 2 * width + x]!, roles[(row * 2 + 1) * width + x]!);
		return { text };
	});
}

/** The first thing in every chat: the photo, under the name until you talk. It scrolls away like anything else. */
function photoRows(screen: Screen, theme: Theme, width: number, height: number): Row[] {
	const logo =
		width >= LETTERING_WIDTH ? LETTERING.map(row => theme.style("strong", row)) : [theme.style("strong", "TRAILCAM")];
	const words = wrap(
		`${theme.style("strong", theme.fg("accent", NAME))}  One column. The work happens inside the conversation, and every line opens where it is.`,
		Math.min(width, 72),
	);
	const walked = START_AT + (1 - START_AT) * (screen.story.distance / screen.story.steps);
	const scene = height >= PHOTO_MIN ? woods(theme, width, screen.now(), walked) : [];
	// Once you talk, the name has done its work; she stays and walks.
	if (screen.story.phase !== "start") return scene;
	return [...[...logo, "", ...words].map(text => ({ text })), ...scene];
}

/** The camera's own line over an empty screen: the sky's moon and the time, between two corners. */
function viewfinder(theme: Theme, width: number, at: number): Row {
	const now = new Date(at);
	const moon = stampMoonForms(moonAt(now), { dark: theme.dark })[0]!;
	const stamp = `${moon}  ${stampTime(now, "minute")} ━┓`;
	return { text: theme.fg("muted", `┏━${stamp.padStart(width - 2)}`) };
}

// ─── What needs you ─────────────────────────────────────────────────────────

/** The camera's viewfinder closes around what waits for an answer. `slim` leaves out the details. */
function askRows(screen: Screen, look: LineLook, slim: boolean): Row[] {
	const { ask } = screen.story;
	if (!ask) return [];
	const { theme, width } = look;
	const amber = (text: string) => theme.fg("warning", text);
	const inner = width - 4;
	const label = theme.style("inverse", theme.style("strong", amber(" ▲ NEEDS YOU ")));
	const edge = (left: string, middle: string, right: string) =>
		amber(left) + middle + " ".repeat(Math.max(0, width - 4 - visibleWidth(middle))) + amber(right);
	const body: Row[] = wrap(theme.style("strong", ask.title), inner).map(text => ({ text }));
	// Never ask for a yes without showing what it is a yes to.
	if (ask.command) for (const text of wrap(`${theme.fg("muted", "$")} ${ask.command}`, inner)) body.push({ text });
	if (!slim) {
		for (const text of wrap(theme.fg("muted", ask.detail), inner)) body.push({ text });
		body.push({ text: "" });
	}
	const column = width >= 90 ? Math.max(...ask.options.map(option => option.label.length)) + 3 : 0;
	ask.options.forEach((option, i) => {
		const item = `option:${i}`;
		const key = theme.style("strong", amber(`${i + 1}`));
		const label = theme.style("strong", option.label);
		const name = `${key}  ${column ? padTo(label, column) : label}`;
		const hint = theme.fg("muted", option.hint);
		const text = `${name}${column ? "" : "  "}${hint}`;
		if (slim || visibleWidth(text) <= inner) body.push({ text: slim ? name : text, item, pick: item });
		else body.push({ text: name, item, pick: item }, { text: `   ${truncate(hint, inner - 3)}`, item });
	});
	return [
		{ text: edge("┏━", label, "━┓") },
		...body.map(row => ({ ...row, text: `  ${row.text}` })),
		{ text: edge("┗━", "", "━┛") },
	].map(row => ({ ...row, bed: "toolPendingBg" }));
}

// ─── A page ─────────────────────────────────────────────────────────────────

function pageBody(page: PageId, screen: Screen, look: LineLook): Row[] {
	const { theme, width } = look;
	const content = pageRows(page, screen.story);
	const column = noteColumn(
		content.filter(isLine).map(line => line.title),
		width,
	);
	const rows: Row[] = [];
	for (const row of content) {
		if (isLine(row)) rows.push(...lineRows(row, look, column));
		else if ("heading" in row) {
			if (rows.at(-1)?.text !== "") rows.push({ text: "" });
			rows.push({ text: theme.style("strong", theme.fg("accent", row.heading)) });
		} else for (const text of wrap(row.text, Math.min(width, MEASURE))) rows.push({ text: theme.fg("muted", text) });
	}
	return rows;
}

// ─── The frame ──────────────────────────────────────────────────────────────

/** Where the job stands, in words: the right end of the bottom row. */
export function standing(screen: Screen): readonly [mark: Parameters<typeof markOf>[0], words: string] {
	const { story } = screen;
	switch (story.phase) {
		case "start":
			return ["next", "Ready"];
		case "waiting":
			return ["needs", "Needs you"];
		case "stopped":
			return ["stopped", "Stopped by you"];
		case "finished":
			return ["done", "All quiet"];
		default:
			return ["running", "Working"];
	}
}

function keysNow(screen: Screen): readonly (readonly [string, string])[] {
	const { ask, phase } = screen.story;
	const last = [
		["Ctrl+T", "theme"],
		["Ctrl+C", "quit"],
	] as const;
	if (phase === "start") return [["Enter", "start the job"], ["Tab", "pages"], ...last];
	if (screen.draft.text) return [["Enter", "send"], ["Shift+Enter", "new line"], ["Tab", "pages"], ...last];
	const open = [
		["↑↓", "pick"],
		["Enter", "open"],
	] as const;
	if (ask) return [[ask.options.map((_, i) => i + 1).join(" "), "answer"], ["Tab", "pages"], ...open, ...last];
	if (screen.page) return [["Esc", "back"], ["Tab", "next page"], ...open, ...last];
	const again = phase === "finished" || phase === "stopped" ? [["Ctrl+R", "replay"] as const] : [];
	return [["Tab", "pages"], ...open, ...again, ...last];
}

/** Rows `from` a list that keep the picked line, and what it opened, in sight. */
function topFor(rows: readonly Row[], picked: string, top: number, room: number): number {
	const at = rows.findIndex(row => row.pick === picked);
	if (at < 0) return top;
	const next = rows.findIndex((row, i) => i > at && row.pick !== undefined);
	const end = next < 0 ? rows.length : next;
	if (at < top) return at;
	return end > top + room ? Math.min(at, end - room) : top;
}

export function paintScreen(screen: Screen, editor: UiNode, node: UiNode, cx: PaintContext): Block {
	screen.version();
	const { story } = screen;
	story.version();
	const { theme, width: columns } = cx;
	const height = cx.height ?? 24;
	const width = Math.min(COLUMN_MAX, columns - 4);
	const left = Math.floor((columns - width) / 2);
	const frame = story.moving ? Math.floor(cx.now() / SPINNER_MS) : 0;
	const look: LineLook = { theme, width, frame, isOpen: id => screen.isOpen(id) };
	const hovered = cx.hovered(node)?.item;

	// The dock, measured first: the chat gets what is left.
	const ask = askRows(screen, look, screen.page !== undefined && height < 40);
	const field = cx.paint(editor, width - 4);
	const empty = screen.draft.text === "";
	const hint = story.ask?.kind === "question" ? "or answer in your own words" : story.ask ? "" : "Write to Trailcam";
	const box = field.rows.map((row, i): Row => ({
		text: ` ${theme.style("strong", theme.fg("accent", i === 0 ? "›" : " "))} ${row}${empty && i === 0 ? theme.fg("muted", hint) : ""}`,
		bed: "userMessageBg",
	}));
	// Half-row edges give the box air without spending whole rows on it.
	const edge = (half: string): Row => ({ text: bedInk(theme, half.repeat(width)) });
	const dock: Row[] = [...(ask.length > 0 ? [{ text: "" }, ...ask] : []), edge("▄"), ...box, edge("▀")];
	const room = Math.max(1, height - dock.length - 2);

	// The chat.
	const blocks = chatBlocks(screen, look, photoRows(screen, theme, width, height));
	const rows: Row[] = [];
	const starts: number[] = [];
	for (const block of blocks) {
		starts.push(rows.length);
		rows.push(...block, { text: "" });
	}
	rows.pop();
	const maxTop = Math.max(0, rows.length - room);
	const { anchor } = screen;
	let top = anchor ? Math.min(maxTop, (starts[anchor.block] ?? 0) + anchor.row) : maxTop;
	if (screen.reveal && !screen.page && screen.picked) {
		top = Math.min(maxTop, topFor(rows, screen.picked, top, room - 1));
		const block = Math.max(
			0,
			starts.findLastIndex(start => start <= top),
		);
		if (anchor || top < maxTop) screen.anchor = { block, row: top - starts[block]! };
	}
	if (screen.folded && top === maxTop) screen.anchor = undefined;
	screen.folded = false;
	// A short chat rests on the box, so your eyes stay where you write.
	const body = rows.slice(top, top + room);
	body.unshift(...Array.from({ length: room - body.length }, () => ({ text: "" })));
	if (story.phase === "start" && room - rows.length > 1) body[0] = viewfinder(theme, width, screen.now());
	if (screen.anchor && top < maxTop) {
		const words = `↓ ${maxTop - top} more ${maxTop - top === 1 ? "row" : "rows"}, End shows the newest`;
		body[room - 1] = { text: theme.style("strong", theme.fg("accent", words)), item: "newest:" };
	}

	// The page, over the lower part of the chat.
	const picks = rows.flatMap(row => row.pick ?? []);
	let pageMax = 0;
	if (screen.page) {
		const name = PAGES.find(page => page.id === screen.page)!.name;
		const content = pageBody(screen.page, screen, { ...look, width: width - 2 });
		const tall = Math.min(content.length + 2, room > 12 ? room - PEEK : room);
		const inside = tall - 2;
		pageMax = Math.max(0, content.length - inside);
		if (screen.reveal && screen.picked) screen.pageTop = topFor(content, screen.picked, screen.pageTop, inside);
		screen.pageTop = Math.min(pageMax, screen.pageTop);
		const more = pageMax > screen.pageTop ? `↓ ${pageMax - screen.pageTop} more   ` : "";
		const sheet: Row[] = [
			{
				text: ends(
					` ${theme.style("strong", theme.fg("accent", name))}`,
					theme.fg("muted", `${more}Esc back to the chat `),
					width,
				),
				item: `page:${screen.page}`,
				bed: "selectedBg",
			},
			...content.slice(screen.pageTop, screen.pageTop + inside).map(row => ({ ...row, text: ` ${row.text}` })),
		];
		while (sheet.length < tall) sheet.push({ text: "" });
		body.splice(room - tall, tall, ...sheet.map(row => ({ ...row, bed: row.bed ?? "statusLineBg" })));
		picks.splice(0, picks.length, ...content.flatMap(row => row.pick ?? []));
	}
	picks.push(...ask.flatMap(row => row.pick ?? []));
	screen.reveal = false;
	screen.view = { picks, starts, top, maxTop, room, pageMax };

	// Everything onto the theme's own ground, edge to edge.
	const ground = theme instanceof ResolvedTheme ? theme.json.terminal?.background : undefined;
	const hits: Hit[] = [];
	const lead = " ".repeat(Math.max(0, left - 2));
	const all = [...body, ...dock];
	const out = all.map((row, y) => {
		const picked = row.item !== undefined && row.item === screen.picked;
		const bed = picked || (row.item !== undefined && row.item === hovered) ? "selectedBg" : row.bed;
		if (row.item) hits.push({ node, item: row.item, row: y, col: left, width, height: 1 });
		const pointer = picked && row.pick ? theme.style("strong", theme.fg("accent", "› ")) : "  ";
		const text = padTo(truncate(row.text, width), width);
		return `${lead}${pointer}${bed ? theme.bg(bed, text) : text}`;
	});

	// The bottom row: the pages by name, and where things stand.
	const files = story.files().length;
	const counts: Partial<Record<PageId, number>> = { changes: files, helpers: story.helper === "running" ? 1 : 0 };
	const [mark, words] = standing(screen);
	const state = `${markOf(mark, false, look)} ${theme.style("strong", words)}`;
	let bar = "";
	for (const page of PAGES) {
		const active = screen.page === page.id;
		const count = counts[page.id] ? ` ${counts[page.id]}` : "";
		const plain = active ? `[${page.name}${count}]` : ` ${page.name}${count} `;
		const item = `page:${page.id}`;
		hits.push({ node, item, row: out.length, col: left + visibleWidth(bar), width: plain.length, height: 1 });
		const styled = active ? theme.style("strong", theme.fg("accent", plain)) : theme.fg("muted", plain);
		bar += hovered === item ? theme.bg("selectedBg", styled) : styled;
	}
	out.push(`${lead}  ${ends(bar, state, width)}`);
	// Too narrow for every key: the ones before the last give way, so quitting is always shown.
	const keys = keysNow(screen).map(([key, does]) => `${theme.style("strong", key)} ${theme.fg("muted", does)}`);
	while (keys.length > 1 && visibleWidth(keys.join("   ")) >= width) keys.splice(-2, 1);
	out.push(`${lead}   ${keys.join("   ")}`);

	const boxTop = all.length - box.length - 1;
	for (const hit of field.hits ?? []) hits.push({ ...hit, row: hit.row + boxTop, col: hit.col + left + 3 });
	return {
		rows: out.map(row => (ground ? onGround(row, columns, ground, theme) : row)),
		hits,
		...(field.cursor ? { cursor: { row: boxTop + field.cursor.row, col: left + 3 + field.cursor.col } } : {}),
	};
}

/** `text` in the box's background color, for its half-row edges. */
function bedInk(theme: Theme, text: string): string {
	return `${fgSgr(theme.hex("userMessageBg"), theme.depth)}${text}\x1b[39m`;
}

/** `row` padded to the screen's edge on the theme's background and in its ink, whatever the terminal's own colors are. */
function onGround(row: string, columns: number, ground: ColorValue, theme: Theme): string {
	const bed = bgSgr(ground, theme.depth);
	const ink = theme.fgSgr("text");
	const kept = padTo(row, columns).replace(/\x1b\[(0|39|49)m/g, (reset, code) =>
		code === "39" ? ink : code === "49" ? bed : `${reset}${bed}${ink}`,
	);
	return `${bed}${ink}${kept}\x1b[0m`;
}
