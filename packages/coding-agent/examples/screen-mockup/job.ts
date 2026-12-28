/**
 * The engine of the made-up jobs: each plays its beats as time passes, stops when it asks something
 * and goes on once it is answered. Nothing here runs a command, a model or a request.
 */
import type { TspDiffHunk } from "@oh-my-pi/pi-wire";

export type Status = "next" | "running" | "waiting" | "done" | "failed" | "denied" | "asleep";

/** What stands on the horizon for a thing: the silhouette says its kind. */
export type Shape =
	| "pine"
	| "pines"
	| "birch"
	| "cabin"
	| "tent"
	| "sign"
	| "gate"
	| "flag"
	| "lantern"
	| "tower"
	| "hill"
	| "stump"
	/** A whole job seen from home: one tree for every step. */
	| "grove";

export interface FileChange {
	readonly path: string;
	readonly hunks: readonly TspDiffHunk[];
}

/** One tool call of a step. */
export interface Call {
	/** What it does in one word: Run, Read, Edit. */
	readonly tool: string;
	/** The command, the file or the words it searched for. */
	readonly what: string;
	readonly output?: readonly string[];
	/** What an edit changed. */
	readonly file?: FileChange;
	readonly fails?: true;
	/** Its part of the step's time, next to the 1 of an ordinary call. */
	readonly weight?: number;
}

/** A call that has begun, or that waits for the user. */
export interface PlayedCall {
	readonly call: Call;
	readonly status: Status;
	/** How long it has run. */
	readonly ms: number;
	/** How much of it is over, 0 to 1. */
	readonly part: number;
}

/** One block of a page. */
export type Section =
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "call"; readonly played: PlayedCall }
	| { readonly kind: "output"; readonly text: string }
	| { readonly kind: "facts"; readonly rows: readonly (readonly [string, string])[] }
	| { readonly kind: "diff"; readonly file: FileChange };

export interface Step {
	/** The label under its tree: one short word or two. */
	readonly name: string;
	readonly title: string;
	/** What it does, shown while it runs. */
	readonly doing: string;
	readonly shape: Shape;
	readonly ms: number;
	/** How tall it grows, 0 to 1: more work, taller tree. */
	readonly size: number;
	/** The step ends as a failure; the text is what its label says. */
	readonly fails?: string;
	/** The helpers of the job start when this step is done. */
	readonly sendsHelpers?: true;
	/** Every file as the step leaves it, against the start of the job. */
	readonly files?: (job: Job) => readonly FileChange[];
	readonly calls: (job: Job) => readonly Call[];
	/** What its page says before the calls. */
	readonly note?: (job: Job) => readonly Section[];
}

export interface Option {
	readonly label: string;
	readonly why: string;
	/** What the choice puts into the change. */
	readonly value: string;
}

export type Ask =
	| { readonly kind: "question"; readonly title: string; readonly options: readonly Option[] }
	| {
			readonly kind: "approval";
			readonly title: string;
			readonly command: string;
			readonly detail: string;
			/** The Item 17 door it goes through. */
			readonly door: string;
			/** What the decision list calls it. */
			readonly record: string;
			readonly denied: string;
	  };

type Text = string | ((job: Job) => string);

export type Beat =
	| { readonly kind: "step"; readonly index: number }
	| { readonly kind: "say"; readonly text: Text }
	/** Hold before step `index` until the user answers. */
	| { readonly kind: "ask"; readonly index: number; readonly ask: Ask };

export interface Helper {
	readonly name: string;
	readonly task: string;
	readonly ms: number;
	readonly log: readonly string[];
	readonly result: string;
}

export interface JobSpec {
	readonly name: string;
	readonly project: string;
	readonly branch: (job: Job) => string;
	/** Where the changed files are now. */
	readonly where: (job: Job) => string;
	readonly steps: readonly Step[];
	readonly beats: readonly Beat[];
	readonly helpers: readonly Helper[];
	/** The one line a finished job leaves at home. */
	readonly outcome: (job: Job) => string;
	/** Memory pages the job reads. */
	readonly memory: readonly string[];
	/** Sleeps until this time once it is done. */
	readonly wakes?: string;
	/** The job was under way before the mockup opened. */
	readonly already?: { readonly said: string; readonly beats: number; readonly endedMinutesAgo?: number };
}

export interface Message {
	readonly who: "you" | "trailcam";
	readonly text: string;
	/** Job time it appeared: its text types itself out from there. */
	readonly born: number;
	/** The steps walked since the last words, as first and last index. */
	readonly walked?: readonly [number, number];
}

/** Characters a reply types per millisecond. */
const TYPING = 0.3;

