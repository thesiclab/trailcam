/** What stands on the photo in each place, and the page of each thing. */
import type { Decision, FileChange, Job, Section, Shape, Status, World } from "./job";
import { facts } from "./story";

/** The places inside a job, and the ones at home. */
export const JOB_PLACES = ["chat", "changes", "item17", "memory", "helpers"] as const;
export const HOME_PLACES = ["home", "item17", "memory"] as const;
export type Place = (typeof JOB_PLACES)[number] | "home";

/** One thing on the horizon and its page. */
export interface Thing {
	readonly name: string;
	/** The line under the name. */
	readonly fact: string;
	readonly title: string;
	/** The quiet line under the title. */
	readonly about?: string;
	readonly shape: Shape;
	readonly status: Status;
	readonly size: number;
	/** How much of it has grown, 0 to 1. */
	readonly grown: number;
	/** A light burns in it: open, in use, or someone at work. */
	readonly lit?: boolean;
	/** A grove's trees, one for every step. */
	readonly trees?: readonly { readonly grown: number; readonly size: number; readonly failed: boolean }[];
	readonly page: () => readonly Section[];
}

const text = (body: string): Section => ({ kind: "text", text: body });

/** Wall time as `14:47`. */
export const clock = (at: Date): string => at.toTimeString().slice(0, 5);

const minutesFromNow = (minutes: number): Date => new Date(Date.now() + minutes * 60_000);

/** The made-up approval window: eight hours, a good three of them gone. */
const OPENED = minutesFromNow(-204);
export const WINDOW_CLOSES = clock(minutesFromNow(276));
export const DECIDED: readonly Decision[] = [
	{ at: minutesFromNow(-92), what: "merge #479 in shop-web", yes: true },
	{ at: minutesFromNow(-117), what: "send mail to a customer", yes: false },
	{ at: OPENED, what: "open the approval window", yes: true },
];

export const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;

export const WORDS: Readonly<Record<Status, string>> = {
	next: "next",
	running: "running",
	waiting: "needs you",
	done: "done",
	failed: "failed",
	denied: "denied",
	asleep: "asleep",
};

const capital = (word: string): string => word.charAt(0).toUpperCase() + word.slice(1);

export function lineCounts({ hunks }: FileChange): { readonly added: number; readonly removed: number } {
	const lines = hunks.flatMap(hunk => hunk.lines);
	return {
		added: lines.filter(line => line.startsWith("+")).length,
		removed: lines.filter(line => line.startsWith("-")).length,
	};
}

/** The calls of step `index` as they stand now, each with what it printed or changed. */
export function callSections(job: Job, index: number): readonly Section[] {
	return job.calls(index).flatMap((played): readonly Section[] => {
		const { call, status, part } = played;
		let lines = call.output ?? [];
		if (status === "waiting")
			lines = [job.ask?.kind === "approval" ? "Not run yet. It waits for your answer." : "Waiting for your answer."];
		else if (status === "denied") lines = ["Not run. You denied it."];
		// A command prints as it goes; anything else answers at once, when it is done.
		else if (status === "running") lines = call.tool === "Run" ? lines.slice(0, Math.floor(lines.length * part)) : [];
		const sections: Section[] = [{ kind: "call", played }];
		if (lines.length > 0) sections.push({ kind: "output", text: lines.join("\n") });
		if (call.file && status === "done") sections.push({ kind: "diff", file: call.file });
		return sections;
	});
}

function trail(job: Job): Thing[] {
	return job.spec.steps.map((step, index) => {
		const status = job.status[index]!;
		const ended = status === "done" || status === "failed";
		return {
			name: step.name,
			fact: status === "done" ? seconds(step.ms) : status === "failed" ? step.fails! : WORDS[status],
			title: step.title,
			about: ended
				? `${capital(WORDS[status])} at ${clock(job.wall(job.startedAt[index]! + step.ms))}, after ${seconds(step.ms)}`
				: capital(WORDS[status]),
			shape: step.shape,
			status,
			size: step.size,
			grown: job.progress(index),
			lit: status === "running" || status === "waiting" || step.shape === "cabin",
			page: () =>
				status === "next"
					? [text("This step has not started.")]
					: [...(step.note?.(job) ?? []), ...callSections(job, index)],
		};
	});
}

