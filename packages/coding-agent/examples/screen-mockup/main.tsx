/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * "The Station": a runnable mockup of a Trailcam screen for someone who watches several jobs
 * (issue #729, entry C). Made-up data only; see README.md. Start it with `./station`.
 */
import { batch, createSurface, type KeyEvent, signal, startHost, type UiNode } from "@oh-my-pi/pi-tui";
import { defineRolePainter } from "@oh-my-pi/pi-tui/term/paint";
import { depthOf } from "@oh-my-pi/pi-tui/theme/color";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { installProcessHandlers } from "@oh-my-pi/pi-utils/postmortem";
import { hits, Pen } from "./paper";
import { Station, TOUCH_MS } from "./sim";
import { MEMORY } from "./story";
import { activeAsk, elsewhere, type Page, screen, TABS, type View } from "./views";

const TICK_MS = 125;
/** A letter pressed this soon after an ask came up was meant for something else. */
const SETTLE_MS = 700;
/** The composer hands its keys to a new ask only when nobody has typed for this long. */
const IDLE_MS = 2000;
const HOUR = 3_600_000;

let station = new Station();
const opening = (): View => ({
	page: "station",
	job: station.jobs[0]!,
	moved: false,
	tab: "chat",
	at: undefined,
	open: new Set(),
	scroll: 0,
	follow: true,
	writing: false,
	touch: undefined,
});
let view = opening();
const draft = signal({ text: "", cursor: 0 });
/** Bumped whenever the station or the view changed: the painter reads it. */
const frame = signal(0);
let light = false;
const theme = signal(loadThemeSync("longstep-night"));
let typedAt = 0;

let root: UiNode | undefined;
let field: UiNode | undefined;

defineRolePainter("overlay", "station.screen", (node, cx) => {
	frame();
	const pen = new Pen(theme(), cx.hovered(node)?.act);
	const { rows, cursor } = screen(station, view, cx.width, cx.height ?? 24, pen, {
		empty: draft().text === "",
		paint: width => cx.paint(field!, width),
	});
	return { rows: rows.map(row => row.text), hits: hits(rows, node), ...(cursor ? { cursor } : {}) };
});

function show(page: Page, job = view.job): void {
	const chat = page === "camera";
	Object.assign(view, { page, job, tab: "chat", at: undefined, scroll: 0, follow: true, writing: chat && !job.ask });
	draft.set({ text: "", cursor: 0 });
}

function move(step: number): void {
	view.follow = true;
	if (view.page === "station") {
		const { order } = station;
		const from = order.indexOf(view.moved ? view.job : (activeAsk(station, view)?.job ?? order[0]!));
		view.job = order[Math.max(0, Math.min(order.length - 1, from + step))]!;
		view.moved = true;
		return;
	}
	const { job } = view;
	const size =
		view.page === "memory"
			? MEMORY.length
			: view.tab === "chat"
				? job.reached
				: view.tab === "changes"
					? job.changes(station.now).length
					: job.spec.helpers.length;
	if (view.page === "item17" || size === 0) {
		view.scroll += step;
		return;
	}
	const from = view.at ?? (view.tab === "chat" && view.page === "camera" ? size : 0);
	view.at = Math.max(0, Math.min(size - 1, from + step));
}

/** Everything a click or a key can do, by name. */
function act(name: string): void {
	const [verb, a, b] = name.split(":");
	const numbered = station.jobs[Number(a) - 1];
	switch (verb) {
		case "quit":
			void quit();
			break;
		case "theme":
			light = !light;
			applyTheme();
			break;
		case "again":
			station = new Station();
			view = opening();
			break;
		case "station":
			show("station");
			view.moved = false;
			break;
		case "item17":
		case "memory":
			show(verb);
			if (a) view.at = MEMORY.findIndex(page => page.id === `${a}:${b}`);
			break;
		case "back":
			if (view.page === "camera" && view.writing && view.job.ask) view.writing = false;
			else if (view.page === "station") view.writing = false;
			else act("station");
			break;
		case "camera":
			if (numbered) show("camera", numbered);
			break;
		case "choose":
			if (numbered) Object.assign(view, { job: numbered, moved: true, follow: true });
			break;
		case "next": {
			const ask = elsewhere(station, view)[0];
			if (ask) show("camera", ask.job);
			break;
		}
		case "answer":
			if (numbered && b) station.answer(numbered, b);
			view.moved = false;
			if (view.page === "camera" && !view.job.ask) view.writing = view.tab === "chat";
			break;
		case "write":
			view.writing = true;
			break;
		case "tab":
			view.tab = TABS.find(tab => tab === a) ?? TABS[(TABS.indexOf(view.tab) + 1) % TABS.length]!;
			Object.assign(view, { at: undefined, scroll: 0, follow: true, writing: view.tab === "chat" && !view.job.ask });
			break;
		case "step": {
			const id = `${view.job.number}:${a}`;
			view.at = Number(a);
			view.follow = true;
			if (!view.open.delete(id)) view.open.add(id);
			break;
		}
		case "at":
			view.at = Number(a);
			break;
		case "window":
			if (station.windowUntil > station.now) station.windowUntil = 0;
			else view.touch = { what: "window", at: station.now + TOUCH_MS };
			break;
		case "sas":
			if (station.sasUntil > station.now) station.sasUntil = 0;
			else view.touch = { what: "sas", at: station.now + TOUCH_MS };
			break;
	}
	surface.focus((view.writing ? field : root) ?? null);
}

function send(): void {
	const text = draft.peek().text.trim();
	if (!text) return;
	draft.set({ text: "", cursor: 0 });
	if (view.page === "station") {
		view.job = station.start(text);
		view.moved = false;
		view.writing = false;
	} else view.job.say(text, station.now);
	view.scroll = 0;
	surface.focus((view.writing ? field : root) ?? null);
}

function onKey(key: KeyEvent): boolean {
	if (key.kind === "release") return true;
	const { id } = key;
	const empty = draft.peek().text === "";
	const writing = view.writing;
	typedAt = station.now;
	const done = (name?: string): boolean => {
		if (name) act(name);
		frame.update(n => n + 1);
		return true;
	};
	if (id === "ctrl+c") return done("quit");
	if (id === "escape") return done("back");
	if (id === "ctrl+g") return done("next");
	if (id === "pageUp" || id === "pageDown") {
		scroll(id === "pageUp" ? -8 : 8);
		return done();
	}
	if (view.page === "camera" && id === "tab") return done("tab");
	if (writing && !empty) {
		if (id !== "enter") return false;
		send();
		return done();
	}
	if (id === "up" || id === "down") {
		if (writing && view.page === "station") return true;
		move(id === "up" ? -1 : 1);
		return done();
	}
	if (view.page === "camera" && (id === "left" || id === "right")) {
		const at = view.job.number - 1 + (id === "left" ? -1 : 1);
		return done(`camera:${((at + station.jobs.length) % station.jobs.length) + 1}`);
	}
	if (id === "enter") {
		if (view.page === "station" && !writing)
			return done(`camera:${(view.moved ? view.job : (activeAsk(station, view)?.job ?? view.job)).number}`);
		if (view.page === "camera" && view.tab === "chat" && view.at !== undefined) return done(`step:${view.at}`);
		return true;
	}
	if (writing) return false;

	const ask = activeAsk(station, view);
	const letter = id.replace("shift+", "").toUpperCase();
	if (ask?.options.some(option => option.key === letter)) {
		if (station.now - ask.since < SETTLE_MS) return true;
		return done(`answer:${ask.job.number}:${letter}`);
	}
	if (id === "/" && (view.page === "station" || (view.page === "camera" && view.tab === "chat"))) return done("write");
	if (view.page === "station" && /^[1-9]$/.test(id)) return done(`camera:${id}`);
	if (view.page === "item17" && letter === "W") return done("window");
	if (view.page === "item17" && letter === "S") return done("sas");
	if (letter === "T") return done("theme");
	if (letter === "Q") return done("quit");
	if (view.page === "station" && letter === "I") return done("item17");
	if (view.page === "station" && letter === "M") return done("memory");
	if (view.page === "station" && letter === "R" && station.calm) return done("again");
	return true;
}

/** Scroll by rows; the chat rests at its end, so it counts the other way. */
function scroll(rows: number): void {
	const chat = view.page === "camera" && view.tab === "chat";
	view.scroll += chat ? -rows : rows;
	view.follow = false;
}

const surface = createSurface(() => ({
	layer: (
		<overlay
			key="screen"
			role="station.screen"
			size="full"
			ref={node => (root = node)}
			onKey={onKey}
			onAction={name => {
				act(name);
				frame.update(n => n + 1);
			}}
		>
			<editor
				key="field"
				ref={node => (field = node)}
				maxLines={4}
				text={() => draft().text}
				cursor={() => draft().cursor}
				onEdit={edit => {
					const { text } = draft.peek();
					if (edit.len !== text.length) return;
					draft.set({ text: text.slice(0, edit.from) + edit.text + text.slice(edit.to), cursor: edit.cursor });
				}}
			/>
		</overlay>
	),
}));
surface.focus(root ?? null);

// A kill or a closed window hands the terminal back too.
installProcessHandlers();
const host = await startHost({
	surface,
	theme,
	title: "Trailcam",
	native: false,
	screen: () => "fullscreen",
	exitTranscript: () => false,
	intercept: event => {
		if (event.type !== "mouse" || !event.mouse.button.startsWith("wheel")) return false;
		scroll(event.mouse.button === "wheel-up" ? -3 : 3);
		frame.update(n => n + 1);
		return true;
	},
});

function applyTheme(): void {
	theme.set(
		loadThemeSync(light ? "longstep-day" : "longstep-night", {
			depth: depthOf(host.driver.capabilities),
			symbolPreset: "unicode",
		}),
	);
}

light = !host.driver.capabilities.dark;
applyTheme();
host.setMouse("any");

let title = "";
const timer = setInterval(() => {
	batch(() => {
		const before = new Set(station.asks.map(ask => ask.job));
		station.advance(TICK_MS);
		if (view.touch && station.now >= view.touch.at) {
			if (view.touch.what === "window") station.windowUntil = station.now + 8 * HOUR;
			else station.sasUntil = station.now + HOUR;
			view.touch = undefined;
		}
		// A new ask in the open chat takes the keys, unless something is being written.
		if (view.page === "camera" && view.job.ask && !before.has(view.job) && view.writing) {
			if (draft.peek().text === "" && station.now - typedAt > IDLE_MS) act("back");
		}
		if (view.page === "camera" && view.tab === "chat" && !view.job.ask && !view.writing) act("write");
		const asks = station.asks.length;
		const next = asks > 0 ? `${asks === 1 ? "1 job needs" : `${asks} jobs need`} you - Trailcam` : "Trailcam";
		if (next !== title) host.driver.setTitle((title = next));
		frame.update(n => n + 1);
	});
}, TICK_MS);

async function quit(): Promise<void> {
	clearInterval(timer);
	await host.stop();
	surface.dispose();
	process.exit(0);
}
