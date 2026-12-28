/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Trailside: chat on the left, the job on the right, and one amber bar when something waits for you.
 * One painter lays out the whole screen; the editor, diffs, themes and Sassy are the product's own.
 */
import { batch, computed, createSurface, type KeyEvent, signal, startHost, type UiNode } from "@oh-my-pi/pi-tui";
import type { InputEvent } from "@oh-my-pi/pi-tui/driver/contract";
import { type Cell, defineRolePainter, type Hit, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { parseUnifiedDiff, renderDiffHunks } from "@oh-my-pi/pi-tui/text/diff";
import { padTo, truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import { type ColorDepth, depthOf } from "@oh-my-pi/pi-tui/theme/color";
import { LETTERING } from "../../src/ui/welcome/evidence";
import { welcomeInk } from "../../src/ui/welcome/palette";
import { SASSY_STRIDE, SASSY_STRIDE_SMALL } from "../../src/ui/welcome/sassy";
import { moonAt, moonGlyph, stampTime } from "../../src/ui/welcome/stamp";
import { lookOf, photo } from "./look";
import {
	type Answers,
	askOf,
	BRANCH,
	type ChatItem,
	changes,
	chatOf,
	clockAt,
	counts,
	type Detail,
	END,
	type Entry,
	type Group,
	helpers,
	isDone,
	item17,
	ITEM17_PAGES,
	JOB,
	limit,
	memory,
	type Moment,
	MOMENTS,
	PAST,
	SAMPLE,
	type Status,
	statusOf,
	STEPS,
	took,
	waitingFor,
} from "./story";

const PAGES = ["Work", "Changes", "Item 17", "Memory", "Helpers"] as const;
const ITEM17 = 2;
/** Narrower than this, the panel sits above the chat. */
const SIDE_BY_SIDE = 104;
const TICK_MS = 250;
/** A question that appears under your fingers ignores Enter and digits this long. */
const SETTLE_MS = 700;
const EYES = "●●";
const GUTTER = 10;

// ─── State ──────────────────────────────────────────────────────────────────

const t = signal(0);
const started = signal(false);
const answers = signal<Answers>({});
const prompt = signal(SAMPLE);
const said = signal<readonly ChatItem[]>([]);
const draft = signal({ text: SAMPLE, cursor: SAMPLE.length });
const page = signal(0);
const sub = signal(0);
/** The row picked on each page, once you picked one. */
const picked = signal<Readonly<Record<string, string>>>({});
/** Rows you opened (true) or closed (false). */
const opened = signal<Readonly<Record<string, boolean>>>({});
const choice = signal(0);
/** Night or daylight; unknown until the terminal has said what its background is. */
const dark = signal<boolean | undefined>(undefined);
const depth = signal<ColorDepth>("truecolor");
/** Rows scrolled up from the chat's end. */
const chatBack = signal(0);
/** First panel row on screen; undefined keeps the picked row in view. */
const panelTop = signal<number | undefined>(undefined);

const moment = computed<Moment>(() => ({ started: started(), t: t(), answers: answers() }));
const look = computed(() => lookOf(dark() ?? true, depth()));
const pageKey = computed(() => (page() === ITEM17 ? `2.${sub()}` : `${page()}`));

/** What the last frame drew, for the wheel and paging. */
const drawn = { panel: { x: 0, y: 0, w: 0, h: 0, top: 0, max: 0 }, chat: { h: 0, max: 0 } };
let askedAt = 0;

const STATUS_WORD: Readonly<Record<Status, string>> = {
	done: "done",
	running: "now",
	waiting: "needs you",
	next: "",
	denied: "you said no",
	skipped: "skipped",
};

function groups(): Group[] {
	const m = moment();
	if (page() === 0) {
		if (!m.started) return [{ title: "Earlier jobs", entries: PAST }];
		const entries = STEPS.map((step): Entry => {
			const status = statusOf(step, m);
			const time = status === "done" && step.to > step.from ? took(step.from, step.to) : STATUS_WORD[status];
			return { id: step.id, title: step.title, status, note: time, detail: step.detail(m.answers) };
		});
		return [{ entries }];
	}
	if (page() === 1) {
		const files = changes(m).map(({ path, diff }): Entry => {
			const { added, removed } = counts(diff);
			return { id: path, title: path, note: `+${added} -${removed}`, detail: [{ kind: "diff", path, text: diff }] };
		});
		const title = files.length ? `${files.length} ${files.length === 1 ? "file" : "files"} on ${BRANCH}` : "Files";
		return [{ title, entries: files, empty: "No files changed yet." }];
	}
	if (page() === ITEM17) return item17(sub(), m);
	return page() === 3 ? memory(m) : helpers(m);
}

const entries = computed(() => groups().flatMap(group => group.entries));
const selected = computed(() => {
	const all = entries();
	const mine = picked()[pageKey()];
	if (mine && all.some(entry => entry.id === mine)) return mine;
	return (all.find(entry => entry.status === "waiting" || entry.status === "running") ?? all[0])?.id;
});
const isOpen = (id: string) =>
	opened()[`${pageKey()}/${id}`] ?? (page() === 4 || (page() === 1 && id === entries()[0]?.id));

// ─── Actions ────────────────────────────────────────────────────────────────

function goTo(next: number, nextSub = 0): void {
	batch(() => {
		page.set((next + PAGES.length) % PAGES.length);
		sub.set(nextSub);
		panelTop.set(undefined);
	});
}

/** Left and right walk every page, Item 17's four included. */
function turn(by: 1 | -1): void {
	const inside = sub() + by;
	if (page() === ITEM17 && inside >= 0 && inside < ITEM17_PAGES.length) return goTo(ITEM17, inside);
	const next = page() + by;
	goTo(next, next === ITEM17 && by < 0 ? ITEM17_PAGES.length - 1 : 0);
}

function pick(id: string): void {
	picked.set({ ...picked(), [pageKey()]: id });
	panelTop.set(undefined);
}

function toggle(id: string): void {
	const next = !isOpen(id);
	pick(id);
	opened.set({ ...opened(), [`${pageKey()}/${id}`]: next });
}

function answer(value: string): void {
	const waiting = waitingFor(moment());
	if (waiting === "land") {
		answers.set({ ...answers(), land: value });
		t.set(t() + 0.25);
	} else if (waiting === "push") {
		const push = value === "Allow once" ? "once" : value === "Allow for this job" ? "job" : "no";
		answers.set({ ...answers(), push });
		t.set(push === "no" ? END : t() + 0.25);
	}
	choice.set(0);
	chatBack.set(0);
}

function send(): void {
	const text = draft().text.trim();
	if (!text) return;
	draft.set({ text: "", cursor: 0 });
	chatBack.set(0);
	if (!started()) {
		prompt.set(text);
		started.set(true);
	} else if (waitingFor(moment()) === "land") answer(text);
	else {
		const at = t();
		const reply = "Noted. This is a mockup, so I can't act on it.";
		said.set([...said(), { kind: "you", at, text }, { kind: "trailcam", at, text: reply }]);
	}
}

function restart(): void {
	started.set(false);
	t.set(0);
	answers.set({});
	said.set([]);
	picked.set({});
	opened.set({});
	choice.set(0);
	chatBack.set(0);
	draft.set({ text: SAMPLE, cursor: SAMPLE.length });
	goTo(0);
}

function skip(): void {
	if (!started()) return send();
	const next = MOMENTS.find(at => at > t()) ?? END;
	t.set(Math.min(next, limit(answers())));
}

// ─── Painting ───────────────────────────────────────────────────────────────

interface Line {
	readonly text: string;
	readonly act?: string;
	readonly bed?: string;
}

const GLYPHS: Readonly<Record<Status, string>> = {
	done: "✓",
	running: "◐",
	waiting: "●",
	next: "○",
	denied: "✕",
	skipped: "–",
};
const colorOf: Readonly<Record<Status, string>> = {
	done: "success",
	running: "text",
	waiting: "warning",
	next: "dim",
	denied: "error",
	skipped: "dim",
};

function paintScreen(node: UiNode, cx: PaintContext) {
	const { theme, colors, fill, solid } = look();
	const W = cx.width;
	const H = cx.height ?? 24;
	if (dark() === undefined) return { rows: [] };
	const m = moment();
	const ask = askOf(m);
	const done = isDone(m);
	const running = m.started && !ask && !done;
	const inPanel = cx.focused(node);
	const editor = node.children()[0]!;
	const hover = cx.hovered(node)?.act;
	const frames = theme.symbols.spinnerFrames;
	const spin = running ? frames[Math.floor(cx.now() / 120) % frames.length]! : "";
	const dim = (text: string) => theme.fg("dim", text);
	const strong = (text: string) => theme.style("strong", text);
	const accent = (text: string) => theme.style("strong accent", text);
	const amber = (text: string) => theme.style("strong warning", text);
	const prose = (text: string) => text.replace(/`([^`]+)`/g, (_, code: string) => theme.style("code", code));
	const spread = (left: string, right: string, width: number) => {
		const room = Math.max(0, width - visibleWidth(right) - (right ? 1 : 0));
		return `${truncate(left, room, "…", true)}${right ? ` ${right}` : ""}`;
	};
	const keys = (...pairs: string[]) => {
		let out = "";
		for (let i = 0; i < pairs.length; i += 2) out += `${i ? "   " : ""}${strong(pairs[i]!)} ${dim(pairs[i + 1]!)}`;
		return out;
	};

	const side = W >= SIDE_BY_SIDE;
	const panelW = side ? Math.max(52, Math.min(68, Math.floor(W * 0.42))) : W;
	const chatW = side ? W - panelW : W;

	// ── Header
	const state = ask
		? solid(colors.amber, colors.stock, ` ${EYES} Waiting for you `)
		: running
			? `${accent(spin)} Working`
			: `${theme.fg("success", done ? "✓" : "○")} ${done ? "Done, all quiet" : "All quiet"}`;
	const place = m.started ? `${JOB}${W >= 90 ? dim(`   shop, ${BRANCH}`) : ""}` : dim("shop, main");
	const header = fill(colors.bar, spread(`  ${accent("TRAILCAM")}   ${place}`, `${state}  `, W), W);

	// ── Waiting bar
	const bar: Line[] = [];
	if (ask) {
		const inner = chatW - 5;
		const airy = side && H >= 34;
		const put = (text: string, act?: string) => bar.push({ text: `${theme.fg("warning", "▌")} ${text}`, act });
		if (airy) put("");
		else bar.push({ text: "", bed: colors.stock });
		put(`${solid(colors.amber, colors.stock, ` ${EYES} WAITING FOR YOU `)}  ${dim(ask.kind)}`);
		if (airy) put("");
		for (const row of wrap(strong(ask.title), inner)) put(row);
		if (ask.code) put(theme.style("code", ask.code));
		for (const row of wrap(ask.body, inner)) put(row);
		put("");
		const typing = draft().text !== "";
		ask.options.forEach((option, i) => {
			const on = (!inPanel && !typing && choice() === i) || hover === `ask=${i}`;
			put(on ? amber(`› ${i + 1}  ${option}`) : `  ${strong(`${i + 1}`)}  ${option}`, `ask=${i}`);
		});
		const how = inPanel
			? "Tab, then a number. Or click."
			: typing
				? ask.reply
					? "Enter sends what you typed as the answer."
					: "Enter sends your message. This stays until you answer it."
				: `Press a number, or ↑↓ and Enter${ask.reply ? ", or type your own answer" : ""}.`;
		if (airy) put("");
		for (const row of wrap(dim(how), inner)) put(row);
		if (airy) put("");
	}

	// ── Composer
	const field = cx.paint(editor, Math.max(1, chatW - 6));
	const composer = ["", ...field.rows.map((row, i) => `  ${i ? " " : inPanel ? dim("›") : accent("›")} ${row}`), ""];

	// ── Heights
	const footer = 2;
	const middle = Math.max(1, H - 1 - footer);
	const below = bar.length + composer.length;
	const free = Math.max(0, middle - below);
	const stacked = side ? 0 : Math.floor(free * 0.56);
	// Too short for both: the panel shows while you are in it, else the chat.
	const panelH = side ? middle : stacked >= 8 ? stacked : inPanel ? free : 0;
	const chatH = Math.max(0, side ? free : free - panelH);

	// ── Chat
	const chat: Line[] = [];
	const textW = Math.min(88, chatW - GUTTER - 4);
	if (!m.started) {
		const ink = welcomeInk(theme);
		chat.push({ text: "" });
		for (const row of LETTERING) chat.push({ text: `  ${ink.paint("core", row)}` });
		const intro = [
			"",
			`${accent("Trailside")}${dim(", design A")}`,
			"",
			"Your chat stays here. The job walks along beside it.",
			"When something needs you, an amber bar opens above the place where you type.",
			"",
			dim("This is a mockup. Everything in it is made up."),
			"",
			`Press ${strong("Enter")} to start the job below.`,
		];
		for (const text of intro) for (const row of wrap(text, chatW - 4)) chat.push({ text: `  ${row}` });
		// She crosses the frame above the place where you type, when there is room for the whole photo.
		const spare = chatH - chat.length;
		if (spare > 9) {
			for (let i = spare - 9; i > 0; i--) chat.push({ text: "" });
			const width = chatW - 4;
			const x = Math.round(width * 0.62);
			const walker = { sprite: SASSY_STRIDE, x, eyes: true };
			for (const row of photo(ink, { width, rows: 9, walker, walked: x + 6 })) chat.push({ text: `  ${row}` });
		}
	} else {
		let last = "";
		for (const item of chatOf(m, prompt(), said())) {
			if (item.kind === "mark") {
				if (last !== "mark") chat.push({ text: "" });
				const act = `step=${item.step}`;
				const text = hover === act ? theme.style("underline", item.text.replaceAll("`", "")) : prose(item.text);
				chat.push({ text: `  ${" ".repeat(GUTTER - 2)}${theme.fg("success", "✓")} ${text}`, act });
			} else {
				chat.push({ text: "" });
				const you = item.kind === "you";
				wrap(prose(item.text), textW).forEach((row, i) => {
					const name = i ? "" : you ? strong("You") : accent("Trailcam");
					chat.push({ text: `  ${padTo(name, GUTTER)}${row}`, bed: you ? colors.input : undefined });
				});
			}
			last = item.kind;
		}
		const live = STEPS.find(step => statusOf(step, m) === "running");
		if (live) {
			if (last !== "mark") chat.push({ text: "" });
			chat.push({ text: `  ${" ".repeat(GUTTER - 2)}${accent(spin)} ${dim(live.title)}`, act: `step=${live.id}` });
		}
	}
	const chatMax = Math.max(0, chat.length - chatH);
	const back = Math.min(chatBack(), chatMax);
	drawn.chat = { h: chatH, max: chatMax };
	const chatView = chat.slice(chatMax - back, chatMax - back + chatH);
	if (back && chatView.length) chatView[chatView.length - 1] = { text: `  ${dim(`↓ ${back} more`)}`, act: "chat-end" };

	// ── Panel
	const panel: Line[] = [];
	const panelHits: { row: number; col: number; width: number; act: string }[] = [];
	const tabs = (labels: readonly string[], active: number, act: string, numbered: boolean) => {
		let text = "  ";
		let col = visibleWidth(text);
		labels.forEach((label, i) => {
			const on = i === active;
			const shown = numbered ? `${i + 1} ${label}` : on ? `[${label}]` : ` ${label} `;
			const styled = on
				? numbered
					? inPanel
						? solid(colors.fern, colors.stock, shown)
						: theme.style("strong underline accent", shown)
					: accent(shown)
				: hover === `${act}=${i}`
					? theme.style("underline", shown)
					: numbered
						? `${dim(`${i + 1}`)} ${label}`
						: dim(shown);
			panelHits.push({ row: panel.length, col, width: visibleWidth(shown), act: `${act}=${i}` });
			text += `${styled}  `;
			col += visibleWidth(shown) + 2;
		});
		panel.push({ text: text.trimEnd() });
	};
	if (side && H >= 30) panel.push({ text: "" });
	tabs(PAGES, page(), "page", true);
	panel.push({ text: "" });
	if (page() === ITEM17) {
		tabs(ITEM17_PAGES, sub(), "sub", false);
		panel.push({ text: "" });
	}
	if (page() === 0) {
		const current = STEPS.findIndex(step => ["waiting", "running"].includes(statusOf(step, m)));
		const at = current < 0 ? 1 : current + 1;
		const caption = !m.started
			? "Nothing is running. Nothing needs you."
			: done
				? "Finished. Nothing needs you."
				: ask
					? amber(`${EYES} Stopped at step ${at}, waiting for you`)
					: `Step ${at} of ${STEPS.length}`;
		const clock = clockAt(m.t);
		const stamp = `${moonGlyph(moonAt(clock), { dark: theme.dark })} ${stampTime(clock, "clock")}`;
		if (m.started && side && panelH >= 26) {
			const width = panelW - 4;
			const x = Math.round((m.t / END) * (width - SASSY_STRIDE_SMALL.width));
			const walker = !done ? { sprite: SASSY_STRIDE_SMALL, x, eyes: !!ask } : undefined;
			const walked = done ? width : walker ? x + 4 : 0;
			for (const row of photo(welcomeInk(theme), { width, rows: 7, walker, walked }))
				panel.push({ text: `  ${row}` });
		}
		panel.push({ text: `  ${spread(caption, dim(stamp), panelW - 4)}` }, { text: "" });
	}

	const body: Line[] = [];
	const trail = page() === 0 && m.started;
	const roomy = panelH - panel.length >= STEPS.length * 2;
	let pickedAt = 0;
	let pickedEnd = 0;
	const details = (parts: readonly Detail[], rail: string) => {
		const width = panelW - 8;
		for (const part of parts) {
			const rows =
				part.kind === "diff"
					? renderDiffHunks(parseUnifiedDiff(part.text), width, { theme, path: part.path })
					: part.kind === "command"
						? wrap(`${dim("$")} ${strong(part.text)}`, width)
						: wrap(prose(part.text), width).map(row => (part.kind === "output" ? dim(row) : row));
			for (const row of rows) body.push({ text: `   ${rail}  ${row}` });
			body.push({ text: `   ${rail}` });
		}
	};
	for (const group of groups()) {
		if (group.title) body.push({ text: `  ${strong(group.title)}` });
		if (!group.entries.length) body.push({ text: `  ${dim(group.empty ?? "")}` });
		group.entries.forEach((entry, i) => {
			const { status } = entry;
			const on = inPanel && entry.id === selected();
			const open = isOpen(entry.id);
			const mark = status
				? theme.fg(colorOf[status], status === "running" && spin ? spin : GLYPHS[status])
				: dim("·");
			const waiting = status === "waiting" || entry.note === "waiting";
			const title =
				status === "running"
					? strong(entry.title)
					: waiting
						? amber(entry.title)
						: status === "next"
							? dim(entry.title)
							: entry.title;
			const note = waiting ? amber(entry.note ?? "") : dim(entry.note ?? "");
			const act = `row=${entry.id}`;
			if (entry.id === selected()) pickedAt = body.length;
			body.push({
				text: spread(
					` ${on ? accent("›") : " "} ${mark}  ${title}`,
					`${note} ${dim(open ? "▾" : "▸")} `,
					panelW - 1,
				),
				act,
				bed: on || hover === act ? colors.select : undefined,
			});
			const more = i < group.entries.length - 1;
			const walked = status !== "next" && status !== "running" && status !== "waiting";
			const rail = trail && more ? theme.fg(walked ? "success" : "borderMuted", walked ? "│" : "┆") : " ";
			if (open) details(entry.detail, rail);
			else if (trail && more && roomy) {
				const command = status === "running" ? entry.detail.find(part => part.kind === "command") : undefined;
				body.push({ text: `   ${rail}  ${command ? dim(command.text) : ""}` });
			}
			if (entry.id === selected()) pickedEnd = body.length;
		});
		body.push({ text: "" });
	}
	while (body.length && !body.at(-1)!.act && visibleWidth(body.at(-1)!.text.trim()) === 0) body.pop();
	// Stacked, the panel's last row stays empty so the chat under it starts clean.
	const bodyH = Math.max(0, panelH - panel.length - (side ? 0 : 1));
	const bodyMax = Math.max(0, body.length - bodyH);
	const follow = pickedEnd > bodyH - 1 ? Math.min(Math.max(0, pickedAt - 1), pickedEnd - bodyH + 1) : 0;
	const top = Math.max(0, Math.min(bodyMax, panelTop() ?? follow));
	drawn.panel = { x: side ? chatW : 0, y: 1, w: panelW, h: panelH, top, max: bodyMax };
	const shown = body.slice(top, top + bodyH);
	if (top < bodyMax && shown.length) shown[shown.length - 1] = { text: `  ${dim(`↓ ${bodyMax - top + 1} more`)}` };
	if (top > 0 && shown.length > 1) shown[0] = { text: `  ${dim(`↑ ${top + 1} more`)}` };
	const panelRows = [...panel, ...shown].slice(0, panelH);

	// ── Together
	const rows: string[] = [header];
	const hits: Hit[] = [];
	const hit = (row: number, col: number, width: number, act?: string) => {
		if (act) hits.push({ node, row, col, width, height: 1, act });
	};
	const panelRow = (i: number, col: number, y: number) => {
		const line = panelRows[i];
		if (line) {
			hit(y, col, panelW, line.act);
			for (const tab of panelHits) if (tab.row === i) hit(y, col + tab.col, tab.width, tab.act);
		}
		return fill(line?.bed ?? colors.bar, line?.text ?? "", panelW);
	};
	const left: Line[] = Array.from({ length: chatH }, (_, i) => chatView[i] ?? { text: "" });
	for (const line of bar) left.push({ bed: colors.waitBed, ...line });
	for (const text of composer) left.push({ text, bed: colors.input, act: "say" });
	if (!side) for (let i = 0; i < panelH; i++) rows.push(panelRow(i, 0, rows.length));
	// On a very short screen the chat's top goes first; the bar and the composer stay.
	const kept = left.slice(Math.max(0, left.length - (middle - (side ? 0 : panelH))));
	const fieldRow = rows.length + kept.length - composer.length + 1;
	kept.forEach((line, i) => {
		const y = rows.length;
		hit(y, 0, chatW, line.act);
		rows.push(fill(line.bed ?? colors.stock, line.text, chatW) + (side ? panelRow(i, chatW, y) : ""));
	});
	for (const inner of field.hits ?? []) hits.push({ ...inner, row: inner.row + fieldRow, col: inner.col + 4 });

	const help = inPanel
		? keys("←→", "page", "↑↓", "pick", "Enter", isOpen(selected() ?? "") ? "close" : "open", "Tab", "back to chat")
		: ask
			? keys(`1-${ask.options.length}`, "answer", "Tab", "side panel", "PgUp PgDn", "scroll")
			: keys("Enter", "send", "Tab", "side panel", "Alt+1-5", "page", "PgUp PgDn", "scroll");
	const mockup = `${dim("mockup")}  ${keys("^N", "skip ahead", "^R", "restart", "^T", dark() ? "daylight" : "night", "^C", "quit")}`;
	rows.push(fill(colors.stock, `  ${help}`, W), fill(colors.stock, `  ${mockup}`, W));
	const cursor: Cell | undefined = field.cursor && { row: field.cursor.row + fieldRow, col: field.cursor.col + 4 };
	return { rows, hits, ...(cursor ? { cursor } : {}) };
}

