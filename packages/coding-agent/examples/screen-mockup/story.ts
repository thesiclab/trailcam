/**
 * The made-up job the mockup plays: fix a login bug and open a pull request.
 *
 * Nothing here is real: no model, no network, no files. {@link Story} is a small
 * clockwork that moves one job forward as {@link Story.tick} is called and stops
 * at two gates, a question and an approval, until {@link Story.answer} is called.
 */
import { signal } from "@oh-my-pi/pi-tui";

/** Where a line stands. Every mark has its own shape, so color is never needed to read it. */
export type Mark = "done" | "running" | "next" | "needs" | "stopped" | "fold";

/** A run of changed lines: ` ` context, `-` removed, `+` added. */
export interface Hunk {
	readonly start: number;
	readonly lines: readonly string[];
}

export interface FileChange {
	readonly path: string;
	readonly kind: "changed" | "new";
	readonly why: string;
	readonly hunks: readonly Hunk[];
}

/** What a line shows when it is opened. */
export type Part =
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "command"; readonly text: string }
	| { readonly kind: "output"; readonly lines: readonly string[] }
	| { readonly kind: "facts"; readonly rows: readonly (readonly [string, string])[] }
	| { readonly kind: "diff"; readonly file: FileChange; readonly named: boolean };

/** The one building block of the screen: a line that opens in place. */
export interface Line {
	readonly id: string;
	readonly mark: Mark;
	readonly title: string;
	readonly note?: string;
	/** Right edge: a duration, a count. */
	readonly side?: string;
	/** The newest output of a running line, shown under it. */
	readonly live?: string;
	readonly body: readonly Part[];
}

export interface Option {
	readonly label: string;
	readonly hint: string;
}

export interface Ask {
	readonly kind: "question" | "approval";
	readonly title: string;
	readonly command?: string;
	readonly detail: string;
	readonly options: readonly Option[];
}

export type Entry =
	| { readonly kind: "you" | "agent"; readonly text: string; readonly at: number; readonly born: number }
	| { readonly kind: "job" | "memory"; readonly at: number };

export type Phase = "start" | "talking" | "working" | "waiting" | "stopped" | "finished";

export const PROJECT = "acme-web";
export const BRANCH = "fix/login-loop";
export const REQUEST =
	"People land back on the login page after signing in with Google. Find out why, fix it and open a pull request.";
const HOUR = 3_600_000;
/** Characters of an answer that appear per second. */
const SPEECH = 170;

const SESSION: FileChange = {
	path: "src/auth/session.ts",
	kind: "changed",
	why: "sends the cookie on the way back from Google",
	hunks: [
		{
			start: 8,
			lines: [
				" export function writeSession(res: Response, session: Session) {",
				'   res.cookie("sid", session.id, {',
				"     httpOnly: true,",
				"     secure: true,",
				'-    sameSite: "strict",',
				"+    // Google returns from another site; Strict drops the cookie.",
				'+    sameSite: "lax",',
				"     maxAge: SESSION_AGE,",
				"   });",
				" }",
			],
		},
	],
};

const KEEP_HUNK: Hunk = {
	start: 31,
	lines: [
		" export async function readSession(req: Request, res: Response) {",
		"   const session = await sessions.get(req.cookies.sid);",
		"+  // Replace cookies from before this fix without signing anyone out.",
		"+  if (session && !session.lax) {",
		"+    await sessions.update(session.id, { lax: true });",
		"+    writeSession(res, session);",
		"+  }",
		"   return session;",
		" }",
	],
};

const DROP_HUNK: Hunk = {
	start: 31,
	lines: [
		" export async function readSession(req: Request) {",
		"-  return sessions.get(req.cookies.sid);",
		"+  const session = await sessions.get(req.cookies.sid);",
		"+  return session?.createdAt > COOKIE_FIX_DATE ? session : null;",
		" }",
	],
};

const CALLBACK: FileChange = {
	path: "src/auth/google.ts",
	kind: "changed",
	why: "saves the session before it redirects",
	hunks: [
		{
			start: 42,
			lines: [
				"   const user = await userFromGoogle(code);",
				"-  createSession(res, user);",
				"+  await createSession(res, user);",
				'   res.redirect(safeNext(req.query.next) ?? "/home");',
			],
		},
	],
};

