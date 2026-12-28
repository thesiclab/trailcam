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
import { type Job, World } from "./job";
import { labOf, labTheme } from "./lab";
import { DECIDED, HOME_PLACES, JOB_PLACES, type Place, thingsOf } from "./pages";
import { canSplit, chosenJob, isSplit, type Model, paintScreen, waitsElsewhere } from "./screen";
import { newJob, ONE, SEVERAL } from "./story";

const ROLE = "treeline.screen";
const FRAME_MS = 50;

const draft = signal({ text: "", cursor: 0 });
const frame = signal(0);
const redraw = (): void => frame.set(frame.peek() + 1);

/** Everything from the start; one job alone skips home. */
function opening(single: boolean, { folded, details } = { folded: false, details: true }): Model {
	const world = new World(single ? ONE : SEVERAL, newJob, DECIDED);
	return {
		world,
		job: single ? world.jobs[0] : undefined,
		place: single ? "chat" : "home",
		picked: {},
		chosen: undefined,
		scroll: 0,
		scrollMax: 0,
		details,
		wide: false,
		divider: 0,
		calls: 0,
		callsMax: 0,
		callRows: 0,
		follow: true,
		folded,
		single,
		camera: 0,
		cameraTo: 0,
		walker: -14,
		walkerTo: 0,
		draft: "",
	};
}
let model = opening(process.argv.includes("--one"));

function setDraft(text: string, cursor = text.length): void {
	draft.set({ text, cursor });
	model.draft = text;
}

const places = (): readonly Place[] => (model.job ? JOB_PLACES : HOME_PLACES);

function go(place: Place): void {
	const order = places();
	// The camera swings in from the side the place lies on.
	if (place !== model.place)
		model.camera = model.cameraTo + (order.indexOf(place) > order.indexOf(model.place) ? -40 : 40);
	else model.picked.chat = undefined;
	model.calls = 0;
	model.place = place;
	if (place !== "home" && place !== "chat") model.picked[place] ??= 0;
	model.scroll = 0;
	model.follow = true;
}

/** Walk into the trail of `job`: the camera follows her in from the left. */
function open(job: Job, place: Place = "chat"): void {
	Object.assign(model, { job, place: "chat", picked: {}, camera: model.cameraTo + 40, walker: -30 });
	Object.assign(model, { scroll: 0, calls: 0 });
	setDraft("");
	if (place !== "chat") go(place);
}

function home(): void {
	Object.assign(model, { chosen: undefined, job: undefined, place: "home", picked: {}, scroll: 0, follow: true });
	model.camera = model.cameraTo - 40;
	setDraft("");
}

/** Close the open step, else go home from wherever this is. */
function back(): void {
	if (!model.job) {
		if (model.place !== "home") go("home");
	} else if (model.place === "chat" && model.picked.chat !== undefined) pick(undefined);
	else home();
}

function pick(index: number | undefined): void {
	model.picked[model.place] = index;
	model.calls = 0;
	// Beside the calls the chat stays where it is.
	if (!isSplit(model)) model.scroll = 0;
}

/** Pick another job at home: along the list, or along the photo. */
function choose(jobs: readonly Job[], by: -1 | 1): void {
	const from = jobs.indexOf(chosenJob(model)!);
	model.chosen = jobs[Math.max(0, Math.min(jobs.length - 1, from + by))];
	model.follow = true;
}

/** One thing left or right; past the newest step is the conversation again. */
function walk(by: -1 | 1): void {
	const { place, world, job } = model;
	if (place === "home") {
		choose(world.live, by);
		return;
	}
	if (place !== "chat") {
		const count = thingsOf(place, world, job).length;
		if (count > 0) pick(Math.max(0, Math.min(count - 1, (model.picked[place] ?? 0) + by)));
		return;
	}
	const last = job!.newest;
	const next = (model.picked.chat ?? last + 1) + by;
	if (last >= 0) pick(next > last ? undefined : Math.max(0, next));
}

function scroll(up: number): void {
	const conversation = model.place === "chat" && (isSplit(model) || model.picked.chat === undefined);
	model.follow = false;
	model.scroll = Math.max(0, Math.min(model.scrollMax, model.scroll + (conversation ? up : -up)));
}

