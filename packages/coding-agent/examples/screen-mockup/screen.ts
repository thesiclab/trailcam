/**
 * The Treeline screen, painted whole: places and project on the top row, the horizon with its
 * labels, the stamp, the clearing (chat or one page), what waits for the user, the composer and the keys.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { Block, Hit, PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { renderDiffHunks } from "@oh-my-pi/pi-tui/text/diff";
import { renderMarkdown } from "@oh-my-pi/pi-tui/text/markdown/render";
import { padTo, truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import { bgSgr, fgSgr } from "@oh-my-pi/pi-tui/theme/color";
import { themeCacheId } from "@oh-my-pi/pi-tui/theme/contract";
import type { ResolvedTheme } from "@oh-my-pi/pi-tui/theme/theme";
import { LETTERING, LETTERING_WIDTH } from "../../src/ui/welcome/evidence";
import { fitStamp } from "../../src/ui/welcome/stamp";
import { type Palette, paintHorizon, paletteOf, SASSY_WIDTH, type Walker } from "./horizon";
import { clock, EMPTY, PLACES, type Place, type Thing, thingsOf, WINDOW } from "./pages";
import { FIX, OPTIONS, type Section, type Status, STEPS, type Story } from "./story";

/** What the painter reads and, for scrolling and the camera, keeps between frames. */
export interface Model {
	story: Story;
	place: Place;
	/** The thing whose page is open, by place; undefined in `chat` means the conversation. */
	readonly picked: Record<Place, number | undefined>;
	/** Rows scrolled: up from the end in the conversation, down from the top on a page. */
	scroll: number;
	/** Most rows the clearing can scroll: set by the painter. */
	scrollMax: number;
	folded: boolean;
	/** World column at the photo's left edge and where it is heading; set by the painter, moved by the clock. */
	camera: number;
	cameraTo: number;
	/** Her world column and where she is heading. */
	walker: number;
	walkerTo: number;
	draft: string;
	/** Answers count: the prompt has been up long enough not to catch a key already on its way. */
	armed: boolean;
}

const PLACE_NAMES: Readonly<Record<Place, string>> = {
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
};
const TONES: Readonly<Record<Status, string>> = {
	next: "muted",
	running: "accent strong",
	waiting: "warning strong",
	done: "success",
	failed: "error",
	denied: "error",
};
/** Widest line of reading text. */
const MEASURE = 100;
/** Narrowest and widest spacing of things on the horizon. */
const SLOT_MIN = 12;
const SLOT_MAX = 17;
/** Margin that holds the count of things out of view. */
const EDGE = 5;
/** Column the conversation's words start on, after the time and the name. */
const GUTTER = 17;

const markdownRows = new Map<string, readonly string[]>();

function markdown(source: string, width: number, theme: ResolvedTheme, stream = false): readonly string[] {
	if (stream) return renderMarkdown(source, width, { theme, stream });
	const key = `${themeCacheId(theme)}|${width}|${source}`;
	let rows = markdownRows.get(key);
	if (!rows) {
		if (markdownRows.size > 200) markdownRows.clear();
		markdownRows.set(key, (rows = renderMarkdown(source, width, { theme })));
	}
	return rows;
}

/** `text` on a `color` bed across `width` cells; resets inside it fall back to the bed and the theme's ink. */
function bed(text: string, width: number, color: string, p: Palette): string {
	const open = `${bgSgr(color, p.depth)}${fgSgr(p.ink, p.depth)}`;
	return `${open}${padTo(truncate(text, width), width).replace(/\x1b\[(?:0|39|49)?m/g, `$&${open}`)}\x1b[0m`;
}

/** A row under construction whose parts may be clicked. */
class Line {
	text = "";
	readonly hits: { col: number; width: number; act: string; value?: string }[] = [];
	add(part: string, act?: string, value?: string): this {
		if (act)
			this.hits.push({ col: visibleWidth(this.text), width: visibleWidth(part), act, ...(value ? { value } : {}) });
		this.text += part;
		return this;
	}
	/** Pad to column `col`. */
	to(col: number): this {
		this.text = padTo(this.text, col);
		return this;
	}
}

const line = (text = ""): Line => new Line().add(text);