const TEST: FileChange = {
	path: "test/login-return.test.ts",
	kind: "new",
	why: "fails without the fix",
	hunks: [
		{
			start: 1,
			lines: [
				'+test("keeps the session when Google sends people back", async () => {',
				"+  const browser = await signIn({ from: GOOGLE });",
				'+  expect(browser.path).toBe("/home");',
				'+  expect(browser.cookie("sid").sameSite).toBe("lax");',
				"+});",
			],
		},
	],
};

const TESTS = [
	"signs in with a password",
	"signs out and clears the cookie",
	"signs in with Google and lands on /home",
	"keeps the session when Google sends people back",
	"refuses a next address on another site",
	"locks an account after ten wrong passwords",
];

const QUESTION: Ask = {
	kind: "question",
	title: "What should happen to people who are signed in right now?",
	detail: "They still hold the old cookie, the one that causes the loop.",
	options: [
		{ label: "Keep them signed in", hint: "their cookie is replaced on the next visit" },
		{ label: "Sign everyone out once", hint: "less code, about 2,300 people sign in again" },
	],
};

/** Added and removed lines of `files`. */
export function tally(files: readonly FileChange[]): string {
	let added = 0;
	let removed = 0;
	for (const file of files)
		for (const hunk of file.hunks)
			for (const line of hunk.lines) {
				if (line[0] === "+") added++;
				else if (line[0] === "-") removed++;
			}
	return `+${added} −${removed}`;
}