function scrollCalls(up: number): void {
	const live = model.picked.chat === undefined;
	model.calls = Math.max(0, Math.min(model.callsMax, model.calls + (live ? up : -up)));
}

/** Enter: send what is typed, or open the picked job. */
function send(): void {
	const text = draft.peek().text.trim();
	const { world, job } = model;
	if (text === "") {
		const chosen = chosenJob(model);
		if (model.place === "home" && chosen) open(chosen);
		return;
	}
	if (!job) {
		open(world.start(text));
		return;
	}
	if (job.ask?.kind === "question") world.settle(job, text);
	else job.send(text);
	setDraft("");
	model.picked.chat = undefined;
	go("chat");
}

/** Answer `job`, if the answer counts; home then points at what needs the user next. */
function answer(job: Job | undefined, choice: number | boolean): void {
	if (job && model.world.answer(job, choice)) model.chosen = undefined;
}

/** The job the answer keys are for: the open one, or the one home points at. */
const asking = (): Job | undefined => (model.job ? model.job : model.place === "home" ? chosenJob(model) : undefined);

function act(name: string, value = ""): void {
	const [id, choice] = value.split(":");
	const job = model.world.jobs[Number(id)];
	if (name === "place") go(value as Place);
	else if (name === "thing") {
		if (model.place === "home") model.chosen = model.world.live[Number(value)];
		else pick(Number(value));
	} else if (name === "open") open(job!);
	else if (name === "look") {
		if (model.job === job) go("changes");
		else open(job!, "changes");
	} else if (name === "answer") answer(job, Number(choice));
	else if (name === "approve") answer(job, true);
	else if (name === "deny") answer(job, false);
	else if (name === "send") send();
	else if (name === "back") back();
	else if (name === "live") pick(undefined);
	else if (name === "next") {
		const other = waitsElsewhere(model);
		if (other) open(other);
	} else if (name === "tab") {
		const order = places();
		go(order[(order.indexOf(model.place) + 1) % order.length]!);
	} else if (name === "theme")
		void themes.setTheme(currentTheme().dark ? "longstep-day" : "longstep-night").then(colorCursor);
	else if (name === "fold") model.folded = !model.folded;
	else if (name === "details") {
		if (canSplit(model)) {
			model.details = !model.details;
			// A picked step moves between the right side and the place of the chat: it starts at its top.
			if (model.picked.chat !== undefined) Object.assign(model, { scroll: 0, calls: 0 });
		}
	} else if (name === "single" || name === "replay") {
		model = opening(name === "single" ? !model.single : model.single, model);
		setDraft("");
	} else if (name === "quit") {
		if (draft.peek().text !== "") setDraft("");
		else void quit();
	}
	redraw();
}

const KEYS: Readonly<Record<string, string>> = {
	"ctrl+c": "quit",
	"ctrl+n": "next",
	escape: "back",
	tab: "tab",
	f2: "theme",
	f3: "fold",
	f4: "single",
	f5: "replay",
	f6: "details",
};

function onKey(key: KeyEvent): boolean {
	if (key.kind === "release") return false;
	const { id } = key;
	const named = KEYS[id];
	if (named) {
		act(named);
		return true;
	}
	const done = (): boolean => {
		redraw();
		return true;
	};
	if (id === "ctrl+q" || id === "ctrl+enter" || id === "ctrl+x") {
		const job = asking();
		if (job?.ask?.kind === "approval") answer(job, id !== "ctrl+x");
		return done();
	}
	if (id === "enter") {
		// A bare LF is Ctrl+J: a new line, which the field adds itself.
		if (key.raw === "\n") return false;
		send();
		return done();
	}
	if (id === "shift+tab") {
		const order = places();
		go(order[(order.indexOf(model.place) + order.length - 1) % order.length]!);
		return done();
	}
	if (id === "pageUp" || id === "pageDown") {
		(isSplit(model) ? scrollCalls : scroll)(id === "pageUp" ? 10 : -10);
		return done();
	}
	if (draft.peek().text !== "") return false;
	if (id === "1" || id === "2") {
		const job = asking();
		// Right after an answer the same key must not start a message either.
		if (job?.ask?.kind !== "question" && !model.world.resting) return false;
		answer(job, Number(id) - 1);
		return done();
	}
	if (id === "left" || id === "right") {
		walk(id === "left" ? -1 : 1);
		return done();
	}
	if (id === "up" || id === "down") {
		if (model.place === "home") choose(model.world.order, id === "up" ? -1 : 1);
		else scroll(id === "up" ? 1 : -1);
		return done();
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
		// The wheel moves the side the pointer is on.
		const right = isSplit(model) && mouse.col > model.divider;
		(right ? scrollCalls : scroll)(mouse.button === "wheel-up" ? 3 : -3);
		redraw();
		return true;
	},
});