function sectionRows(section: Section, width: number, theme: ResolvedTheme): string[] {
	switch (section.kind) {
		case "text":
			return [...markdown(section.text, width, theme)];
		case "command":
			return wrap(theme.style("strong", section.text), width - 2).map(
				(row, i) => `${i === 0 ? theme.fg("accent", "$ ") : "  "}${row}`,
			);
		case "output":
			return section.text.split("\n").flatMap(row => {
				const tone = /^\s*(✗|expected|received)/.test(row)
					? "error"
					: row.startsWith("✓")
						? "success"
						: "toolOutput";
				return wrap(theme.fg(tone, row), width - 2).map(part => `  ${part}`);
			});
		case "facts": {
			const label = Math.min(24, Math.floor(width / 3), Math.max(...section.rows.map(([name]) => name.length)));
			return section.rows.flatMap(([name, value]) =>
				wrap(value, width - label - 2).map(
					(row, i) =>
						`${padTo(i === 0 ? theme.fg("muted", truncate(name, label)) : "", label + 2)}${theme.fg("text", row)}`,
				),
			);
		}
		case "diff":
			return [
				theme.style("strong", section.path),
				...renderDiffHunks(section.hunks, width, { theme, path: section.path }),
			];
	}
}

function pageRows(thing: Thing, width: number, theme: ResolvedTheme): Line[] {
	const rows = [line(theme.style("strong accent", thing.title))];
	let above: Section["kind"] | undefined;
	for (const section of thing.page()) {
		// Output belongs to the command above it.
		if (section.kind !== "output" || above !== "command") rows.push(line());
		for (const row of sectionRows(section, width, theme)) rows.push(line(row));
		above = section.kind;
	}
	return rows;
}

function chatRows(model: Model, width: number, theme: ResolvedTheme): Line[] {
	const { story } = model;
	const wide = width >= 84;
	const measure = wide ? width - GUTTER : width;
	const rows: Line[] = [];
	const put = (head: string, body: readonly string[]): void => {
		if (rows.length > 0) rows.push(line());
		if (!wide) rows.push(line(head));
		body.forEach((row, i) => rows.push(line(wide ? padTo(i === 0 ? head : "", GUTTER) + row : row)));
	};
	for (const message of story.messages) {
		if (message.walked) {
			const [from, to] = message.walked;
			const row = line(wide ? " ".repeat(GUTTER) : "").add(theme.fg("muted", "Walked: "));
			for (let i = from; i <= to; i++) {
				const status = story.status[i]!;
				row.add(
					`${theme.style(TONES[status], MARKS[status])} ${theme.style("muted underline", STEPS[i]!.name)}`,
					"thing",
					String(i),
				);
				if (i < to) row.add("  ");
			}
			rows.push(line(), row);
		}
		const mine = message.who === "you";
		const head = `${theme.fg("muted", clock(message.at).slice(0, 5))}  ${theme.style(mine ? "strong" : "strong accent", mine ? "You" : "Trailcam")}`;
		const shown = story.shown(message);
		put(
			head,
			mine
				? wrap(theme.style("strong", shown), measure)
				: markdown(shown, measure, theme, shown.length < message.text.length),
		);
	}
	const at = story.current;
	if (at !== undefined && story.status[at] === "running") {
		const step = STEPS[at]!;
		const row = line(wide ? " ".repeat(GUTTER) : "").add(
			truncate(`${theme.style("accent strong", `▸ ${step.title}`)}  ${theme.fg("muted", step.doing)}`, measure),
			"thing",
			String(at),
		);
		rows.push(line(), row);
	}
	return rows;
}

function startRows(width: number, theme: ResolvedTheme): Line[] {
	const rows: Line[] = [];
	if (width >= LETTERING_WIDTH) for (const row of LETTERING) rows.push(line(theme.style("strong", row)));
	rows.push(
		line(),
		line(`${theme.style("strong accent", "Treeline")}${theme.fg("muted", "  a screen design for Trailcam")}`),
		line(),
	);
	const text =
		"The camera watches the trail while I work. **Every step grows a tree** on the horizon above, and you can walk back to any of them.\n\n" +
		"When the sasquatch **turns around and looks at you**, something needs your answer. The moon is my context: it wanes as it fills.\n\n" +
		"A message is ready below. Press **Enter** to send it and watch.";
	for (const row of markdown(text, Math.min(width, 76), theme)) rows.push(line(row));
	return rows;
}

const button = (label: string, key: string, tone: string, theme: ResolvedTheme): string =>
	theme.style(`${tone} strong inverse`, ` ${label}  ${key} `);

