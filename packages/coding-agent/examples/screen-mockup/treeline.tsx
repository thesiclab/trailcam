/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Treeline: a runnable mockup of a Trailcam screen (issue #729). Made-up data only.
 * Run it with `bun treeline.tsx`; every key is shown on screen.
 */
import "./temp-home";
import { createSurface, type KeyEvent, signal, startHost, type UiNode } from "@oh-my-pi/pi-tui";
import { defineRolePainter } from "@oh-my-pi/pi-tui/term/paint";
import { defineRoleWidget } from "@oh-my-pi/pi-tui/term/widgets";
import { currentTheme, ThemeController } from "@oh-my-pi/pi-tui/theme/runtime";
import { PLACES, type Place, thingsOf } from "./pages";
import { type Model, paintScreen } from "./screen";
import { FIRST_MESSAGE, Story } from "./story";

const ROLE = "treeline.screen";
const FRAME_MS = 50;
/** A key already on its way when a prompt appears must not answer it (the shipped approval waits as long). */
const ARM_MS = 500;

const draft = signal({ text: FIRST_MESSAGE, cursor: FIRST_MESSAGE.length });
const frame = signal(0);
const redraw = (): void => frame.set(frame.peek() + 1);

const model: Model = {
	story: new Story(),
	place: "chat",
	picked: { chat: undefined, changes: 0, item17: 0, memory: 0, helpers: 0 },
	scroll: 0,
	scrollMax: 0,
	folded: false,
	camera: 0,
	cameraTo: 0,
	walker: -12,
	walkerTo: 0,
	draft: FIRST_MESSAGE,
	armed: false,
};

function setDraft(text: string, cursor = text.length): void {
	draft.set({ text, cursor });
	model.draft = text;
	redraw();
}

function go(place: Place): void {
	if (place === model.place) {
		model.picked.chat = undefined;
	} else {
		// The camera swings in from the side the place lies on.
		model.camera = model.cameraTo + (PLACES.indexOf(place) > PLACES.indexOf(model.place) ? -40 : 40);
		model.place = place;
	}
	model.scroll = 0;
	redraw();
}

function pick(index: number | undefined): void {
	model.picked[model.place] = index;
	model.scroll = 0;
	redraw();
}

/** One thing left or right; past the newest step is the conversation again. */
function walk(by: -1 | 1): void {
	const { place, story } = model;
	const count = thingsOf(place, story).length;
	if (!story.started && place === "chat") return;
	if (place !== "chat") {
		if (count > 0) pick(Math.max(0, Math.min(count - 1, (model.picked[place] ?? 0) + by)));
		return;
	}
	const last = story.status.findLastIndex(status => status !== "next");
	const next = (model.picked.chat ?? last + 1) + by;
	if (last >= 0) pick(next > last ? undefined : Math.max(0, next));
}

function scroll(up: number): void {
	const conversation = model.place === "chat" && model.picked.chat === undefined && model.story.started;
	model.scroll = Math.max(0, Math.min(model.scrollMax, model.scroll + (conversation ? up : -up)));
	redraw();
}

function home(): void {
	model.picked.chat = undefined;
	go("chat");
}

function send(): void {
	const text = draft.peek().text.trim();
	if (text === "") return;
	const { story } = model;
	if (!story.started) story.start(text);
	else if (story.waiting === "question") story.answerWith(text);
	else story.send(text);
	setDraft("");
	home();
}

function replay(): void {
	model.story = new Story();
	model.picked.chat = undefined;
	model.walker = -12;
	setDraft(FIRST_MESSAGE);
	go("chat");
}

function act(name: string, value: string | undefined): void {
	const { story } = model;
	if (name === "place") go(value as Place);
	else if (name === "thing") pick(Number(value));
	else if (name === "answer" && model.armed) story.answerWith(Number(value));
	else if (name === "approve" && model.armed) story.approve();
	else if (name === "deny" && model.armed) story.deny();
	else if (name === "send") send();
	else if (name === "back") home();
	else if (name === "tab") go(PLACES[(PLACES.indexOf(model.place) + 1) % PLACES.length]!);
	else if (name === "theme")
		void themes.setTheme(currentTheme().dark ? "longstep-day" : "longstep-night").then(redraw);
	else if (name === "fold") model.folded = !model.folded;
	else if (name === "replay") replay();
	else if (name === "quit") {
		if (draft.peek().text !== "" && story.started) setDraft("");
		else void quit();
	}
	redraw();
}

function onKey(key: KeyEvent): boolean {
	if (key.kind === "release") return false;
	const { story } = model;
	const empty = draft.peek().text === "";
	switch (key.id) {
		case "ctrl+c":
			act("quit", undefined);
			return true;
		case "ctrl+q":
		case "ctrl+enter":
			if (story.waiting !== "approval") return false;
			act("approve", undefined);
			return true;
		case "escape":
			if (model.place !== "chat" || model.picked.chat !== undefined) home();
			else if (story.waiting === "approval") act("deny", undefined);
			return true;
		case "enter":
			// A bare LF is Ctrl+J: a new line, which the field adds itself.
			if (key.raw === "\n") return false;
			send();
			return true;
		case "tab":
			act("tab", undefined);
			return true;
		case "shift+tab":
			go(PLACES[(PLACES.indexOf(model.place) + PLACES.length - 1) % PLACES.length]!);
			return true;
		case "f2":
			act("theme", undefined);
			return true;
		case "f3":
			act("fold", undefined);
			return true;
		case "f5":
			replay();
			return true;
		case "pageUp":
			scroll(10);
			return true;
		case "pageDown":
			scroll(-10);
			return true;
	}
	if (!empty) return false;
	if (story.waiting === "question" && (key.id === "1" || key.id === "2")) {
		act("answer", String(Number(key.id) - 1));
		return true;
	}
	if (key.id === "left" || key.id === "right") {
		walk(key.id === "left" ? -1 : 1);
		return true;
	}
	if (key.id === "up" || key.id === "down") {
		scroll(key.id === "up" ? 1 : -1);
		return true;
	}
	return false;
}

defineRolePainter("overlay", ROLE, (node, cx) => {
	frame();
	return paintScreen(node, cx, model, currentTheme());
});
defineRoleWidget("overlay", ROLE, {
	mouse(_node, mouse) {
		if (mouse.button !== "wheel-up" && mouse.button !== "wheel-down") return false;
		scroll(mouse.button === "wheel-up" ? 3 : -3);
		return true;
	},
});

let editor: UiNode | undefined;
const surface = createSurface(() => ({
	layer: (
		<overlay key="screen" size="full" role={ROLE} onKey={onKey} onAction={(name, event) => act(name, event.value)}>
			<editor
				key="composer"
				ref={(node: UiNode) => (editor = node)}
				text={() => draft().text}
				cursor={() => draft().cursor}
				ghost={() => (draft().text === "" ? "Write to Trailcam" : undefined)}
				term={{ caret: "none", caretEnd: "none" }}
				maxLines={6}
				onEdit={edit => {
					const { text } = draft.peek();
					if (edit.len === text.length)
						setDraft(text.slice(0, edit.from) + edit.text + text.slice(edit.to), edit.cursor);
				}}
			/>
		</overlay>
	),
}));
surface.focus(editor ?? null);

const themes = new ThemeController({ dark: "longstep-night", light: "longstep-day" });
themes.initSync();
const host = await startHost({ surface, theme: currentTheme, title: "Trailcam", native: false });
themes.initSync(host.driver.capabilities);
host.driver.onCapabilities(capabilities => void themes.applyCapabilities(capabilities).then(redraw));
host.setMouse("click");

/** Move `from` toward `to`, at least one column: after `ms` of `half` milliseconds, half the way. */
function ease(from: number, to: number, ms: number, half: number): number {
	const step = (to - from) * (1 - 0.5 ** (ms / half));
	return Math.abs(to - from) <= 1
		? to
		: from + (step < 0 ? Math.min(-1, Math.floor(step)) : Math.max(1, Math.ceil(step)));
}

let last = Date.now();
let title = "";
const timer = setInterval(() => {
	const now = Date.now();
	const { story } = model;
	const moving = story.moving || model.camera !== model.cameraTo || model.walker !== model.walkerTo;
	const wasWaiting = story.waiting;
	const passed = Math.min(now - last, 250);
	last = now;
	story.tick(passed);
	model.camera = ease(model.camera, model.cameraTo, passed, 70);
	model.walker = ease(model.walker, model.walkerTo, passed, 270);
	model.armed = story.waiting !== null && story.now - story.waitingFrom >= ARM_MS;
	const next = story.waiting ? "! Trailcam needs you" : story.moving ? "Trailcam: working" : "Trailcam";
	if (next !== title) host.driver.setTitle((title = next));
	// A still screen is never repainted.
	if (moving || story.moving || story.waiting !== wasWaiting) redraw();
}, FRAME_MS);

async function quit(): Promise<void> {
	clearInterval(timer);
	await host.stop();
	process.exit(0);
}
