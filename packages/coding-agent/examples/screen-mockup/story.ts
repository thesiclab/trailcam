/**
 * The made-up job the mockup plays: fix a login bug and open a pull request. Scripted beats move on
 * their own until one waits for the user; nothing here runs a command, a model or a request.
 */
import type { TspDiffHunk } from "@oh-my-pi/pi-wire";

export type Status = "next" | "running" | "waiting" | "done" | "failed" | "denied";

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
	| "stump";

/** One block of a page in the clearing. */
export type Section =
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "command"; readonly text: string }
	| { readonly kind: "output"; readonly text: string }
	| { readonly kind: "facts"; readonly rows: readonly (readonly [string, string])[] }
	| { readonly kind: "diff"; readonly path: string; readonly hunks: readonly TspDiffHunk[] };

export interface Step {
	/** The label under its tree: one short word. */
	readonly name: string;
	readonly title: string;
	/** What it does, shown while it runs. */
	readonly doing: string;
	readonly shape: Shape;
	readonly ms: number;
	/** How tall it grows, 0 to 1: more work, taller tree. */
	readonly size: number;
	readonly ends?: "failed";
}

export const STEPS: readonly Step[] = [
	{
		name: "Recall",
		title: "Recall what I know about shop-web",
		doing: "reading 2 memory pages",
		shape: "cabin",
		ms: 1500,
		size: 0.5,
	},
	{
		name: "Read",
		title: "Find where sign-in sends people",
		doing: "searching src/auth",
		shape: "birch",
		ms: 2400,
		size: 0.6,
	},
	{
		name: "Reproduce",
		title: "Reproduce the bug with a test",
		doing: "bun test test/auth/login.test.ts",
		shape: "pine",
		ms: 3600,
		size: 0.75,
		ends: "failed",
	},
	{
		name: "Helpers",
		title: "Send two helpers",
		doing: "starting Scout and Checker",
		shape: "tent",
		ms: 1300,
		size: 0.5,
	},
	{
		name: "Ask",
		title: "Ask where blocked links should land",
		doing: "waiting for your answer",
		shape: "sign",
		ms: 300,
		size: 0.5,
	},
	{
		name: "Fix",
		title: "Fix the redirect after sign-in",
		doing: "editing src/auth/next.ts",
		shape: "pines",
		ms: 4600,
		size: 1,
	},
	{
		name: "Test",
		title: "Run the sign-in tests again",
		doing: "bun test test/auth",
		shape: "pine",
		ms: 3800,
		size: 0.85,
	},
	{
		name: "Push",
		title: "Push the branch to GitHub",
		doing: "git push -u origin fix/login-redirect",
		shape: "gate",
		ms: 1900,
		size: 0.5,
	},
	{
		name: "Open PR",
		title: "Open the pull request",
		doing: "gh pr create",
		shape: "flag",
		ms: 2100,
		size: 0.6,
	},
];
const ASK = 4;
export const FIX = 5;
export const PUSH = 7;

export const FIRST_MESSAGE =
	"Signing in from an old link sends people back to the login page. Fix it and open a pull request.";

export const OPTIONS: readonly { readonly path: string; readonly label: string; readonly why: string }[] = [
	{ path: "/dashboard", label: "The dashboard", why: "where a normal sign-in goes today" },
	{ path: "/", label: "The home page", why: "safe, but one more click for everyone" },
];

export interface Message {
	readonly who: "you" | "trailcam";
	readonly text: string;
	/** Story time it appeared: its text types itself out from there. */
	readonly born: number;
	readonly at: Date;
	/** The steps walked since the last words, as first and last index. */
	readonly walked?: readonly [number, number];
}

export interface Helper {
	readonly name: string;
	readonly task: string;
	readonly ms: number;
	readonly log: readonly string[];
	readonly result: string;
}

export const HELPERS: readonly Helper[] = [
	{
		name: "Scout",
		task: "Find every other place that reads ?next=",
		ms: 9000,
		log: [
			'rg "searchParams.get\\(.next" src',
			"read src/auth/magic-link.ts",
			"read src/auth/oauth-callback.ts",
			"compare both with src/auth/login.ts",
		],
		result: "Two more places read it. Both already check for an outside address, so they need no change.",
	},
	{
		name: "Checker",
		task: "Sign in from an old link in a real browser",
		ms: 21000,
		log: [
			"start the shop on port 4310",
			"open /login?next=/login",
			"sign in as test@shop.example",
			"wait for the page after sign-in",
			"take a screenshot",
		],
		result: "Signing in from an old link now lands on the right page. It took one sign-in, not two.",
	},
];

type Beat =
	| { readonly kind: "step"; readonly index: number }
	| { readonly kind: "say"; readonly text: (story: Story) => string }
	| { readonly kind: "wait"; readonly index: number; readonly wait: "question" | "approval" };

