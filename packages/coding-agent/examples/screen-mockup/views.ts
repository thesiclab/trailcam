/** What each page of the station looks like. Everything here only reads: it turns state into rows. */
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { fitStamp, moonAt, moonGlyph } from "../../src/ui/welcome/stamp";
import {
	beside,
	BLANK,
	ends,
	lead,
	padTo,
	type Part,
	type Pen,
	prose,
	type Row,
	row,
	truncate,
	visibleWidth,
} from "./paper";
import { scene, stretch } from "./scene";
import { type Ask, clock, type Job, spoken, type Station, type StepState } from "./sim";
import { DOORS, type FileChange, MEMORY, TIMED } from "./story";

export type Page = "station" | "camera" | "item17" | "memory";
export type Tab = "chat" | "changes" | "helpers";
export const TABS: readonly Tab[] = ["chat", "changes", "helpers"];

export interface View {
	page: Page;
	/** The job looked at, or chosen on the station. */
	job: Job;
	/** The user moved to a job on the station; until then the oldest ask is the chosen one. */
	moved: boolean;
	tab: Tab;
	/** The chosen step, file, helper or memory page. */
	at: number | undefined;
	readonly open: Set<string>;
	/** Rows scrolled away from where the page rests; the painter keeps it in range. */
	scroll: number;
	/** Keep the chosen row in view (off while the wheel is used). */
	follow: boolean;
	/** The composer has the keys. */
	writing: boolean;
	/** When a pretend touch for the window or Sas Mode lands. */
	touch: { readonly what: "window" | "sas"; readonly at: number } | undefined;
}

/** The composer's text field, as the screen places it. */
export interface Field {
	readonly empty: boolean;
	paint(width: number): {
		readonly rows: readonly string[];
		readonly cursor?: { readonly row: number; readonly col: number };
	};
}

/** Terminals this wide show two things side by side. */
const WIDE = 136;

const SPIN = ["◐", "◓", "◑", "◒"];

function glyph(state: StepState, now: number, pen: Pen): string {
	if (state === "done") return pen.good("✓");
	if (state === "running") return pen.strong(SPIN[Math.floor(now / 250) % 4]!);
	if (state === "waiting") return pen.lit("◆");
	return pen.faint(state === "skipped" ? "–" : "○");
}

