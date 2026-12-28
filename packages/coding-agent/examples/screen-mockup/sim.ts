/**
 * The made-up station: jobs that move along their beats as time passes, stop when they ask
 * something, and go on when they are answered. No drawing here, and no clock of its own:
 * whoever runs it calls {@link Station.advance}.
 */
import {
	type AskSpec,
	type Decision,
	DECIDED,
	type FileChange,
	type HelperSpec,
	type JobSpec,
	JOBS,
	newJob,
} from "./story";

export type StepState = "done" | "running" | "waiting" | "next" | "skipped";
export type JobState = "waiting" | "moving" | "asleep" | "done";

export type Entry =
	| { readonly kind: "you" | "say"; readonly text: string; readonly at: number }
	| { readonly kind: "step"; readonly step: number; readonly at: number }
	| { readonly kind: "recall" | "save"; readonly page: string; readonly text: string; readonly at: number }
	| {
			readonly kind: "answer";
			readonly title: string;
			readonly text: string;
			readonly yes: boolean;
			readonly at: number;
	  };

/** Something a job is waiting for. */
export interface Ask extends AskSpec {
	readonly job: Job;
	readonly since: number;
}

/** 21:41 on the station's clock when it opens. */
const OPENED = (21 * 60 + 41) * 60_000;
const SAY_MS = 14;
/** How long the pretend YubiKey touch takes. */
export const TOUCH_MS = 1400;