export function clock(at: number): string {
	const date = new Date(at);
	return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export function duration(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

interface Step {
	readonly id: string;
	/** The step's words before, during and after it runs. */
	readonly words: readonly [next: string, doing: string, done: string];
	readonly ms: number;
}

const STEPS: readonly Step[] = [
	{ id: "reproduce", words: ["Reproduce the loop", "Reproducing the loop", "Reproduced the loop"], ms: 5000 },
	{ id: "cause", words: ["Find the cause", "Reading the sign-in code", "Found the cause"], ms: 7000 },
	{ id: "ask", words: ["Ask about open sessions", "Asking you", "Asked you"], ms: 0 },
	{ id: "change", words: ["Change the code", "Changing the code", "Changed the code"], ms: 8000 },
	{ id: "test", words: ["Run the tests", "Running the tests", "Ran the tests"], ms: 9000 },
	{ id: "push", words: ["Push the branch", "Pushing the branch", "Pushed the branch"], ms: 2500 },
	{ id: "pr", words: ["Open the pull request", "Opening the pull request", "Opened the pull request"], ms: 3000 },
];
/** Everything a step may be called, so its column never moves while the job does. */
export const STEP_TITLES = [...STEPS.flatMap(step => step.words), "Helper: cookie check"];
const ASK_STEP = 2;
const PUSH_STEP = 5;

export class Story {
	/** Bumped on every visible change; painters read it. */
	readonly version = signal(0);
	phase: Phase = "start";
	readonly chat: Entry[] = [];
	/** Milliseconds this story has been ticking. */
	t = 0;
	/** The running step, and how long it has run. */
	index = 0;
	elapsed = 0;
	readonly spent: number[] = [];
	ask: Ask | undefined;
	askedAt = 0;
	/** The answer to the question: 0 keep, 1 sign out, or the person's own words. */
	choice: number | string = 0;
	approval: "none" | "once" | "window" | "refused" = "none";
	decidedAt = 0;
	windowUntil = 0;
	#approved = false;
	#pause = 0;

	constructor(readonly now: () => number) {}

	get steps(): number {
		return STEPS.length;
	}

	/** How far along the trail the job is, in steps. */
	get distance(): number {
		const step = STEPS[this.index];
		return step ? this.index + (step.ms ? Math.min(1, this.elapsed / step.ms) : 0) : STEPS.length;
	}

	/** Whether anything on screen moves by itself. */
	get moving(): boolean {
		const speaking = this.chat.some(entry => entry.kind === "agent" && this.spoken(entry) < entry.text.length);
		return speaking || this.phase === "talking" || this.phase === "working" || this.phase === "waiting";
	}

	/** Characters of an answer shown so far. */
	spoken(entry: Extract<Entry, { kind: "you" | "agent" }>): number {
		return entry.kind === "you" ? entry.text.length : Math.floor(((this.t - entry.born) * SPEECH) / 1000);
	}

	#changed(): void {
		this.version.set(this.version.peek() + 1);
	}

	#say(kind: "you" | "agent", text: string): void {
		this.chat.push({ kind, text, at: this.now(), born: this.t });
	}

	begin(request: string): void {
		this.#say("you", request);
		this.#say("agent", "I'll make it happen here first, then find the cause, fix it and add a test.");
		this.phase = "talking";
		this.#pause = 1200;
		this.#changed();
	}

	/** Something the person typed. */
	tell(text: string): void {
		if (this.ask?.kind === "question") {
			this.#settleQuestion(text);
			return;
		}
		this.#say("you", text);
		if (this.ask) this.#say("agent", "Noted. The push still waits for your 1, 2 or 3; words alone don't approve it.");
		else if (this.phase === "stopped" && /\bpush\b/i.test(text)) {
			this.phase = "working";
			this.#gate();
		} else if (this.phase === "working" || this.phase === "talking")
			this.#say("agent", "Got it. I'll take that up when this step is done.");
		else
			this.#say(
				"agent",
				"This is a mockup with one sample job, so I can't act on that. Ctrl+R plays the job from the start.",
			);
		this.#changed();
	}

	answer(option: number): void {
		const ask = this.ask;
		if (!ask?.options[option]) return;
		if (ask.kind === "question") {
			this.#settleQuestion(option);
			return;
		}
		this.ask = undefined;
		this.decidedAt = this.now();
		if (option === 2) {
			this.approval = "refused";
			this.phase = "stopped";
			this.#say(
				"agent",
				`Stopped before the push. The fix and its test are committed on ${BRANCH}, only on this computer. Say "push" and I'll ask again.`,
			);
		} else {
			this.approval = option === 0 ? "once" : "window";
			if (option === 1) this.windowUntil = this.decidedAt + 8 * HOUR;
			this.#approved = true;
			this.phase = "working";
		}
		this.#changed();
	}

	#settleQuestion(choice: number | string): void {
		this.choice = choice;
		this.ask = undefined;
		this.phase = "working";
		this.#next();
		this.#changed();
	}

	#next(): void {
		this.spent[this.index] = this.elapsed;
		this.index++;
		this.elapsed = 0;
		this.#gate();
	}

	/** Stop at a step that needs the person first. */
	#gate(): void {
		if (this.index === ASK_STEP) this.ask = QUESTION;
		else if (this.index === PUSH_STEP && !this.#approved)
			this.ask = {
				kind: "approval",
				title: "Push the fix to GitHub?",
				command: `git push -u origin ${BRANCH}`,
				detail: `Item 17 door: github, as acme-bot. 1 commit, 3 files, ${tally(this.files())}.`,
				options: [
					{ label: "Allow this push", hint: "only this one" },
					{
						label: "Allow pushes for 8 hours",
						hint: `opens the approval window until ${clock(this.now() + 8 * HOUR)}`,
					},
					{ label: "Don't push", hint: "the fix stays on this computer" },
				],
			};
		else return;
		this.askedAt = this.t;
		this.phase = "waiting";
	}

	/** Move the job forward by `ms`. */
	tick(ms: number): void {
		const moving = this.moving;
		this.t += ms;
		if (this.phase === "talking") {
			this.#pause -= ms;
			if (this.#pause <= 0) {
				this.chat.push({ kind: "job", at: this.now() });
				this.phase = "working";
			}
		} else if (this.phase === "working") {
			this.elapsed += ms;
			if (this.elapsed >= STEPS[this.index]!.ms) {
				if (this.index === STEPS.length - 1) this.#finish();
				else this.#next();
			}
		}
		if (moving) this.#changed();
	}

	#finish(): void {
		this.spent[this.index] = this.elapsed;
		this.index = STEPS.length;
		this.phase = "finished";
		const sessions =
			this.choice === 1
				? "Everyone signs in once more, as you chose."
				: this.choice === 0
					? "People who are signed in stay signed in."
					: `About open sessions I followed your words: "${this.choice}".`;
		this.#say(
			"agent",
			`Fixed, and the pull request is open: github.com/acme/acme-web/pull/212\n\nThe browser threw our session cookie away when Google sent people back, because it was marked Strict. It is Lax now. ${sessions}`,
		);
		this.chat.push({ kind: "memory", at: this.now() });
	}

	/** The files changed so far. */
	files(): readonly FileChange[] {
		const all = [
			{ ...SESSION, hunks: [...SESSION.hunks, this.choice === 1 ? DROP_HUNK : KEEP_HUNK] },
			CALLBACK,
			TEST,
		];
		const change = 3;
		if (this.index > change) return all;
		return this.index === change ? all.slice(0, Math.floor((this.elapsed / STEPS[change]!.ms) * 3)) : [];
	}

	/** The background agent that looks at the other cookies: not started, running or done. */
	get helper(): "none" | "running" | "done" {
		return this.distance < 1.4 ? "none" : this.distance < 4.6 ? "running" : "done";
	}

	helperLine(): Line {
		const done = this.helper === "done";
		return {
			id: "helper",
			mark: done ? "done" : "running",
			title: "Helper: cookie check",
			note: done ? "the other cookies are fine" : "looking for the same mistake elsewhere",
			body: [
				{ kind: "text", text: "Asked to look at every other cookie the site sets, and to change nothing." },
				{
					kind: "output",
					lines: [
						"read    src/auth/csrf.ts",
						"read    src/ui/theme-cookie.ts",
						...(done
							? [
									"report  csrf stays Strict. That is right: only our own pages read it.",
									"report  theme is already Lax.",
								]
							: ["search  res.cookie( in 214 files"]),
					],
				},
			],
		};
	}

	/** The job as one line: what is left of it once it is folded. */
	jobLine(): Line {
		const total = this.spent.reduce((sum, ms) => sum + ms, 0) + (this.phase === "working" ? this.elapsed : 0);
		const side = duration(total);
		const body: Part[] = [];
		if (this.phase === "finished")
			return {
				id: "job",
				mark: "done",
				title: "Fixed the login loop",
				note: `3 files ${tally(this.files())}, 48 tests pass, pull request #212`,
				side,
				body,
			};
		if (this.phase === "stopped")
			return {
				id: "job",
				mark: "stopped",
				title: "Fix the login loop",
				note: "stopped by you before the push",
				side,
				body,
			};
		return {
			id: "job",
			mark: this.phase === "waiting" ? "needs" : "running",
			title: "Fix the login loop",
			note: `step ${this.index + 1} of ${STEPS.length}`,
			side,
			body,
		};
	}

	stepLines(): Line[] {
		const lines = STEPS.map((step, i): Line => {
			const mark: Mark =
				i < this.index
					? "done"
					: i > this.index
						? "next"
						: this.phase === "waiting"
							? "needs"
							: this.phase === "stopped"
								? "stopped"
								: "running";
			const word = mark === "done" ? 2 : mark === "running" ? 1 : 0;
			const spent = this.spent[i];
			return {
				id: step.id,
				mark,
				title: step.words[word],
				...this.#detail(step.id, mark),
				...(mark === "done" && spent ? { side: duration(spent) } : {}),
				...(mark === "running" ? { side: duration(this.elapsed) } : {}),
			};
		});
		if (this.helper !== "none") lines.push(this.helperLine());
		return lines;
	}

	/** What a step says and holds at `mark`. */
	#detail(id: string, mark: Mark): { note?: string; live?: string; body: Part[] } {
		const done = mark === "done";
		const running = mark === "running";
		const part = running ? this.elapsed / STEPS[this.index]!.ms : 0;
		if (mark === "needs") return { note: "waiting for you", body: [] };
		if (mark === "stopped") return { note: "you said no", body: [] };
		switch (id) {
			case "reproduce": {
				const output = [
					"✕ signs in with Google and lands on /home",
					"    expected  /home",
					"    received  /login?next=%2Fhome",
					"  0 pass, 1 fail",
				];
				return {
					...(done ? { note: "1 test fails, just as you said" } : {}),
					...(running ? { live: "starting a browser with a test Google account" } : {}),
					body:
						done || running
							? [
									{ kind: "command", text: "bun test test/login.test.ts -t Google" },
									{ kind: "output", lines: done ? output : ["starting a browser with a test Google account"] },
								]
							: [],
				};
			}
			case "cause": {
				const files = [
					"src/auth/google.ts",
					"src/auth/session.ts",
					"src/server/cookies.ts",
					"src/auth/session.ts:13",
				];
				return {
					...(done ? { note: "the browser drops our cookie" } : {}),
					...(running ? { live: `reading ${files[Math.floor(part * files.length)]}` } : {}),
					body: done
						? [
								{
									kind: "text",
									text: "Google sends people back from its own address. Our cookie is marked Strict, so the browser leaves it out of that visit. The server sees nobody signed in and shows the login page again.",
								},
								{ kind: "command", text: "rg -n sameSite src" },
								{
									kind: "output",
									lines: [
										'src/auth/session.ts:12:    sameSite: "strict",',
										'src/auth/csrf.ts:9:    sameSite: "strict",',
									],
								},
							]
						: running
							? [{ kind: "output", lines: files.slice(0, Math.floor(part * files.length) + 1) }]
							: [],
				};
			}
			case "ask": {
				const answer = typeof this.choice === "string" ? this.choice : QUESTION.options[this.choice]!.label;
				return {
					note: done ? `you said: ${answer}` : "needs your answer",
					body: done
						? [
								{
									kind: "facts",
									rows: [
										["Question", QUESTION.title],
										["Your answer", answer],
									],
								},
							]
						: [],
				};
			}
			case "change": {
				const files = this.files();
				return {
					...(done ? { note: `3 files, ${tally(files)}` } : {}),
					...(running
						? {
								note: `${files.length} of 3 files`,
								live: `writing ${[SESSION, CALLBACK, TEST][Math.min(2, files.length)]!.path}`,
							}
						: {}),
					body: files.map((file): Part => ({ kind: "diff", file, named: true })),
				};
			}
			case "test": {
				const count = done ? 48 : Math.floor(part * 48);
				const at = Math.floor(part * TESTS.length);
				return {
					...(done ? { note: "48 of 48 pass" } : {}),
					...(running ? { note: `${count} of 48 pass`, live: TESTS[at]! } : {}),
					body:
						done || running
							? [
									{ kind: "command", text: "bun test" },
									{
										kind: "output",
										lines: [
											...TESTS.slice(0, done ? TESTS.length : at + 1).map(name => `✓ ${name}`),
											...(done ? ["  and 42 more", "  48 pass, 0 fail"] : []),
										],
									},
								]
							: [],
				};
			}
			case "push":
				return {
					...(done ? { note: `${BRANCH} is on GitHub` } : {}),
					...(mark === "next" ? { note: "needs your OK" } : {}),
					...(running ? { live: "through the Item 17 door github" } : {}),
					body: done
						? [
								{ kind: "command", text: `git push -u origin ${BRANCH}` },
								{
									kind: "output",
									lines: ["To github.com:acme/acme-web.git", ` * [new branch]  ${BRANCH} -> ${BRANCH}`],
								},
								{
									kind: "facts",
									rows: [
										["Door", "github, as acme-bot"],
										["Allowed", `by you at ${clock(this.decidedAt)}`],
									],
								},
							]
						: [],
				};
			default:
				return {
					...(done ? { note: "#212, ready for review" } : {}),
					...(running ? { live: "writing the description" } : {}),
					body: done
						? [
								{ kind: "command", text: "gh pr create --fill" },
								{ kind: "output", lines: ["https://github.com/acme/acme-web/pull/212"] },
								{
									kind: "text",
									text: "Keep the session after signing in with Google. Marks the session cookie Lax, saves the session before the redirect, and adds a test that fails without the fix.",
								},
							]
						: [],
				};
		}
	}

	memoryLine(): Line {
		return {
			id: "memory",
			mark: "fold",
			title: "Remembered",
			note: "why the session cookie must be Lax",
			body: [
				{
					kind: "text",
					text: "The session cookie must stay Lax: signing in with Google returns from another site.",
				},
				{
					kind: "facts",
					rows: [
						["Saved on", "Landscapes, acme-web"],
						["Undo", "open Memory, then Changes"],
					],
				},
			],
		};
	}
}