/** What waits for the user: always over the composer, in every place. */
function waitRows(model: Model, width: number, airy: boolean, theme: ResolvedTheme): Line[] {
	const { story } = model;
	if (story.waiting === "question") {
		const rows = wrap(
			theme.style("strong", "Where should people land when a link is not safe to follow?"),
			width - 3,
		).map((row, i) => line(`${i === 0 ? theme.style("warning strong", "?  ") : "   "}${row}`));
		if (airy) rows.push(line());
		OPTIONS.forEach((option, i) => {
			const row = line().add(button(option.label, String(i + 1), "warning", theme), "answer", String(i));
			const why = `  ${option.path}, ${option.why}`;
			if (visibleWidth(row.text) + why.length <= width) row.add(theme.fg("muted", why), "answer", String(i));
			rows.push(row);
		});
		if (airy) rows.push(line());
		rows.push(line(theme.fg("muted", truncate("Press 1 or 2, click one, or type your own answer.", width))));
		return rows;
	}
	const away = model.place !== "chat" || model.picked.chat !== undefined;
	const row = line()
		.add(button("Approve", "Ctrl+Q", "success", theme), "approve")
		.add("  ")
		.add(button("Deny", away ? "Esc Esc" : "Esc", "error", theme), "deny")
		.add("  ");
	if (width - visibleWidth(row.text) >= 16)
		row.add(theme.style("strong underline", "See the changes"), "place", "changes");
	return [
		line(
			`${theme.style("warning strong", "!  ")}${theme.style("strong", truncate("Push fix/login-redirect to GitHub?", width - 3))}`,
		),
		...wrap("git push -u origin fix/login-redirect", width - 3).map(part => line(`   ${theme.fg("text", part)}`)),
		...wrap(theme.fg("muted", "1 commit, 3 files, through the GitHub door as trailcam-bot."), width - 3).map(part =>
			line(`   ${part}`),
		),
		...(airy ? [line()] : []),
		row,
	];
}

/** The keys that work right now, most useful first, on as many rows as they need. */
function keyRows(model: Model, width: number, theme: ResolvedTheme): Line[] {
	const { story, place } = model;
	const typing = model.draft !== "";
	const inside = place !== "chat" || model.picked.chat !== undefined;
	const keys: [string, string, string?][] = [];
	if (typing) keys.push(["Enter", story.waiting === "question" ? "answer" : "send", "send"]);
	else {
		keys.push(["←→", "walk the trail"]);
		if (story.started || inside) keys.push(["↑↓", "scroll"]);
	}
	if (inside) keys.push(["Esc", "back to chat", "back"]);
	keys.push(
		["Tab", "next place", "tab"],
		["F2", theme.dark ? "day" : "night", "theme"],
		["F3", model.folded ? "photo" : "no photo", "fold"],
	);
	keys.push(["F5", "replay", "replay"], ["Ctrl+C", typing && story.started ? "clear" : "quit", "quit"]);
	const rows = [line()];
	for (const [key, label, act] of keys) {
		const part = `${theme.style("strong", key)} ${theme.fg("muted", label)}`;
		let row = rows.at(-1)!;
		if (visibleWidth(row.text) + 3 + visibleWidth(part) > width) rows.push((row = line()));
		row.add(row.text === "" ? "" : "   ").add(part, act);
	}
	return rows;
}

/** Context left, 0 to 1: it falls as the made-up job goes on. */
function contextLeft(story: Story): number {
	const walked = story.status.reduce((sum, _, index) => sum + story.progress(index), 0);
	return 0.96 - walked * 0.047;
}

function stampRow(model: Model, width: number, theme: ResolvedTheme, p: Palette): string {
	const { story } = model;
	const at = story.current;
	const left: string[] = [];
	if (!story.started) left.push("○ READY  Nothing is running", "○ READY");
	else if (story.waiting) {
		const what = story.waiting === "question" ? "a question" : "an approval";
		left.push(`! NEEDS YOU  ${what} is waiting below`, `! NEEDS YOU  ${what}`, "! NEEDS YOU");
	} else if (at !== undefined) {
		const step = `● ${clock(story.stamp)}  Step ${at + 1} of ${STEPS.length}`;
		left.push(`${step}  ${STEPS[at]!.title}`, step);
	} else if (story.moving) left.push(`● ${clock(story.stamp)}  Working`);
	else
		left.push(
			"○ ALL QUIET  Nothing is running, nothing waits for you",
			"○ ALL QUIET  Nothing waits for you",
			"○ ALL QUIET",
		);
	const context = Math.round(contextLeft(story) * 100);
	const helpers =
		story.helpersRunning > 0 ? `${story.helpersRunning} helper${story.helpersRunning > 1 ? "s" : ""}   ` : "";
	const right = [
		`${helpers}Window open until ${WINDOW.closes}   Sas Mode off   Context ${context}% left`,
		`${helpers}Window ${WINDOW.closes}   Sas off   Context ${context}%`,
		`${helpers}Sas off   Context ${context}%`,
		`Context ${context}%`,
	];
	const body = fitStamp({ left, right }, width - 4, 3);
	const [ink, paper] = story.waiting ? ["#1d1503", "#f0b13c"] : ["#e6e2d3", p.night ? "#0b1719" : "#1f3d2b"];
	return bed(`${fgSgr(ink, p.depth)}${story.waiting ? "\x1b[1m" : ""}  ${body}`, width, paper, p);
}