export function clock(at: number): string {
	const minutes = Math.floor((((OPENED + at) / 60_000) % 1440) + 1440) % 1440;
	return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

export class Job {
	readonly spec: JobSpec;
	readonly number: number;
	readonly entries: Entry[] = [];
	readonly stepStart: number[] = [];
	readonly stepEnd: number[] = [];
	/** The letter picked for the job's question. */
	answer = "A";
	approved = true;
	ask: Ask | undefined;
	/** When the pretend YubiKey touch lands, after Approve. */
	touchAt: number | undefined;
	endedAt: number | undefined;
	#beat = 0;
	#beatEnd = 0;
	#reply: { at: number; text: string } | undefined;

	constructor(spec: JobSpec, number: number, now: number) {
		this.spec = spec;
		this.number = number;
		const skip = spec.startsAt === "done" ? spec.beats.length : spec.startsAt;
		// Beats already behind the job when the station opens, spread over the time since it began.
		let at = now - spec.began * 60_000;
		for (let i = 0; i < skip; i++) {
			this.#begin(at);
			at += 65_000;
			const beat = spec.beats[i]!;
			if (beat.do === "step") this.stepEnd[beat.step] = at;
			this.#beat++;
		}
		if (this.#beat === spec.beats.length) this.endedAt = Math.min(at, now);
		else this.#begin(now);
	}

	get state(): JobState {
		if (this.ask) return "waiting";
		if (this.endedAt === undefined) return "moving";
		return this.spec.wakes ? "asleep" : "done";
	}

	/** Steps begun so far. */
	get reached(): number {
		return this.stepStart.filter(at => at !== undefined).length;
	}

	stepState(index: number, now: number): StepState {
		const end = this.stepEnd[index];
		if (end !== undefined) return end <= now ? "done" : "running";
		if (this.endedAt !== undefined) return "skipped";
		return this.ask && index === this.reached ? "waiting" : "next";
	}

	/** Share of the step that is behind it, 0 to 1. */
	progress(index: number, now: number): number {
		const start = this.stepStart[index];
		if (start === undefined) return 0;
		return Math.min(1, Math.max(0, (now - start) / Math.max(1, this.stepEnd[index]! - start)));
	}

	/** Share of the whole job that is behind it, 0 to 1. */
	covered(now: number): number {
		const steps = this.spec.steps;
		return steps.reduce((sum, _, i) => sum + this.progress(i, now), 0) / steps.length;
	}

	/** What the job is doing, in a few words. */
	doing(now: number): string {
		if (this.ask) return this.ask.kind === "approval" ? "Waiting for your OK" : "Waiting for your answer";
		if (this.endedAt !== undefined) return this.spec.outcome(this.approved);
		const index = this.spec.steps.findIndex((_, i) => this.stepState(i, now) === "running");
		return this.spec.steps[index]?.doing ?? "Thinking";
	}

	helper(helper: HelperSpec, now: number): { readonly state: StepState; readonly line: string } {
		const state = this.stepState(helper.step, now);
		if (state === "done") return { state, line: helper.result };
		if (state !== "running") return { state: "next", line: "Starts later" };
		const at = Math.floor(this.progress(helper.step, now) * helper.lines.length);
		return { state, line: helper.lines[Math.min(at, helper.lines.length - 1)]! };
	}

	/** Files changed so far. */
	changes(now: number): FileChange[] {
		return this.spec.steps.flatMap((step, i) =>
			step.files && this.stepState(i, now) === "done" ? [...step.files(this.answer)] : [],
		);
	}

	say(text: string, now: number): void {
		this.entries.push({ kind: "you", text, at: now });
		const reply = this.ask
			? "Noted. I still need your answer to go on."
			: this.endedAt === undefined
				? "Got it. I'll take that along in this job."
				: "Noted. This job is finished, so start a new one from the station if you want more.";
		this.#reply = { at: now + 900, text: reply };
	}

	settle(key: string, now: number): AskSpec | undefined {
		const ask = this.ask;
		const option = ask?.options.find(o => o.key === key);
		if (!ask || !option || this.touchAt !== undefined) return undefined;
		if (ask.kind === "approval" && key === "A") {
			this.touchAt = now + TOUCH_MS;
			return undefined;
		}
		return this.#answered(ask, key, option.said, now);
	}

	#answered(ask: Ask, key: string, said: string, now: number): AskSpec {
		if (ask.kind === "question") this.answer = key;
		else this.approved = key === "A";
		this.entries.push({ kind: "answer", title: ask.title, text: said, yes: key !== "D", at: now });
		this.ask = undefined;
		this.touchAt = undefined;
		this.#beat++;
		// A denied approval skips the step it was for.
		if (key === "D" && this.spec.beats[this.#beat]?.do === "step") this.#beat++;
		this.#begin(now);
		return ask;
	}

	/** Move to `now`; returns an approval the touch just settled. */
	advance(now: number): AskSpec | undefined {
		if (this.#reply && now >= this.#reply.at) {
			this.entries.push({ kind: "say", text: this.#reply.text, at: this.#reply.at });
			this.#reply = undefined;
		}
		if (this.ask) {
			if (this.touchAt !== undefined && now >= this.touchAt) return this.#answered(this.ask, "A", "Approved", now);
			return undefined;
		}
		while (this.endedAt === undefined && !this.ask && now >= this.#beatEnd) {
			this.#beat++;
			this.#begin(this.#beatEnd);
		}
		return undefined;
	}

	#begin(at: number): void {
		const beat = this.spec.beats[this.#beat];
		if (!beat) {
			this.endedAt = at;
			return;
		}
		if (beat.do === "step") {
			const { ms } = this.spec.steps[beat.step]!;
			this.stepStart[beat.step] = at;
			this.stepEnd[beat.step] = at + ms;
			this.entries.push({ kind: "step", step: beat.step, at });
			this.#beatEnd = at + ms;
		} else if (beat.do === "ask") {
			this.ask = { ...beat.ask, job: this, since: at };
		} else if (beat.do === "say" || beat.do === "you") {
			const text = typeof beat.text === "string" ? beat.text : beat.text(this.answer, this.approved);
			this.entries.push({ kind: beat.do, text, at });
			this.#beatEnd = at + 500 + text.length * SAY_MS;
		} else {
			this.entries.push({ kind: beat.do, page: beat.page, text: beat.text, at });
			this.#beatEnd = at + 700;
		}
	}
}

/** Characters of an agent message shown `now`: it is written out, not pasted in. */
export function spoken(entry: { readonly text: string; readonly at: number }, now: number): string {
	return entry.text.slice(0, Math.max(1, Math.floor((now - entry.at) / SAY_MS)));
}

export class Station {
	now = 0;
	jobs: Job[] = JOBS.map((spec, i) => new Job(spec, i + 1, 0));
	decided: Decision[] = [...DECIDED];
	/** When the approval window shuts, and when Sas Mode ends. */
	windowUntil = 299 * 60_000;
	sasUntil = 0;

	/** Everything waiting on the user, longest wait first. */
	get asks(): Ask[] {
		return this.jobs.flatMap(job => (job.ask ? [job.ask] : [])).sort((a, b) => a.since - b.since);
	}

	/** The jobs as the station lists them: what waits, what moves, what rests. */
	get order(): Job[] {
		const moving = this.jobs.filter(job => job.state === "moving");
		const resting = this.jobs.filter(job => job.state === "done" || job.state === "asleep");
		return [...this.asks.map(ask => ask.job), ...moving, ...resting];
	}

	get calm(): boolean {
		return this.jobs.every(job => job.state === "done" || job.state === "asleep");
	}

	advance(ms: number): void {
		this.now += ms;
		for (const job of this.jobs) this.#record(job, job.advance(this.now), true);
	}

	answer(job: Job, key: string): void {
		this.#record(job, job.settle(key, this.now), key !== "D");
	}

	start(text: string): Job {
		const job = new Job(newJob(text), this.jobs.length + 1, this.now);
		this.jobs.push(job);
		return job;
	}

	#record(job: Job, ask: AskSpec | undefined, yes: boolean): void {
		if (ask?.kind !== "approval") return;
		this.decided.unshift({ what: ask.title.replace(/\?$/, ""), who: job.spec.short, at: clock(this.now), yes });
	}
}