export class Job {
	readonly spec: JobSpec;
	/** Milliseconds this job has been running, waits included. */
	now = 0;
	started = false;
	ended = false;
	ask: Ask | undefined;
	/** When the current ask came up, in job time. */
	askedAt = 0;
	/** The user's answer to the question, and the option it was, if it was one. */
	answer: string | undefined;
	option: Option | undefined;
	/** Job time of the last thing that happened. */
	stamp = 0;
	helpersFrom: number | undefined;
	readonly messages: Message[] = [];
	readonly status: Status[];
	readonly startedAt: number[];
	/** Wall time of job time 0. */
	#epoch = Date.now();
	#beat = 0;
	#entered = false;
	#walkedTo = 0;

	constructor(spec: JobSpec) {
		this.spec = spec;
		this.status = spec.steps.map(() => "next");
		this.startedAt = spec.steps.map(() => 0);
		const { already } = spec;
		if (!already) return;
		this.start(already.said);
		while (!this.ended && this.#beat < already.beats) this.tick(100);
		// Let the last words finish: they were said a while ago.
		this.now += 10_000;
		this.tick(0);
		this.#epoch = Date.now() - this.now - (already.endedMinutesAgo ?? 0) * 60_000;
	}

	/** Wall time of job time `at`. */
	wall(at: number): Date {
		return new Date(this.#epoch + at);
	}

	get state(): "waiting" | "running" | "asleep" | "done" {
		if (this.ask) return "waiting";
		if (!this.ended) return "running";
		return this.spec.wakes ? "asleep" : "done";
	}

	start(text: string): void {
		this.started = true;
		this.#say("you", text);
	}

	#say(who: Message["who"], text: string, walked?: Message["walked"]): void {
		this.stamp = this.now;
		this.messages.push({ who, text, born: this.now, ...(walked ? { walked } : {}) });
	}

	/** How much of `message` has been typed so far. */
	shown(message: Message): string {
		return message.who === "you"
			? message.text
			: message.text.slice(0, Math.floor((this.now - message.born) * TYPING));
	}

	get typing(): boolean {
		const last = this.messages.at(-1);
		return last !== undefined && last.who === "trailcam" && this.shown(last).length < last.text.length;
	}

	/** The step running or waiting now, else undefined. */
	get current(): number | undefined {
		const index = this.status.findIndex(status => status === "running" || status === "waiting");
		return index < 0 ? undefined : index;
	}

	/** The newest step that has begun, else -1. */
	get newest(): number {
		return this.status.findLastIndex(status => status !== "next");
	}

	/** Progress of step `index`, 0 to 1. */
	progress(index: number): number {
		const status = this.status[index]!;
		if (status === "next") return 0;
		if (status === "running") return Math.min(1, (this.now - this.startedAt[index]!) / this.spec.steps[index]!.ms);
		return 1;
	}

	helperProgress(index: number): number {
		if (this.helpersFrom === undefined) return 0;
		return Math.min(1, (this.now - this.helpersFrom) / this.spec.helpers[index]!.ms);
	}

	get helpersRunning(): number {
		if (this.helpersFrom === undefined) return 0;
		return this.spec.helpers.filter((_, index) => this.helperProgress(index) < 1).length;
	}

	/** Context left, 0 to 1: it falls as the job goes on. */
	get context(): number {
		return 0.96 - this.status.reduce((sum, _, index) => sum + this.progress(index), 0) * 0.047;
	}

	/** Whether time still changes anything on screen. */
	get moving(): boolean {
		return (this.started && !this.ended && !this.ask) || this.typing || this.helpersRunning > 0;
	}

	/** Files changed so far; a later step's version of a file replaces the earlier one. */
	files(): readonly FileChange[] {
		const files = new Map<string, FileChange>();
		this.spec.steps.forEach((step, index) => {
			if (!step.files || (this.status[index] !== "done" && this.status[index] !== "failed")) return;
			for (const file of step.files(this)) {
				files.delete(file.path);
				files.set(file.path, file);
			}
		});
		return [...files.values()];
	}

	/** The calls of step `index` that have begun. A held step has only the call the user decides on. */
	calls(index: number): readonly PlayedCall[] {
		const step = this.spec.steps[index]!;
		const status = this.status[index]!;
		if (status === "next") return [];
		const calls = step.calls(this);
		if (status === "waiting" || status === "denied") return [{ call: calls[0]!, status, ms: 0, part: 0 }];
		const total = calls.reduce((sum, call) => sum + (call.weight ?? 1), 0);
		const at = this.progress(index) * total;
		const played: PlayedCall[] = [];
		let from = 0;
		for (const call of calls) {
			if (at < from) break;
			const weight = call.weight ?? 1;
			const part = status === "running" ? Math.min(1, (at - from) / weight) : 1;
			played.push({
				call,
				status: part < 1 ? "running" : call.fails ? "failed" : "done",
				ms: (step.ms * weight * part) / total,
				part,
			});
			from += weight;
		}
		return played;
	}

	tick(ms: number): void {
		this.now += ms;
		if (!this.started || this.ended || this.ask) return;
		const beat = this.spec.beats[this.#beat];
		if (!beat) {
			this.ended = true;
			return;
		}
		if (beat.kind === "say") {
			if (!this.#entered) {
				const text = typeof beat.text === "string" ? beat.text : beat.text(this);
				const last = this.newest;
				this.#say("trailcam", text, last >= this.#walkedTo ? [this.#walkedTo, last] : undefined);
				this.#walkedTo = last + 1;
				this.#entered = true;
			} else if (!this.typing) this.#next();
			return;
		}
		if (beat.kind === "ask") {
			this.status[beat.index] = "waiting";
			this.ask = beat.ask;
			this.askedAt = this.stamp = this.now;
			return;
		}
		const { index } = beat;
		if (!this.#entered) {
			this.status[index] = "running";
			this.startedAt[index] = this.stamp = this.now;
			this.#entered = true;
		}
		if (this.progress(index) < 1) return;
		const step = this.spec.steps[index]!;
		this.status[index] = step.fails ? "failed" : "done";
		this.stamp = this.now;
		if (step.sendsHelpers) this.helpersFrom = this.now;
		this.#next();
	}

	#next(): void {
		this.#beat++;
		this.#entered = false;
	}

	/** Answer the open ask: an option by index, the user's own words, or yes and no to an approval. */
	settle(choice: number | string | boolean): void {
		const { ask } = this;
		if (!ask) return;
		if (ask.kind === "question") {
			this.option = typeof choice === "number" ? ask.options[choice] : undefined;
			this.answer = this.option?.label ?? String(choice);
			this.#say("you", this.answer);
		} else if (choice === false) {
			this.ask = undefined;
			this.status[this.current!] = "denied";
			this.ended = true;
			this.#say("trailcam", ask.denied);
			return;
		}
		this.ask = undefined;
		this.stamp = this.now;
		this.#next();
	}

	/** A message typed while no question is open. */
	send(text: string): void {
		this.#say("you", text);
		if (this.status.includes("denied") && /push|again|publish/i.test(text)) {
			// The denied ask is still the current beat: it comes up once more.
			this.ended = false;
			return;
		}
		this.#say(
			"trailcam",
			this.ask
				? "Noted. The approval still waits for your answer."
				: this.ended
					? "This is a mockup and this job is over, so I can't act on that. Press F5 to play it again."
					: "Noted. This is a mockup, so the job carries on as scripted.",
		);
	}
}