const BEATS: readonly Beat[] = [
	{ kind: "step", index: 0 },
	{ kind: "step", index: 1 },
	{ kind: "step", index: 2 },
	{
		kind: "say",
		text: () =>
			"I can reproduce it. An old link ends in `?next=/login`, and sign-in follows that blindly, so people land on the login page again.\n\n" +
			"The same line would also send someone to **another website** if a link said so. I'll close both in one change.",
	},
	{ kind: "step", index: 3 },
	{ kind: "wait", index: ASK, wait: "question" },
	{ kind: "step", index: ASK },
	{ kind: "step", index: FIX },
	{
		kind: "say",
		text: story =>
			`Fixed in \`src/auth/next.ts\`. Sign-in now only follows links inside the shop, and everything else lands on \`${story.fallback}\`. Running the tests before I push.`,
	},
	{ kind: "step", index: 6 },
	{ kind: "wait", index: PUSH, wait: "approval" },
	{ kind: "step", index: PUSH },
	{ kind: "step", index: 8 },
	{
		kind: "say",
		text: story =>
			"The login bug is fixed and the pull request is open: **#482, Fix the redirect after sign-in**.\n\n" +
			`- Old links now sign people in once and take them to \`${story.fallback}\`.\n` +
			"- Links to other websites are ignored.\n" +
			"- 24 sign-in tests pass, 3 of them new.\n\n" +
			"Still waiting on you: the review of #482.",
	},
];
const PUSH_BEAT = BEATS.findIndex(beat => beat.kind === "wait" && beat.wait === "approval");

/** Characters a reply types per millisecond. */
const TYPING = 0.3;

export class Story {
	/** Milliseconds this story has been running, waits included. */
	now = 0;
	started = false;
	ended = false;
	waiting: "question" | "approval" | null = null;
	/** When the current wait began, in story time. */
	waitingFrom = 0;
	fallback = OPTIONS[0]!.path;
	/** The user's answer to the question, in their words. */
	answer: string | undefined;
	/** Time of the last thing that happened: what the photo is stamped with. */
	stamp = new Date();
	readonly messages: Message[] = [];
	readonly status: Status[] = STEPS.map(() => "next");
	readonly startedAt: number[] = STEPS.map(() => 0);
	readonly stampOf: (Date | undefined)[] = STEPS.map(() => undefined);
	helpersFrom: number | undefined;
	#beat = 0;
	#entered = false;
	#walkedTo = 0;

	start(text: string): void {
		this.started = true;
		this.#say("you", text);
	}

	#say(who: Message["who"], text: string, walked?: Message["walked"]): void {
		this.stamp = new Date();
		this.messages.push({ who, text, born: this.now, at: this.stamp, ...(walked ? { walked } : {}) });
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

	/** Progress of step `index`, 0 to 1. */
	progress(index: number): number {
		const status = this.status[index]!;
		if (status === "next") return 0;
		if (status === "running") return Math.min(1, (this.now - this.startedAt[index]!) / STEPS[index]!.ms);
		return 1;
	}

	helperProgress(index: number): number {
		if (this.helpersFrom === undefined) return 0;
		return Math.min(1, (this.now - this.helpersFrom) / HELPERS[index]!.ms);
	}

	get helpersRunning(): number {
		if (this.helpersFrom === undefined) return 0;
		return HELPERS.filter((_, index) => this.helperProgress(index) < 1).length;
	}

	/** Whether time still changes anything on screen. */
	get moving(): boolean {
		return (this.started && !this.ended && !this.waiting) || this.typing || this.helpersRunning > 0;
	}

	tick(ms: number): void {
		this.now += ms;
		if (!this.started || this.ended || this.waiting) return;
		const beat = BEATS[this.#beat];
		if (!beat) {
			this.ended = true;
			return;
		}
		if (beat.kind === "say") {
			if (!this.#entered) {
				const last = this.status.findLastIndex(status => status !== "next");
				this.#say("trailcam", beat.text(this), [this.#walkedTo, last]);
				this.#walkedTo = last + 1;
				this.#entered = true;
			} else if (!this.typing) this.#next();
			return;
		}
		if (!this.#entered) this.#enter(beat.index);
		if (beat.kind === "wait") {
			this.status[beat.index] = "waiting";
			this.waiting = beat.wait;
			this.waitingFrom = this.now;
			return;
		}
		if (this.progress(beat.index) < 1) return;
		this.status[beat.index] = STEPS[beat.index]!.ends ?? "done";
		this.stamp = this.stampOf[beat.index] = new Date();
		if (beat.index === 3) this.helpersFrom = this.now;
		this.#next();
	}

	#enter(index: number): void {
		this.status[index] = "running";
		this.startedAt[index] = this.now;
		this.stamp = this.stampOf[index] = new Date();
		this.#entered = true;
	}

	#next(): void {
		this.#beat++;
		this.#entered = false;
	}