export function paintScreen(node: UiNode, cx: PaintContext, model: Model, theme: ResolvedTheme): Block {
	const width = cx.width;
	const height = cx.height ?? 24;
	const p = paletteOf(theme);
	const { story, place } = model;
	const rows: string[] = [];
	const hits: Hit[] = [{ node, row: 0, col: 0, width, height }];
	const push = (row: Line, inset: number, color: string, across = width): void => {
		for (const hit of row.hits) hits.push({ ...hit, node, row: rows.length, col: hit.col + inset, height: 1 });
		rows.push(bed(" ".repeat(inset) + row.text, across, color, p));
	};

	// Places on the left, the project on the right.
	const head = line();
	PLACES.forEach((name, i) => {
		const count = name === "changes" ? story.files().length : name === "helpers" ? story.helpersRunning : 0;
		const flag = name === "item17" && story.waiting === "approval" ? " !" : count > 0 ? ` ${count}` : "";
		const label = ` ${PLACE_NAMES[name]}${flag} `;
		if (i > 0) head.add(" ");
		head.add(name === place ? theme.style("accent strong inverse", label) : theme.fg("text", label), "place", name);
	});
	const branch = story.progress(FIX) > 0 ? "fix/login-redirect" : "main";
	const project = [
		`${theme.style("strong", "TRAILCAM")}  ${theme.fg("muted", `shop-web  ${branch}  Claude Opus 5.6`)}`,
		`${theme.style("strong", "TRAILCAM")}  ${theme.fg("muted", `shop-web  ${branch}`)}`,
		`${theme.style("strong", "TRAILCAM")}  ${theme.fg("muted", "shop-web")}`,
		theme.style("strong", "TRAILCAM"),
	].find(form => visibleWidth(head.text) + visibleWidth(form) + 6 <= width);
	if (project) head.to(width - 3 - visibleWidth(project)).add(project);
	push(head, 1, p.skyTop);

	// The horizon.
	const things = story.started || place !== "chat" ? thingsOf(place, story) : [];
	// More things than fit: whole slots only, between two margins that count the hidden ones.
	const all = things.length * SLOT_MIN <= width;
	const fit = all ? Math.max(1, things.length) : Math.floor((width - 2 * EDGE) / SLOT_MIN);
	const slot = Math.min(SLOT_MAX, Math.max(SLOT_MIN, Math.floor((width - (all ? 0 : 2 * EDGE)) / fit)));
	const span = things.length * slot;
	const at = things.map((_, i) => i * slot + Math.floor(slot / 2));
	const picked = model.picked[place];
	const busy = place === "chat" ? (story.current ?? story.status.findLastIndex(status => status !== "next")) : 0;
	const focus = picked ?? Math.max(0, busy);
	const first = Math.max(0, Math.min(things.length - fit, focus - Math.floor(fit / 2)));
	model.cameraTo = all ? -Math.floor((width - span) / 2) : first * slot - Math.floor((width - fit * slot) / 2);
	const art = model.folded || height < 22 ? 0 : height >= 44 ? 11 : height >= 34 ? 9 : 6;
	const quiet = story.started && !story.moving && !story.waiting;
	let walker: Walker | undefined;
	if (place === "chat") {
		model.walkerTo =
			things.length > 0
				? at[Math.max(0, busy)]! - Math.floor((slot + SASSY_WIDTH) / 2)
				: Math.round(width * 0.62) + model.cameraTo;
		const moving = model.walker !== model.walkerTo;
		walker = {
			x: model.walker,
			pose: moving ? "walk" : story.waiting ? "facing" : quiet ? "sitting" : "walk",
			frame: moving ? Math.floor(story.now / 180) : 0,
			glow: story.waiting ? 0.55 : 0,
		};
	}
	const photo = paintHorizon(
		{
			width,
			rows: art,
			camera: model.camera,
			at,
			things,
			selected: picked,
			walker,
			moon: contextLeft(story),
			now: story.now,
		},
		p,
	);
	const photoTop = rows.length;
	rows.push(...photo);

	// Names and facts under the photo.
	const names = line();
	const marks = line();
	const camera = model.camera;
	if (!all && first > 0) names.add(theme.style("strong", `‹+${first}`), "thing", String(first - 1));
	things.forEach((thing, i) => {
		const middle = at[i]! - camera;
		const from = middle - Math.floor(slot / 2);
		if (from < 0 || from + slot > width) {
			return;
		}
		const name = truncate(thing.name, slot - 2);
		const chosen = picked === i;
		const shown = chosen
			? theme.style("strong inverse", ` ${name} `)
			: theme.style(thing.status === "next" ? "muted" : "strong", ` ${name} `);
		names.to(middle - Math.floor(visibleWidth(shown) / 2)).add(shown);
		const marked = place === "chat" || place === "helpers" || thing.status === "waiting";
		const fact = truncate(marked ? `${MARKS[thing.status]} ${thing.fact}` : thing.fact, slot - 1);
		marks
			.to(middle - Math.floor(visibleWidth(fact) / 2))
			.add(theme.style(marked ? TONES[thing.status] : "muted", fact));
		hits.push({ node, row: photoTop, col: from, width: slot, height: art + 2, act: "thing", value: String(i) });
	});
	const after = things.length - first - fit;
	if (!all && after > 0) names.to(width - 4).add(theme.style("strong", `+${after}›`), "thing", String(first + fit));
	if (things.length > 0) {
		push(names, 0, p.page);
		push(marks, 0, p.page);
	}
	rows.push(stampRow(model, width, theme, p));

	// Bottom up: keys, composer, what waits. The clearing takes what is left.
	const measure = Math.min(MEASURE, width - 4);
	const inset = Math.floor((width - measure) / 2);
	const editor = cx.paint(node.children()[0]!, measure - 2);
	const airy = height >= 30;
	const keys = keyRows(model, measure, theme);
	const waiting = story.waiting ? waitRows(model, measure, airy, theme) : [];
	const bottom =
		(waiting.length > 0 ? waiting.length + (airy ? 2 : 0) : 0) +
		editor.rows.length +
		1 +
		keys.length +
		(airy ? 1 : 0);
	const room = Math.max(1, height - rows.length - bottom);

	const open = picked === undefined ? undefined : things[picked];
	const chat = place === "chat" && !open;
	const body = open
		? pageRows(open, measure, theme)
		: chat
			? story.started
				? chatRows(model, measure, theme)
				: startRows(measure, theme)
			: markdown(EMPTY[place] ?? "", measure, theme).map(row => line(row));
	const lead = room > 6 ? 1 : 0;
	const space = room - lead;
	model.scrollMax = Math.max(0, body.length - space);
	model.scroll = Math.min(model.scroll, model.scrollMax);
	const follow = chat && story.started;
	const top = follow ? model.scrollMax - model.scroll : model.scroll;
	if (lead) push(line(), 0, p.page);
	for (let i = 0; i < space; i++) {
		const row = body[top + i] ?? line();
		const below = body.length - top - space;
		// The last visible row says when more text follows it.
		if (i === space - 1 && below > 0)
			push(line(theme.style("accent strong", `↓ ${below + 1} more lines`)), inset, p.page);
		else if (i === 0 && follow && top > 0) push(line(theme.fg("muted", `↑ ${top + 1} earlier lines`)), inset, p.page);
		else push(row, inset, p.page);
	}

	if (waiting.length > 0) {
		const tint = p.night ? "#3a3118" : "#f7dfa3";
		if (airy) push(line(), 0, tint);
		for (const row of waiting) push(row, inset, tint);
		if (airy) push(line(), 0, tint);
	}

	const field = p.night ? "#1e393a" : "#e2e8d9";
	if (airy) push(line(), 0, p.page);
	const editorTop = rows.length;
	editor.rows.forEach((row, i) =>
		push(line(`${i === 0 ? theme.style("accent strong", "› ") : "  "}${row}`), inset, field),
	);
	hits.push({
		node: node.children()[0]!,
		row: editorTop,
		col: inset + 2,
		width: measure - 2,
		height: editor.rows.length,
	});
	push(line(), 0, p.page);
	for (const row of keys) push(row, inset, p.page);

	const cursor = editor.cursor && { row: editor.cursor.row + editorTop, col: editor.cursor.col + inset + 2 };
	return { rows: rows.slice(0, height), hits, ...(cursor ? { cursor } : {}) };
}