function changes(job: Job): Thing[] {
	return job.files().map(file => {
		const { added, removed } = lineCounts(file);
		return {
			name: file.path.slice(file.path.lastIndexOf("/") + 1),
			fact: `+${added} -${removed}`,
			title: file.path,
			about: `${added} added, ${removed} removed. ${job.spec.where(job)}`,
			shape: "pine",
			status: "done",
			size: Math.min(1, 0.35 + (added + removed) / 22),
			grown: 1,
			page: () => [{ kind: "diff", file }],
		};
	});
}

const thing = (
	name: string,
	fact: string,
	title: string,
	about: string,
	shape: Shape,
	page: readonly Section[],
	more: Partial<Thing> = {},
): Thing => ({ name, fact, title, about, shape, status: "done", size: 0.6, grown: 1, page: () => page, ...more });

function item17(world: World): Thing[] {
	const approvals = world.waiting.flatMap(job => (job.ask?.kind === "approval" ? [{ job, ask: job.ask }] : []));
	const door = (name: string, fact: string, as: string, rows: readonly (readonly [string, string])[]): Thing => {
		const waits = approvals.some(({ ask }) => ask.door === name);
		return thing(
			name,
			waits ? "needs you" : fact,
			`${name} door`,
			`${as}. Tested today at 06:00: works`,
			"gate",
			[facts(...rows), text("The key stays in the vault. I never see it.")],
			waits ? { status: "waiting", lit: true } : {},
		);
	};
	return [
		thing(
			"Window",
			"open",
			"Approval window",
			`Open until ${WINDOW_CLOSES}, then it closes by itself`,
			"lantern",
			[
				facts(
					["Opened", `${clock(OPENED)}, with your YubiKey`],
					["Allows", "actions marked window. Touch actions still ask every time"],
				),
				text("**Waiting for you**"),
				approvals.length > 0
					? facts(...approvals.map(({ job, ask }) => [job.spec.name, ask.record] as const))
					: text("Nothing."),
				text("**Decided**"),
				facts(
					...world.decided.map(({ at, what, yes }) => [clock(at), `${yes ? "✓ yes" : "✗ no "}  ${what}`] as const),
				),
			],
			{ lit: true },
		),
		thing("Sas Mode", "off", "Sas Mode", "Off: every action goes through its door", "tower", [
			facts(["Last on", "yesterday, 16:02 to 16:40"], ["Turn on", "/sas on 30m, then touch the YubiKey"]),
			text("Only you can turn it on. While it is on, the bar under the photo says so and this tower is lit."),
		]),
		door("GitHub", "window", "As trailcam-bot", [
			["Read", "free"],
			["Push a branch", "window"],
			["Open a pull request", "window"],
			["Merge", "touch, every time"],
			["Delete a repository", "never"],
		]),
		door("Linear", "free", "As Trailcam", [
			["Read", "free"],
			["Comment", "free"],
			["Close an issue", "window"],
		]),
		door("Cloudflare", "touch", "Zone shop.example", [
			["Read", "free"],
			["Change DNS", "touch, every time"],
			["Deploy a Worker", "touch, every time"],
		]),
		thing(
			"dep-watch",
			"job, daily",
			"Job: dep-watch",
			"Every day at 06:00, as its own user",
			"tent",
			[
				facts(
					["Does", "looks for security fixes in shop-web's packages"],
					["Doors", "GitHub, read only"],
					["Last run", "today 06:00, 41s, nothing found"],
				),
			],
			{ lit: true },
		),
		thing("notes", "job, paused", "Job: nightly notes", "Paused by you on 26 December", "tent", [
			facts(["Does", "writes the day's notes to the sketchbook"], ["Doors", "none"]),
		]),
	];
}