	#resume(): void {
		this.waiting = null;
		this.stamp = new Date();
		this.#next();
	}

	/** Answer the open question with an option, or with the user's own words. */
	answerWith(choice: number | string): void {
		if (this.waiting !== "question") return;
		const option = typeof choice === "number" ? OPTIONS[choice] : undefined;
		if (typeof choice === "number" && !option) return;
		this.answer = option ? option.label : String(choice);
		if (option) this.fallback = option.path;
		else if (/^\/[\w/-]*$/.test(this.answer)) this.fallback = this.answer;
		this.#say("you", this.answer);
		this.#resume();
	}

	approve(): void {
		if (this.waiting === "approval") this.#resume();
	}

	deny(): void {
		if (this.waiting !== "approval") return;
		this.waiting = null;
		this.status[PUSH] = "denied";
		this.ended = true;
		this.#say(
			"trailcam",
			"I did not push. The fix is committed on `fix/login-redirect` on this machine, and nothing left it.\n\nWrite **push it** when you want me to ask again.",
		);
	}

	/** A message typed while no question is open. */
	send(text: string): void {
		this.#say("you", text);
		if (this.status[PUSH] === "denied" && /push/i.test(text)) {
			this.ended = false;
			this.#beat = PUSH_BEAT;
			this.#entered = false;
			return;
		}
		this.#say(
			"trailcam",
			this.waiting === "approval"
				? "Noted. The push still waits for your answer."
				: this.ended
					? "This is a mockup with one scripted job, so I can't act on that. Press F5 to play the job again."
					: "Noted. This is a mockup, so the job carries on as scripted.",
		);
	}

	/** Files the job has changed so far. */
	files(): readonly { readonly path: string; readonly hunks: readonly TspDiffHunk[] }[] {
		return this.progress(FIX) >= 1 ? changedFiles(this.fallback) : [];
	}
}

/** Added and removed lines of a file. */
export function lineCounts(hunks: readonly TspDiffHunk[]): { readonly added: number; readonly removed: number } {
	const lines = hunks.flatMap(hunk => hunk.lines);
	return {
		added: lines.filter(line => line.startsWith("+")).length,
		removed: lines.filter(line => line.startsWith("-")).length,
	};
}

function changedFiles(fallback: string) {
	return [
		{
			path: "src/auth/next.ts",
			hunks: [
				{
					oldStart: 0,
					newStart: 1,
					lines: [
						`+const FALLBACK = "${fallback}";`,
						"+",
						"+/** Where to go after sign-in: a page of this shop, never the login page itself. */",
						"+export function safeNext(raw: string | null, shop: URL): string {",
						"+\tconst target = raw ? URL.parse(raw, shop) : null;",
						"+\tif (!target || target.origin !== shop.origin) return FALLBACK;",
						'+\treturn target.pathname === "/login" ? FALLBACK : target.pathname + target.search;',
						"+}",
					],
				},
			],
		},
		{
			path: "src/auth/login.ts",
			hunks: [
				{
					oldStart: 3,
					newStart: 3,
					lines: [
						' import { fail, redirect } from "../http";',
						'+import { safeNext } from "./next";',
						' import { signIn } from "./session";',
					],
				},
				{
					oldStart: 31,
					newStart: 32,
					lines: [
						" \tconst session = await signIn(email, password);",
						' \tif (!session) return fail(401, "Wrong email or password");',
						'-\tconst next = url.searchParams.get("next") ?? "/";',
						"-\treturn redirect(303, next);",
						'+\treturn redirect(303, safeNext(url.searchParams.get("next"), url));',
						" }",
					],
				},
			],
		},
		{
			path: "test/auth/login.test.ts",
			hunks: [
				{
					oldStart: 58,
					newStart: 58,
					lines: [
						" ",
						'+test("an old link to the login page signs in once", async () => {',
						'+\tconst reply = await signInFrom("/login?next=/login");',
						`+\texpect(reply.headers.get("location")).toBe("${fallback}");`,
						"+});",
						"+",
						'+test("a link to another website is ignored", async () => {',
						'+\tconst reply = await signInFrom("/login?next=https://evil.example/pay");',
						`+\texpect(reply.headers.get("location")).toBe("${fallback}");`,
						"+});",
						"+",
						'+test("a link inside the shop still works", async () => {',
						'+\tconst reply = await signInFrom("/login?next=/orders?page=2");',
						'+\texpect(reply.headers.get("location")).toBe("/orders?page=2");',
						"+});",
					],
				},
			],
		},
	] as const;
}