export interface Decision {
	readonly at: Date;
	readonly what: string;
	readonly yes: boolean;
}

/** How long an ask must have stood, and the answer keys must have rested, before one counts. */
export const READY_MS = 700;

export class World {
	readonly jobs: Job[];
	readonly decided: Decision[];
	readonly #newJob: (text: string) => JobSpec;
	#now = 0;
	/** When an answer was last given or tried. */
	#pressed = Number.NEGATIVE_INFINITY;

	constructor(specs: readonly JobSpec[], newJob: (text: string) => JobSpec, decided: readonly Decision[]) {
		this.jobs = specs.map(spec => new Job(spec));
		this.#newJob = newJob;
		this.decided = [...decided];
	}

	/** Jobs that have begun. */
	get live(): readonly Job[] {
		return this.jobs.filter(job => job.started);
	}

	/** Jobs waiting on the user, longest wait first. */
	get waiting(): readonly Job[] {
		return this.jobs.filter(job => job.ask).sort((a, b) => a.wall(a.askedAt).getTime() - b.wall(b.askedAt).getTime());
	}

	/** What needs the user, then what runs, then what rests: the order of the home list. */
	get order(): readonly Job[] {
		const { live } = this;
		return [
			...this.waiting,
			...live.filter(job => job.state === "running"),
			...live.filter(job => job.state === "done" || job.state === "asleep"),
		];
	}

	tick(ms: number): void {
		this.#now += ms;
		for (const job of this.jobs) job.tick(ms);
	}

	/** Start a job from the user's words. */
	start(text: string): Job {
		const job = new Job(this.#newJob(text));
		this.jobs.push(job);
		job.start(text);
		return job;
	}

	/**
	 * Whether an answer to `job` counts now. Each answer key pressed starts the rest again, so a double
	 * press or a held key answers one job and never the next.
	 */
	ready(job: Job): boolean {
		return job.ask !== undefined && job.now - job.askedAt >= READY_MS && !this.resting;
	}

	/** An answer key was pressed a moment ago. */
	get resting(): boolean {
		return this.#now - this.#pressed < READY_MS;
	}

	/** Answer `job` with a key or a click; false when it came too soon to be meant for it. */
	answer(job: Job, choice: number | boolean): boolean {
		const ready = this.ready(job);
		this.#pressed = this.#now;
		if (ready) this.settle(job, choice);
		return ready;
	}

	/** Answer `job` without the rest: words the user typed and sent. */
	settle(job: Job, choice: number | string | boolean): void {
		const { ask } = job;
		if (ask?.kind === "approval") this.decided.unshift({ at: new Date(), what: ask.record, yes: choice === true });
		job.settle(choice);
	}
}