/** What the empty input says. */
const ghost = (): string => {
	const { job } = model;
	if (!job) return "Start a new job";
	return job.ask?.kind === "question" ? "Or type your own answer" : `Write to ${job.spec.name}`;
};

let editor: UiNode | undefined;
const surface = createSurface(() => ({
	layer: (
		<overlay
			key="screen"
			size="full"
			role={ROLE}
			onKey={onKey}
			onAction={(name, event) => {
				const [act_, value] = event.value === undefined ? name.split("=") : [name, event.value];
				// The second click of a double click on an answer must not land on what moved under it.
				if (model.world.resting && !["answer", "approve", "deny"].includes(act_!)) return;
				act(act_!, value);
			}}
		>
			<editor
				key="composer"
				ref={(node: UiNode) => (editor = node)}
				text={() => draft().text}
				cursor={() => draft().cursor}
				ghost={() => {
					frame();
					return draft().text === "" ? ghost() : undefined;
				}}
				term={{ caret: "none", caretEnd: "none" }}
				maxLines={6}
				onEdit={edit => {
					const { text } = draft.peek();
					if (edit.len === text.length)
						setDraft(text.slice(0, edit.from) + edit.text + text.slice(edit.to), edit.cursor);
					redraw();
				}}
			/>
		</overlay>
	),
}));
surface.focus(editor ?? null);

const themes = new ThemeController({ dark: "longstep-night", light: "longstep-day" });
themes.initSync();
const host = await startHost({ surface, theme: () => labTheme(currentTheme()), title: "Trailcam", native: false });
themes.initSync(host.driver.capabilities);
host.driver.onCapabilities(capabilities => void themes.applyCapabilities(capabilities).then(colorCursor));
host.setMouse("click");

/** The cursor takes the accent; quitting gives the terminal its own color back. */
function colorCursor(): void {
	host.driver.writeRaw(`\x1b]12;${labOf(currentTheme()).accent}\x07`);
	redraw();
}
colorCursor();

/** Move `from` toward `to`, at least one column: after `ms` of `half` milliseconds, half the way. */
function ease(from: number, to: number, ms: number, half: number): number {
	const step = (to - from) * (1 - 0.5 ** (ms / half));
	return Math.abs(to - from) <= 1
		? to
		: from + (step < 0 ? Math.min(-1, Math.floor(step)) : Math.max(1, Math.ceil(step)));
}

let last = Date.now();
let title = "";
let shown = "";
const timer = setInterval(() => {
	const now = Date.now();
	const passed = Math.min(now - last, 250);
	last = now;
	const { world } = model;
	const moving =
		world.live.some(job => job.moving) || model.camera !== model.cameraTo || model.walker !== model.walkerTo;
	world.tick(passed);
	model.camera = ease(model.camera, model.cameraTo, passed, 70);
	model.walker = ease(model.walker, model.walkerTo, passed, 200);
	const count = world.waiting.length;
	const next = count > 0 ? `! ${count} waiting - Trailcam` : moving ? "Trailcam: working" : "Trailcam";
	if (next !== title) host.driver.setTitle((title = next));
	// A still screen is repainted only when an answer starts to count or a shown wait grows.
	const waits = world.waiting.map(
		job => `${world.ready(job)}${model.place === "home" ? Math.floor((job.now - job.askedAt) / 1000) : ""}`,
	);
	const state = waits.join();
	if (moving || state !== shown) redraw();
	shown = state;
}, FRAME_MS);

async function quit(code = 0): Promise<void> {
	clearInterval(timer);
	host.driver.writeRaw("\x1b]112\x07");
	await host.stop();
	process.exit(code);
}
// A kill or a closed window hands the terminal back and removes the temporary folder too.
process.once("SIGTERM", () => void quit(143));
process.once("SIGHUP", () => void quit(129));