function waited(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min`;
}

function bar(share: number, width: number, pen: Pen): string {
	const full = Math.round(share * width);
	return pen.good("━".repeat(full)) + pen.faint("─".repeat(width - full));
}

const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** The ask the letter keys answer on this page, if any. */
export function activeAsk(station: Station, view: View): Ask | undefined {
	if (view.page === "camera") return view.job.ask;
	if (view.page !== "station") return undefined;
	return (view.moved ? view.job.ask : undefined) ?? station.asks[0];
}

/** Other jobs that wait while this page is not showing them. */
export function elsewhere(station: Station, view: View): Ask[] {
	if (view.page === "station") return [];
	return station.asks.filter(ask => view.page !== "camera" || ask.job !== view.job);
}

// ─── What needs the user ────────────────────────────────────────────────────

function askBlock(ask: Ask, width: number, now: number, pen: Pen, keys: boolean): Row[] {
	const approval = ask.kind === "approval";
	const title = `${approval ? "!" : "?"} ${ask.job.spec.short} needs your ${approval ? "OK" : "answer"}`;
	const inner = width - 4;
	const body: Row[] = [...prose(ask.title, inner, pen.strong), ...prose(ask.detail, inner, pen.quiet), BLANK];
	if (ask.job.touchAt !== undefined) {
		body.push(
			row(
				`${glyph("running", now, pen)} ${pen.strong("Touch your YubiKey")}${pen.quiet("  (the mockup does it for you)")}`,
			),
		);
		for (let i = 1; i < ask.options.length; i++) body.push(BLANK);
	} else {
		for (const option of ask.options) {
			const act = `answer:${ask.job.number}:${option.key}`;
			const label = `${pen.flag(` ${option.key} `)}  ${option.label}`;
			const hint = approval && option.key === "A" ? pen.quiet("  then touch your YubiKey") : "";
			body.push(row(pen.tap(truncate(label + hint, inner), act)));
		}
	}
	const wait = pen.quiet(`waiting ${waited(now - ask.since)}`);
	const head = ends(
		row(pen.flag(` ${title} `)),
		row(keys ? wait : pen.quiet("click, or Esc then the letter ")),
		width,
	);
	return [head, ...pen.bed(lead(body, `${pen.lit("▌")}  `), width).slice(1)];
}

// ─── The station ────────────────────────────────────────────────────────────

function trail(job: Job, now: number, pen: Pen): string {
	return job.spec.steps.map((_, i) => glyph(job.stepState(i, now), now, pen)).join(pen.faint("─"));
}

function movingRows(job: Job, width: number, now: number, pen: Pen): Row[] {
	const { steps, helpers, short } = job.spec;
	const at = job.reached === 0 ? "starting" : `${job.reached} of ${steps.length}`;
	const right = row(`${trail(job, now, pen)}  ${pen.quiet(at.padStart(8))} `);
	const next = steps[job.reached];
	const then = width >= WIDE && next ? pen.quiet(`then: ${next.name}`) : "";
	const doing = width >= WIDE ? padTo(job.doing(now), 44) : job.doing(now);
	const out = [
		ends(row(` ${pen.key(String(job.number))}  ${pen.strong(padTo(short, 12))}${doing}${then}`), right, width),
	];
	for (const helper of helpers) {
		const { state, line } = job.helper(helper, now);
		if (state === "running")
			out.push(row(`${" ".repeat(16)}${pen.quiet(truncate(`${helper.name}: ${line}`, width - 18))}`));
	}
	return out;
}

function restRow(job: Job, width: number, now: number, pen: Pen): Row {
	const mark = job.state === "asleep" ? pen.quiet("☾") : pen.good("✓");
	const right = job.state === "asleep" ? `wakes ${job.spec.wakes} ` : `done ${clock(job.endedAt!)} `;
	const left = row(
		` ${pen.key(String(job.number))}  ${padTo(job.spec.short, 12)}${mark} ${pen.quiet(job.doing(now))}`,
	);
	return ends(left, row(pen.quiet(right)), width);
}

function headline(station: Station): string {
	const asks = station.asks.length;
	if (asks > 0) return asks === 1 ? "One thing needs you" : `${asks} things need you`;
	return station.calm ? "All quiet. Nothing needs you and nothing is running." : "Nothing needs you";
}

function stationPage(station: Station, view: View, width: number, height: number, pen: Pen): Row[] {
	const { now, jobs } = station;
	const inner = width - 2;
	const active = activeAsk(station, view);
	const chosen = view.moved ? view.job : active?.job;
	const out: Row[] = [];

	if (height >= 26) {
		const fits = Math.max(1, Math.floor(inner / 20));
		const rank = { waiting: 0, moving: 1, asleep: 2, done: 3 };
		const shown = [...jobs]
			.sort((a, b) => rank[a.state] - rank[b.state] || b.number - a.number)
			.slice(0, fits)
			.sort((a, b) => a.number - b.number);
		const each = stretch(inner, shown.length);
		const names = shown.map((job): Part => {
			const name = truncate(` ${job.number} ${job.spec.short} `, each - 1);
			const styled = job.ask ? pen.flag(name) : job.state === "moving" ? pen.strong(name) : pen.quiet(name);
			const left = Math.max(0, Math.floor((each - visibleWidth(name)) / 2));
			return { text: padTo(" ".repeat(left) + styled, each), act: `camera:${job.number}` };
		});
		const picture = scene(shown, inner, now, pen).map(line => ({
			text: line,
			hot: shown.map((job, i) => ({ col: i * each, width: each, act: `camera:${job.number}` })),
		}));
		out.push(...picture, row(...names), BLANK);
	}

	const moving = jobs.filter(job => job.state === "moving");
	const resting = jobs.filter(job => job.state === "done" || job.state === "asleep");
	const counts = [moving.length > 0 && `${moving.length} moving`, resting.length > 0 && `${resting.length} resting`];
	out.push(
		ends(row(` ${pen.strong(headline(station))}`), row(pen.quiet(`${counts.filter(Boolean).join(", ")} `)), inner),
		BLANK,
	);

	const asks: Row[] = [];
	for (const ask of station.asks) {
		if (ask === active) asks.push(...lead(askBlock(ask, inner - 2, now, pen, true), " "), BLANK);
		else {
			const title = ` ${ask.kind === "approval" ? "!" : "?"} ${ask.job.spec.short} `;
			const line = ends(
				row(` ${pen.flag(title)} ${ask.title}`),
				row(pen.quiet(`waiting ${waited(now - ask.since)} `)),
				inner,
			);
			asks.push(...pen.pick([line], inner, `choose:${ask.job.number}`, false), BLANK);
		}
	}
	if (asks.length === 0) {
		const said = station.calm
			? "Every job is done or asleep. If that changes, it shows here."
			: "Your jobs are getting on. One that stops for you shows up here.";
		asks.push(...lead(prose(said, Math.min(70, inner - 2), pen.quiet), " "), BLANK);
	}

	const list: Row[] = [];
	const section = (title: string, rows: Row[]): void => {
		if (rows.length > 0) list.push(row(` ${pen.quiet(title)}`), ...rows, BLANK);
	};
	const pickable = (job: Job, rows: Row[]): Row[] => pen.pick(rows, inner, `camera:${job.number}`, job === chosen);
	section(
		"Moving",
		moving.flatMap(job => pickable(job, movingRows(job, inner, now, pen))),
	);
	section(
		"Resting",
		resting.flatMap(job => pickable(job, [restRow(job, inner, now, pen)])),
	);

	out.push(...asks, ...list);
	return lead(out, " ");
}

// ─── One camera: the chat and its trail of work ─────────────────────────────

function diff(change: FileChange, width: number, pen: Pen): Row[] {
	const added = change.lines.filter(l => l[0] === "+").length;
	const gone = change.lines.filter(l => l[0] === "-").length;
	const out = [ends(row(pen.strong(change.path)), row(`${pen.good(`+${added}`)} ${pen.bad(`−${gone}`)} `), width)];
	for (const [sign, number, text] of change.lines) {
		const line = `${pen.faint(String(number).padStart(4))} ${sign === "-" ? "−" : sign} ${replaceTabs(text)}`;
		const cut = truncate(line, width);
		if (sign === " ") out.push(row(pen.quiet(cut)));
		else
			out.push(
				row(
					pen.fill(
						sign === "+" ? pen.good(cut) : pen.bad(cut),
						width,
						pen.theme.hex(sign === "+" ? "toolSuccessBg" : "toolErrorBg"),
					),
				),
			);
	}
	return out;
}

/** What a step did: its command and output, its diff, or the helper's own lines. */
function detail(job: Job, index: number, width: number, now: number, pen: Pen): Row[] {
	const step = job.spec.steps[index]!;
	const done = job.stepState(index, now) === "done";
	const share = job.progress(index, now);
	const out: Row[] = [];
	if (step.command) out.push(...prose(`$ ${step.command}`, width, pen.strong));
	if (step.output) {
		const shown = done ? step.output.length : Math.floor(share * step.output.length);
		for (const line of step.output.slice(0, shown)) out.push(...(line ? prose(line, width, pen.quiet) : [BLANK]));
	}
	if (step.files) {
		if (done) for (const file of step.files(job.answer)) out.push(...diff(file, width, pen), BLANK);
		else out.push(row(pen.quiet("The change shows up here once it is written.")));
	}
	for (const helper of job.spec.helpers.filter(h => h.step === index && !step.command)) {
		out.push(row(`${pen.strong(helper.name)}  ${pen.quiet(truncate(helper.task, width - helper.name.length - 2))}`));
		const shown = Math.max(1, Math.ceil(share * helper.lines.length));
		for (const line of helper.lines.slice(0, shown)) out.push(row(pen.quiet(truncate(`  ${line}`, width))));
		if (done) out.push(row(`  ${pen.good("✓")} ${helper.result}`));
	}
	while (out.at(-1) === BLANK) out.pop();
	return out.length > 0 ? out : [row(pen.quiet(done ? step.result : "Nothing to show yet"))];
}

/** The step a wide terminal shows beside the chat: the chosen one, else the newest. */
function shownStep(view: View): number {
	return view.at ?? Math.max(0, view.job.reached - 1);
}

function log(view: View, width: number, now: number, pen: Pen, inline: boolean): Row[] {
	const { job } = view;
	const text = width - 10;
	const out: Row[] = [];
	let stamped = "";
	const add = (rows: Row[], at: number | undefined, mark: string): void => {
		const time = at === undefined ? "" : clock(at);
		const show = time !== stamped && time !== "";
		if (show) stamped = time;
		out.push(...lead(rows, `       ${pen.faint("│")} `, ` ${pen.quiet(show ? time : "     ")} ${mark} `));
	};
	const gap = (): void => void out.push(row(`       ${pen.faint("│")}`));

	job.entries.forEach((entry, i) => {
		const before = job.entries[i - 1];
		const quietPair =
			before && before.kind !== "you" && before.kind !== "say" && entry.kind !== "say" && entry.kind !== "you";
		if (before && !quietPair) gap();
		if (entry.kind === "you") {
			const rows = prose(entry.text, Math.min(text - 2, 88));
			add(
				rows.map(r => row(pen.fill(` ${r.text}`, Math.min(text, 90), pen.theme.hex("userMessageBg")))),
				entry.at,
				pen.strong("▸"),
			);
		} else if (entry.kind === "say") {
			add(prose(spoken(entry, now), Math.min(text, 88)), entry.at, pen.faint("│"));
		} else if (entry.kind === "answer") {
			const said = entry.yes ? "You said: " : "You said no: ";
			add(
				[row(truncate(`${pen.quiet(said)}${entry.text}`, text))],
				entry.at,
				entry.yes ? pen.good("✓") : pen.bad("✕"),
			);
		} else if ("step" in entry) {
			const step = job.spec.steps[entry.step]!;
			const state = job.stepState(entry.step, now);
			const running = state === "running";
			const open = inline && view.open.has(`${job.number}:${entry.step}`);
			const name = pen.strong(padTo(running ? step.doing : step.name, Math.min(28, text - 14)));
			const result = running ? bar(job.progress(entry.step, now), 14, pen) : pen.quiet(step.result);
			const more = inline ? (open ? "▾ " : "▸ ") : shownStep(view) === entry.step ? "▸ " : "  ";
			const line = ends(row(`${name}  ${result}`), row(pen.quiet(more)), text);
			add(pen.pick([line], text, `step:${entry.step}`, view.at === entry.step), entry.at, glyph(state, now, pen));
			if (open) add(lead(detail(job, entry.step, text - 4, now, pen), "  "), undefined, pen.faint("│"));
		} else if ("page" in entry) {
			const verb = entry.kind === "recall" ? "Remembered" : "Wrote down";
			const line = truncate(`${pen.quiet(`${verb}: ${entry.text}`)}  ${pen.faint(entry.page)}`, text);
			add([row(pen.tap(line, `memory:${entry.page}`))], entry.at, pen.quiet("≈"));
		}
	});
	const ahead = job.spec.steps
		.map((step, i) => ({ step, state: job.stepState(i, now) }))
		.filter(s => s.state === "next" || s.state === "waiting" || s.state === "skipped");
	if (ahead.length > 0) gap();
	for (const { step, state } of ahead) {
		const note =
			state === "waiting" ? pen.lit("  after your answer") : state === "skipped" ? pen.quiet("  not done") : "";
		out.push(row(`       ${glyph(state, now, pen)} ${pen.quiet(step.name)}${note}`));
	}
	return out;
}

function changesPage(view: View, width: number, now: number, pen: Pen): Row[] {
	const files = view.job.changes(now);
	if (files.length === 0)
		return lead(prose("No files changed yet. They show up here as soon as one is.", width - 2, pen.quiet), "  ");
	const at = Math.min(view.at ?? 0, files.length - 1);
	const wide = width >= WIDE;
	const listWidth = wide ? 44 : width - 2;
	const out: Row[] = [row(` ${pen.strong(count(files.length, "file"))}${pen.quiet(" changed in this job")}`), BLANK];
	files.forEach((file, i) => {
		const added = file.lines.filter(l => l[0] === "+").length;
		const gone = file.lines.filter(l => l[0] === "-").length;
		const line = ends(
			row(` ${i === at ? "▸" : " "} ${file.path}`),
			row(`${pen.good(`+${added}`)} ${pen.bad(`−${gone}`)} `),
			listWidth,
		);
		out.push(...pen.pick([line], listWidth, `at:${i}`, i === at));
	});
	const shown = diff(files[at]!, wide ? width - listWidth - 4 : width - 3, pen);
	return lead(wide ? beside(out, [BLANK, BLANK, ...shown], listWidth + 2) : [...out, BLANK, ...lead(shown, " ")], " ");
}

function helpersPage(view: View, width: number, now: number, pen: Pen): Row[] {
	const { job } = view;
	const { helpers } = job.spec;
	if (helpers.length === 0)
		return lead(prose("This job works alone. Helpers show up here when it calls some.", width - 2, pen.quiet), "  ");
	const inner = Math.min(width - 2, 104);
	const out: Row[] = [
		row(` ${pen.strong(count(helpers.length, "helper"))}${pen.quiet(` for ${job.spec.short}`)}`),
		BLANK,
	];
	helpers.forEach((helper, i) => {
		const { state, line } = job.helper(helper, now);
		const share = job.progress(helper.step, now);
		const right =
			state === "running"
				? row(`${bar(share, 14, pen)} `)
				: row(pen.quiet(state === "done" ? "done " : "not started "));
		const rows = [
			ends(
				row(` ${glyph(state, now, pen)} ${pen.strong(padTo(helper.name, 16))}${pen.quiet(helper.task)}`),
				right,
				inner,
			),
			row(`   ${truncate(line, inner - 4)}`),
		];
		out.push(...pen.pick(rows, inner, `at:${i}`, i === (view.at ?? 0)));
		if (i === (view.at ?? 0) && state !== "next") {
			const said = helper.lines.slice(0, Math.max(1, Math.ceil(share * helper.lines.length)));
			for (const l of said) out.push(row(pen.quiet(`     ${truncate(l, inner - 6)}`)));
		}
		out.push(BLANK);
	});
	return lead(out, " ");
}

// ─── Item 17 and memory ─────────────────────────────────────────────────────

function item17Page(station: Station, view: View, width: number, pen: Pen): Row[] {
	const { now } = station;
	const wide = width >= WIDE;
	const each = wide ? Math.floor((width - 6) / 2) : width - 2;
	const window = station.windowUntil > now;
	const sas = station.sasUntil > now;
	const title = (text: string, note = ""): Row => row(` ${pen.strong(text)}${note ? `  ${pen.quiet(note)}` : ""}`);
	const touching = (what: "window" | "sas", idle: string): string =>
		view.touch?.what === what ? `${glyph("running", now, pen)} touch your YubiKey` : idle;
	const control = (key: string, name: string, on: boolean, state: string, act: string): Row =>
		row(pen.tap(` ${pen.key(key)}  ${padTo(name, 17)}${on ? pen.good("● ") : pen.quiet("○ ")}${state}`, act));

	const left: Row[] = [
		title("Item 17 is running", `${count(DOORS.length, "door")}, ${count(TIMED.length, "timed job")}`),
		BLANK,
		control(
			"W",
			"Approval window",
			window,
			touching("window", window ? `open until ${clock(station.windowUntil)}` : "shut"),
			"window",
		),
		control("S", "Sas Mode", sas, touching("sas", sas ? `on until ${clock(station.sasUntil)}` : "off"), "sas"),
		BLANK,
		title("Waiting for you"),
	];
	if (station.asks.length === 0) left.push(row(pen.quiet(" Nothing")));
	for (const ask of station.asks) {
		const line = row(
			truncate(` ${pen.flag(` ${ask.kind === "approval" ? "!" : "?"} ${ask.job.spec.short} `)} ${ask.title}`, each),
		);
		left.push(...pen.pick([line], each, `camera:${ask.job.number}`, false));
	}
	left.push(BLANK, title("Decided"));
	for (const d of station.decided.slice(0, 5)) {
		const mark = d.yes ? `${pen.good("✓")} yes` : `${pen.bad("✕")} no `;
		left.push(ends(row(` ${mark}  ${d.what}`), row(pen.quiet(`${d.who}, ${d.at} `)), each));
	}

	const right: Row[] = [title("Doors", "what the agent can reach; the keys stay behind them")];
	for (const door of DOORS) {
		const works = door.tier === "free" || (door.tier === "window" && window);
		const state = door.tier === "touch" ? "◆ asks each time" : works ? "● works now" : "○ needs the window";
		right.push(
			ends(
				row(` ${padTo(door.name, 15)}${pen.quiet(door.can)}`),
				row(`${works ? pen.good(state) : pen.quiet(state)} `),
				each,
			),
		);
	}
	right.push(BLANK, title("Timed jobs", "each runs as its own user"));
	for (const job of TIMED) {
		right.push(
			ends(
				row(` ${job.ok ? pen.good("✓") : pen.bad("✕")} ${padTo(job.name, 13)}${pen.quiet(job.last)}`),
				row(pen.quiet(`next ${job.next} `)),
				each,
			),
		);
	}
	return lead(wide ? beside(left, right, each + 3) : [...left, BLANK, ...right], " ");
}

function memoryPage(station: Station, view: View, width: number, pen: Pen): Row[] {
	const at = view.at ?? 0;
	const page = MEMORY[at]!;
	const wide = width >= 96;
	const listWidth = wide ? 40 : width - 2;
	const uses = station.jobs.flatMap(job =>
		job.entries.flatMap(e => (e.kind === "recall" || e.kind === "save" ? [{ job, entry: e }] : [])),
	);
	const list: Row[] = [row(` ${pen.strong("Essence")}${pen.quiet("  what Trailcam remembers")}`), BLANK];
	MEMORY.forEach((m, i) => {
		const used = uses.some(u => u.entry.page === m.id);
		const line = ends(
			row(` ${i === at ? "▸" : " "} ${padTo(m.kind, 11)}${m.title}`),
			row(used ? pen.quiet("used ") : ""),
			listWidth,
		);
		list.push(...pen.pick([line], listWidth, `at:${i}`, i === at));
	});
	const room = Math.min(76, wide ? width - listWidth - 5 : width - 4);
	const body: Row[] = [row(`${pen.strong(page.title)}  ${pen.quiet(page.kind)}`), BLANK];
	for (const line of page.lines) {
		const item = /^(- |\d\. )(.*)$/.exec(line);
		if (item) body.push(...lead(prose(item[2]!, room - item[1]!.length), " ".repeat(item[1]!.length), item[1]!));
		else body.push(...(line ? prose(line, room) : [BLANK]));
	}
	for (const { job, entry } of uses.filter(u => u.entry.page === page.id)) {
		if (entry.kind === "save") body.push(row(`${pen.good("+")} ${truncate(entry.text, room - 2)}`));
		const verb = entry.kind === "save" ? "Written by" : "Read by";
		body.push(
			BLANK,
			row(pen.tap(pen.quiet(`≈ ${verb} ${job.spec.short} at ${clock(entry.at)}`), `camera:${job.number}`)),
		);
	}
	return lead(wide ? beside(list, body, listWidth + 3) : [...list, BLANK, ...lead(body, " ")], " ");
}

// ─── The frame around every page ────────────────────────────────────────────

function header(station: Station, view: View, width: number, pen: Pen): Row {
	const { ink } = pen;
	const place = (text: string, act: string, on: boolean): Part => {
		const styled = ink.paint("stampText", on ? `▸ ${text}` : `  ${text}`);
		return pen.tap(on ? pen.strong(styled) : styled, act);
	};
	const parts: Part[] = [` ${ink.paint("stampName", "TRAILCAM")} `];
	if (view.page === "camera") {
		const { job } = view;
		parts.push(
			place("Station", "station", false),
			ink.paint("stampText", "  /  "),
			pen.strong(ink.paint("stampText", `${job.number} ${job.spec.short}`)),
			"  ",
		);
		const sizes = { chat: 0, changes: job.changes(station.now).length, helpers: job.spec.helpers.length };
		for (const tab of TABS) {
			const name = tab[0]!.toUpperCase() + tab.slice(1);
			parts.push(place(sizes[tab] > 0 ? `${name} ${sizes[tab]}` : name, `tab:${tab}`, tab === view.tab), " ");
		}
	} else {
		parts.push(
			place("The Station", "station", view.page === "station"),
			"  ",
			place("Item 17", "item17", view.page === "item17"),
			"  ",
			place("Memory", "memory", view.page === "memory"),
		);
	}
	const moon = moonGlyph(moonAt(new Date()), { dark: true });
	const time = clock(station.now);
	const sas = station.sasUntil > station.now ? "Sas Mode on   " : "";
	const left = row(...parts);
	const right = [`${sas}mockup   ${moon} ${time} `, `${sas}${time} `, `${time} `].map(t => ink.paint("stampText", t));
	const text = fitStamp({ left: [left.text], right }, width);
	return { text: pen.fill(text, width, ink.hex("stampBar"), ink.hex("stampText")), hot: left.hot };
}

export function hints(
	station: Station,
	view: View,
	empty: boolean,
): (readonly [key: string, label: string, act?: string])[] {
	const ask = activeAsk(station, view);
	const letters = ask?.options.map(o => o.key).join(" ");
	const answer: [string, string][] = letters && ask?.job.touchAt === undefined ? [[letters, "answer"]] : [];
	if (view.page === "station") {
		if (view.writing)
			return [
				["Enter", "start the job"],
				["Esc", "never mind", "back"],
			];
		return [
			...answer,
			[`1-${Math.min(9, station.jobs.length)}`, "or ↑↓ Enter open a job"],
			["/", "new job", "write"],
			["I", "Item 17", "item17"],
			["M", "memory", "memory"],
			["T", "light/dark", "theme"],
			...(station.calm ? ([["R", "play again", "again"]] as const) : []),
			["Q", "quit", "quit"],
		];
	}
	if (view.page === "camera") {
		if (view.tab === "chat" && view.writing)
			return [
				["Esc", view.job.ask ? "answer first" : "station", "back"],
				...(!empty ? ([["Enter", "send"]] as const) : ([["↑↓ Enter", "open a step"]] as const)),
				["Tab", "changes, helpers", "tab"],
				["←→", "other jobs"],
				["Ctrl+C", "quit", "quit"],
			];
		return [
			...answer,
			["Esc", "station", "back"],
			...(view.tab === "chat" ? ([["/", "write", "write"]] as const) : []),
			["↑↓", view.tab === "chat" ? "choose a step" : "choose"],
			["Tab", "chat, changes, helpers", "tab"],
			["←→", "other jobs"],
			["Q", "quit", "quit"],
		];
	}
	const own: (readonly [key: string, label: string, act?: string])[] =
		view.page === "item17"
			? [
					["W", "window", "window"],
					["S", "Sas Mode", "sas"],
				]
			: [["↑↓", "choose a page"]];
	return [["Esc", "station", "back"], ...own, ["T", "light/dark", "theme"], ["Q", "quit", "quit"]];
}

/** Every key that works here, on as many rows as they need. */
function footer(station: Station, view: View, empty: boolean, width: number, p: Pen): Row[] {
	const rows: Part[][] = [[" "]];
	let used = 1;
	for (const [key, label, act] of hints(station, view, empty)) {
		const size = key.length + label.length + 4;
		if (used + size - 3 > width) {
			rows.push([" "]);
			used = 1;
		}
		used += size;
		const text = `${p.key(key)} ${p.quiet(label)}`;
		rows.at(-1)!.push(act ? p.tap(text, act) : text, "   ");
	}
	return rows.map(parts => row(...(parts.length > 1 ? parts.slice(0, -1) : parts)));
}

/** The rows of `rows` a page `height` tall shows. Writes the clamped scroll back to the view. */
function fit(rows: Row[], height: number, view: View, end: boolean): { rows: Row[]; note: string } {
	const spare = Math.max(0, rows.length - height);
	view.scroll = Math.max(0, Math.min(spare, view.scroll));
	let top = end ? spare - view.scroll : view.scroll;
	const chosen = rows.findIndex(r => r.chosen);
	if (view.follow && chosen >= 0) {
		if (chosen < top) top = Math.max(0, chosen - 1);
		else if (chosen >= top + height) top = Math.min(spare, chosen - height + 2);
		view.scroll = end ? spare - top : top;
	}
	const shown = rows.slice(top, top + height);
	while (shown.length < height) shown.push(BLANK);
	const note =
		spare === 0
			? ""
			: top < spare
				? `PgDn: ${spare - top} more rows below `
				: end
					? ""
					: `PgUp: ${top} more rows above `;
	return { rows: shown, note };
}

/** The whole screen: rows, and where the composer's text goes. */
export function screen(
	station: Station,
	view: View,
	width: number,
	height: number,
	p: Pen,
	field: Field,
): { rows: Row[]; cursor?: { row: number; col: number } } {
	const { now } = station;
	const top = [header(station, view, width, p), BLANK];
	const bottom: Row[] = [];
	const chat = view.page === "camera" && view.tab === "chat";

	if ((view.page === "camera" && view.job.ask) || elsewhere(station, view).length > 0) bottom.push(BLANK);
	if (view.page === "camera" && view.job.ask)
		bottom.push(...lead(askBlock(view.job.ask, width - 2, now, p, !view.writing), " "), BLANK);
	const others = elsewhere(station, view);
	if (others.length > 0) {
		const ask = others[0]!;
		const more = others.length > 1 ? ` and ${others.length - 1} more` : "";
		const flag = p.flag(` ${ask.kind === "approval" ? "!" : "?"} ${ask.job.spec.short}${more} `);
		const go = row(`${p.key("Ctrl+G")} ${p.quiet("go there")} `);
		bottom.push(
			...lead(p.pick([ends(row(`${flag} ${ask.title}`), go, width - 2)], width - 2, "next", false), " "),
			BLANK,
		);
	}

	let cursor: { row: number; col: number } | undefined;
	let caretAt = 0;
	if (chat || view.page === "station") {
		const asking = chat && view.job.ask && !view.writing;
		const idle = chat ? (asking ? "Press / to write to this job instead" : "") : "Press / to start a new job";
		if (view.writing) {
			const typed = field.paint(width - 6);
			const hint = !field.empty
				? ""
				: p.quiet(chat ? `Write to ${view.job.spec.short}` : "What should the new job do?");
			const rows = typed.rows.map((text, i) =>
				row(` ${i === 0 ? p.lit("›") : " "} `, i === 0 && hint ? `${text} ${hint}` : text),
			);
			caretAt = bottom.length + 1;
			if (typed.cursor) cursor = { row: typed.cursor.row, col: typed.cursor.col + 4 };
			bottom.push(...lead(p.bed(rows, width - 2), " "));
		} else {
			const line = row(p.tap(padTo(` ${p.faint("›")} ${p.quiet(idle)}`, width - 2), "write"));
			bottom.push(...lead(p.bed([line], width - 2), " "));
		}
	}

	const keys = footer(station, view, field.empty, width, p);
	const room = Math.max(3, height - top.length - bottom.length - keys.length);
	let body: { rows: Row[]; note: string };
	if (chat) {
		const wide = width >= WIDE;
		const left = wide ? Math.floor(width * 0.54) : width - 1;
		body = fit(log(view, left, now, p, !wide), room, view, true);
		if (wide) {
			const index = shownStep(view);
			const step = view.job.spec.steps[index]!;
			const side = width - left - 3;
			const state = view.job.stepState(index, now);
			const head = ends(
				row(`${glyph(state, now, p)} ${p.strong(step.name)}`),
				row(p.quiet(view.at === undefined ? "newest step " : "chosen step ")),
				side - 3,
			);
			const rows = [head, BLANK, ...detail(view.job, index, side - 4, now, p)].slice(0, room - 2);
			while (rows.length < room - 2) rows.push(BLANK);
			body.rows = beside(body.rows, p.bed(lead(rows, "  "), side, "statusLineBg"), left + 1);
		}
	} else {
		const inner = width;
		const rows =
			view.page === "station"
				? stationPage(station, view, inner, room, p)
				: view.page === "item17"
					? item17Page(station, view, inner, p)
					: view.page === "memory"
						? memoryPage(station, view, inner, p)
						: view.tab === "changes"
							? changesPage(view, inner, now, p)
							: helpersPage(view, inner, now, p);
		body = fit(rows, room, view, false);
	}
	if (body.note) top[1] = ends(BLANK, row(p.quiet(body.note)), width);
	const rows = [...top, ...body.rows, ...bottom, ...keys];
	return {
		rows: rows.slice(0, height).map(r => ({ ...r, text: p.fill(truncate(r.text, width), width) })),
		...(cursor ? { cursor: { row: top.length + room + caretAt + cursor.row, col: cursor.col } } : {}),
	};
}