function memory(world: World): Thing[] {
	const using = (name: string): readonly string[] =>
		world.live
			.filter(job => job.state !== "done" && job.spec.memory.includes(name) && job.progress(0) >= 1)
			.map(job => job.spec.name);
	const page = (name: string, kind: string, title: string, about: string, shape: Shape, body: string): Thing => {
		const users = using(name);
		const sections = [text(body)];
		if (users.length > 0) sections.push(facts(["In use by", users.join(", ")]));
		return thing(name, users.length > 0 ? "in use now" : kind, title, about, shape, sections, {
			lit: users.length > 0,
		});
	};
	return [
		page(
			"Identity",
			"who I am",
			"Identity",
			"Only you change this page: /essence, then Edit Identity",
			"cabin",
			"I'm Mabus. I work with Dan. I say what I checked and what I did not, and I ask before I delete anything.\n\n" +
				"**The user's name:** Dan",
		),
		page(
			"shop-web",
			"landscape",
			"Landscape: shop-web",
			"The web shop. Last change 9 days ago",
			"hill",
			"- Sign-in lives in `src/auth`. Sessions last 30 days.\n" +
				"- Tests run with `bun test`. The browser checks need port 4310.\n" +
				"- Pull requests go to `main` and need one review.\n" +
				"- Old newsletter links still carry `?next=`. They can be years old.",
		),
		page(
			"docs-site",
			"landscape",
			"Landscape: docs-site",
			"The public docs. Last change today",
			"hill",
			"- 214 pages, built with Astro.\n- Addresses must never change. People link to them.\n- Show a preview before anything goes live.",
		),
		page(
			"Open a PR",
			"stroke",
			"Stroke: open a pull request",
			"Used 31 times",
			"sign",
			"1. Branch from `main`, one change only.\n2. Run the tests that cover the change.\n3. Push through the GitHub door.\n4. `gh pr create`, with what changed and how it was tested.",
		),
		thing("December", "sketchbook", "Sketchbook: December 2026", "My running notes", "stump", [
			facts(
				["28 Dec", "Old login links loop. Fix is in progress."],
				["26 Dec", "Dan paused the nightly notes job."],
				["19 Dec", "Orders page: paging moved to the server."],
			),
		]),
	];
}

function helpers(job: Job): Thing[] {
	if (job.helpersFrom === undefined) return [];
	return job.spec.helpers.map((helper, index) => {
		const part = job.helperProgress(index);
		const done = part >= 1;
		const at = Math.min(helper.log.length, Math.floor(part * helper.log.length) + 1);
		return {
			name: helper.name,
			fact: done ? "done" : `${Math.round(part * 100)}%`,
			title: `${helper.name}: ${helper.task}`,
			about: done ? `Done after ${seconds(helper.ms)}` : "Running in the background",
			shape: "tent",
			status: done ? "done" : "running",
			size: 0.6,
			grown: 1,
			lit: !done,
			page: () => [
				{
					kind: "output",
					text: helper.log
						.slice(0, at)
						.map((entry, i) => `${done || i < at - 1 ? "✓" : "▸"} ${entry}`)
						.join("\n"),
				},
				text(done ? `**Result:** ${helper.result}` : "The result goes to me first. I tell you what matters."),
			],
		};
	});
}

/** The state of a job as a status, for its mark and its color. */
export const statusOf = (job: Job): Status => (job.status.includes("denied") && job.ended ? "denied" : job.state);

function groves(world: World): Thing[] {
	return world.live.map(job => {
		const { steps, wakes } = job.spec;
		const at = job.current;
		return {
			name: job.spec.name,
			fact:
				job.state === "asleep"
					? `until ${wakes}`
					: job.state === "running" && at !== undefined
						? `step ${at + 1} of ${steps.length}`
						: WORDS[statusOf(job)],
			title: job.spec.name,
			shape: "grove",
			status: statusOf(job),
			size: 1,
			grown: 1,
			trees: steps.map((step, index) => ({
				grown: job.status[index] === "waiting" ? 0 : job.progress(index),
				size: step.size,
				failed: job.status[index] === "failed",
			})),
			page: () => [],
		};
	});
}

/** The things of `place`; `job` is the open one, if any. */
export function thingsOf(place: Place, world: World, job: Job | undefined): Thing[] {
	if (place === "item17") return item17(world);
	if (place === "memory") return memory(world);
	if (place === "home" || !job) return groves(world);
	return place === "chat" ? trail(job) : place === "changes" ? changes(job) : helpers(job);
}

/** What an empty place says. */
export const EMPTY: Readonly<Partial<Record<Place, string>>> = {
	changes: "No files changed yet. Each changed file will stand here as a tree: more lines, taller tree.",
	helpers: "No helpers yet. Each one will pitch a tent here, with a fire while it works.",
};