// ─── Running it ─────────────────────────────────────────────────────────────

export async function run(): Promise<void> {
	defineRolePainter("overlay", "trailside", paintScreen);
	let screen: UiNode | undefined;
	let editor: UiNode | undefined;
	let toggled = false;
	const quit = Promise.withResolvers<void>();

	function act(name: string, value: string): void {
		const at = Number(value);
		if (name === "say") surface.focus(editor!);
		else if (name === "ask") answer(askOf(moment())?.options[at] ?? "");
		else if (name === "chat-end") chatBack.set(0);
		else {
			surface.focus(screen!);
			if (name === "page") goTo(at);
			else if (name === "sub") goTo(ITEM17, at);
			else if (name === "step") {
				goTo(0);
				pick(value);
				opened.set({ ...opened(), [`0/${value}`]: true });
			} else toggle(value);
		}
	}

	function panelKey({ id }: KeyEvent): void {
		const all = entries();
		const at = all.findIndex(entry => entry.id === selected());
		const { h, top, max } = drawn.panel;
		if (id === "left") turn(-1);
		else if (id === "right") turn(1);
		else if (id === "up" && at > 0) pick(all[at - 1]!.id);
		else if (id === "down" && at < all.length - 1) pick(all[at + 1]!.id);
		else if ((id === "enter" || id === "space") && at >= 0) toggle(all[at]!.id);
		else if (id === "escape") surface.focus(editor!);
		else if (id === "pageDown") panelTop.set(Math.min(max, top + Math.floor(h / 2)));
		else if (id === "pageUp") panelTop.set(Math.max(0, top - Math.floor(h / 2)));
		else if (/^[1-5]$/.test(id)) goTo(Number(id) - 1);
	}

	function onKey(key: KeyEvent): boolean {
		if (key.kind === "release") return true;
		const { id } = key;
		const jump = /^alt\+([1-5])$/.exec(id);
		if (id === "ctrl+c") quit.resolve();
		else if (id === "ctrl+t") {
			toggled = true;
			dark.set(!dark());
		} else if (id === "ctrl+r") {
			restart();
			surface.focus(editor!);
		} else if (id === "ctrl+n") skip();
		else if (id === "tab" || id === "shift+tab") surface.focus(surface.focused() === editor ? screen! : editor!);
		else if (jump) {
			goTo(Number(jump[1]) - 1);
			if (!drawn.panel.h) surface.focus(screen!);
		} else if (surface.focused() === screen) panelKey(key);
		else {
			const ask = askOf(moment());
			const empty = draft().text === "";
			if (ask && empty) {
				const settled = performance.now() - askedAt > SETTLE_MS;
				const count = ask.options.length;
				const digit = /^[1-9]$/.test(id) ? Number(id) : 0;
				if (id === "up" || id === "down") choice.set((choice() + (id === "up" ? count - 1 : 1)) % count);
				else if (id === "enter") settled && answer(ask.options[choice()]!);
				else if (digit && digit <= count) settled && answer(ask.options[digit - 1]!);
				else return false;
				return true;
			}
			const { h, max } = drawn.chat;
			if (id === "enter") send();
			else if (id === "pageUp") chatBack.set(Math.min(max, chatBack() + Math.floor(h / 2)));
			else if (id === "pageDown") chatBack.set(Math.max(0, chatBack() - Math.floor(h / 2)));
			else return false;
		}
		return true;
	}

	/** The wheel scrolls what the pointer is over. */
	function onWheel(event: InputEvent): boolean {
		if (event.type !== "mouse") return false;
		const { button, row, col } = event.mouse;
		const by = button === "wheel-up" ? -3 : button === "wheel-down" ? 3 : 0;
		if (!by) return false;
		const { x, y, w, h, top, max } = drawn.panel;
		if (col >= x && col < x + w && row >= y && row < y + h) panelTop.set(Math.max(0, Math.min(max, top + by)));
		else chatBack.set(Math.max(0, Math.min(drawn.chat.max, chatBack() - by)));
		return true;
	}

	const surface = createSurface(() => ({
		layer: (
			<overlay
				key="screen"
				role="trailside"
				size="full"
				ref={node => (screen = node)}
				onKey={onKey}
				onAction={(name, event) => {
					const [head = "", ...rest] = name.split("=");
					act(head, event.value ?? rest.join("="));
				}}
			>
				<editor
					key="say"
					ref={node => (editor = node)}
					text={() => draft().text}
					cursor={() => draft().cursor}
					maxLines={5}
					term={{ caretEnd: "none" }}
					ghost={() => (draft().text ? undefined : askOf(moment())?.reply || "Say something")}
					onFocus={() => surface.focus(editor!)}
					onEdit={edit => {
						const { text } = draft.peek();
						if (edit.len !== text.length) return;
						draft.set({ text: text.slice(0, edit.from) + edit.text + text.slice(edit.to), cursor: edit.cursor });
					}}
				/>
			</overlay>
		),
	}));
	surface.focus(editor!);

	const host = await startHost({
		surface,
		theme: () => look().theme,
		title: "Trailcam",
		native: false,
		intercept: onWheel,
	});
	batch(() => {
		depth.set(depthOf(host.driver.capabilities));
		dark.set(host.driver.capabilities.dark);
	});
	// Some terminals answer late; one that never answers counts as dark.
	host.driver.onCapabilities(capabilities => {
		depth.set(depthOf(capabilities));
		if (!toggled) dark.set(capabilities.dark);
	});
	host.setMouse("any");

	let title = "";
	const timer = setInterval(() => {
		if (started() && t() < limit(answers())) t.set(Math.min(limit(answers()), t() + TICK_MS / 1000));
		const waiting = waitingFor(moment());
		const next = waiting
			? `${EYES} Waiting for you: ${askOf(moment())!.title}`
			: started()
				? `Trailcam: ${JOB}`
				: "Trailcam";
		if (next !== title) {
			if (waiting) askedAt = performance.now();
			host.driver.setTitle((title = next));
		}
	}, TICK_MS);
	await quit.promise;
	clearInterval(timer);
	await host.stop();
}
