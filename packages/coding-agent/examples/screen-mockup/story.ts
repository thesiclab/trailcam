/**
 * The made-up job the mockup plays: its steps, chat, files, helpers, memory and Item 17 pages.
 * Everything on screen is a pure function of the job time `t` (seconds) and the two answers.
 */

/** Answers given so far. `land` is where people land after login, `push` what the approval got. */
export interface Answers {
	readonly land?: string;
	readonly push?: "once" | "job" | "no";
}

export interface Moment {
	readonly started: boolean;
	readonly t: number;
	readonly answers: Answers;
}

export type Status = "done" | "running" | "waiting" | "next" | "denied" | "skipped";

/** One part of an opened row. */
export type Detail =
	| { readonly kind: "text" | "command" | "output"; readonly text: string }
	| { readonly kind: "diff"; readonly path: string; readonly text: string };

export interface Step {
	readonly id: string;
	readonly title: string;
	readonly from: number;
	readonly to: number;
	readonly gate?: "land" | "push";
	readonly detail: (answers: Answers) => readonly Detail[];
}

const QUESTION_AT = 18;
const APPROVAL_AT = 41;
export const END = 49;
/** Where "skip ahead" stops. */
export const MOMENTS = [9, QUESTION_AT, 30, APPROVAL_AT, END];
export const SAMPLE = "Login keeps sending people back to the login page. Fix it and open a pull request.";
export const JOB = "Fix the login loop";
export const BRANCH = "fix/login-loop";
export const PULL = "#482";

const text = (value: string): Detail => ({ kind: "text", text: value });
const command = (value: string): Detail => ({ kind: "command", text: value });
const output = (value: string): Detail => ({ kind: "output", text: value });

/** The page an answer names: a path as typed, else its words as one. */
export function landing({ land = "" }: Answers): string {
	if (land === "The home page") return "/";
	const path = /\/[\w/-]*/.exec(land)?.[0];
	const words = land
		.toLowerCase()
		.replace(/\b(the|their|a|page|to|please)\b/g, " ")
		.match(/[a-z0-9]+/g);
	return path ?? `/${words?.slice(0, 2).join("-") ?? "dashboard"}`;
}

/** The camera's clock when the job starts; one second of the mockup is fifteen of the job. */
const START = new Date(2026, 11, 28, 21, 4);
export const clockAt = (t: number) => new Date(START.getTime() + t * 15_000);
/** How long `from` to `to` took, in the job's own time. */
export const took = (from: number, to: number) => `${Math.max(1, Math.round((to - from) / 4))}m`;

export const loginDiff = (answers: Answers) => `@@ -18,5 +18,8 @@
 export async function finishLogin(req: Request, user: User) {
   const session = await createSession(user);
-  const next = req.query.get("next") ?? "/";
+  const saved = req.query.get("next");
+  // Going back to the login page would send people in a circle.
+  const loops = !saved || saved.startsWith("/login");
+  const next = loops ? "${landing(answers)}" : saved;
   return redirect(next, { cookie: session.cookie });
 }`;

export const testDiff = (answers: Answers) => `@@ -41,4 +41,10 @@
   expect(res.headers.get("location")).toBe("/orders/7");
 });
 
+test("a saved login page does not loop", async () => {
+  const res = await login({ next: "/login?next=/login" });
+  expect(res.status).toBe(302);
+  expect(res.headers.get("location")).toBe("${landing(answers)}");
+});
+
 test("a wrong password stays on the page", async () => {`;

export const STEPS: readonly Step[] = [
	{
		id: "read",
		title: "Read the login code",
		from: 1,
		to: 5,
		detail: () => [
			output(
				"src/auth/login.ts          64 lines\nsrc/auth/session.ts        88 lines\nsrc/routes/login.ts        31 lines\ntest/auth/login.test.ts    96 lines",
			),
		],
	},
	{
		id: "repro",
		title: "Make the bug happen",
		from: 5,
		to: 11,
		detail: () => [
			command("curl -si 'localhost:3000/login?next=/login'"),
			output("HTTP/1.1 302 Found\nlocation: /login\n\nSigned in, and sent straight back to /login."),
		],
	},
	{
		id: "scout",
		title: "Look for the same bug elsewhere",
		from: 11,
		to: 18,
		detail: () => [
			text("Scout, a helper, searched every place that reads the saved page."),
			command("rg -n 'query.get\\(\"next\"\\)' src"),
			output("src/auth/login.ts:20\n\n1 place. Nothing else needs the fix."),
		],
	},
	{
		id: "ask",
		title: "Ask where people should land",
		from: QUESTION_AT,
		to: QUESTION_AT,
		gate: "land",
		detail: answers => [
			text("If the saved page is the login page itself, people need another place to go."),
			text(answers.land ? `You said: ${answers.land}` : "Not answered yet."),
		],
	},
	{
		id: "fix",
		title: "Fix the redirect",
		from: 18,
		to: 26,
		detail: answers => [
			{ kind: "diff", path: "src/auth/login.ts", text: loginDiff(answers) },
			text("Also added a test. Both files are on the Changes page."),
		],
	},
	{
		id: "test",
		title: "Run the login tests",
		from: 26,
		to: 34,
		detail: () => [
			command("bun test test/auth"),
			output(
				"✓ sends people to the saved page\n✓ a saved login page does not loop\n✓ a wrong password stays on the page\n✓ a locked account shows the reason\n\n13 pass, 0 fail  (2.1s)",
			),
		],
	},
	{
		id: "review",
		title: "Second look by a helper",
		from: 34,
		to: APPROVAL_AT,
		detail: () => [
			text("Reviewer, a helper that did not write the fix, read both files."),
			output("No problems found.\nThe new test fails without the fix, so it guards it."),
		],
	},
	{
		id: "push",
		title: "Push the branch",
		from: APPROVAL_AT,
		to: 44,
		gate: "push",
		detail: answers => [
			command(`git push origin ${BRANCH}`),
			answers.push === "no"
				? text("You said no. The commit stays on this machine.")
				: answers.push
					? output(`To github.com:acme/shop.git\n * [new branch]  ${BRANCH}`)
					: text("Nothing has left this machine yet."),
		],
	},
	{
		id: "pull",
		title: "Open the pull request",
		from: 44,
		to: END,
		detail: answers =>
			answers.push === "no"
				? [text("Skipped, because the branch was not pushed.")]
				: [
						command("gh pr create --title 'Stop the login loop'"),
						output(`github.com/acme/shop/pull/482\n2 files changed, checks are running.`),
					],
	},
];

/** The furthest the job may go before someone answers. */
export function limit(answers: Answers): number {
	if (!answers.land) return QUESTION_AT;
	return answers.push ? END : APPROVAL_AT;
}

export function waitingFor(m: Moment): "land" | "push" | undefined {
	if (!m.started || m.t < limit(m.answers)) return undefined;
	return !m.answers.land ? "land" : !m.answers.push ? "push" : undefined;
}

export const isDone = (m: Moment) => m.started && m.t >= END;

export function statusOf(step: Step, m: Moment): Status {
	if (!m.started || m.t < step.from) return "next";
	const waiting = waitingFor(m);
	if (waiting) {
		if (step.gate === waiting) return "waiting";
		if (step.from >= m.t) return "next";
	}
	if (m.answers.push === "no") {
		if (step.id === "push") return "denied";
		if (step.id === "pull") return "skipped";
	}
	return m.t >= step.to ? "done" : "running";
}

// ─── Chat ───────────────────────────────────────────────────────────────────

export type ChatItem =
	| { readonly kind: "you" | "trailcam"; readonly at: number; readonly text: string }
	/** A finished step, one line; a click opens it on the Work page. */
	| { readonly kind: "mark"; readonly at: number; readonly step: string; readonly text: string };

export function chatOf(m: Moment, prompt: string, extra: readonly ChatItem[]): ChatItem[] {
	const { answers } = m;
	const denied = answers.push === "no";
	const script: ChatItem[] = [
		{ kind: "you", at: 0, text: prompt },
		{ kind: "trailcam", at: 1, text: "I'll make the bug happen first, then fix it and test it." },
		{ kind: "mark", at: 5, step: "read", text: "Read 4 files" },
		{ kind: "mark", at: 11, step: "repro", text: "Made the bug happen" },
		{
			kind: "trailcam",
			at: 11,
			text: "Found it. Login sends people to the page they came from. If that page is `/login`, they go in a circle.",
		},
		{ kind: "mark", at: 18, step: "scout", text: "Scout checked the rest: 1 place to fix" },
	];
	if (answers.land) {
		script.push(
			{ kind: "you", at: 18.1, text: answers.land },
			{ kind: "trailcam", at: 18.2, text: "Thanks. I'll make that the fallback and add a test for the loop." },
			{ kind: "mark", at: 26, step: "fix", text: "Fixed the redirect in `src/auth/login.ts`" },
			{ kind: "mark", at: 34, step: "test", text: "13 login tests pass" },
			{ kind: "mark", at: 41, step: "review", text: "Reviewer found no problems" },
			{ kind: "trailcam", at: 41, text: "The fix is committed. It's ready to push." },
		);
	}
	if (denied) {
		script.push({
			kind: "trailcam",
			at: END,
			text: `Not pushed. The commit is on \`${BRANCH}\` on this machine, so nothing is lost. Tell me when you want the pull request.`,
		});
	} else if (answers.push) {
		script.push(
			{ kind: "mark", at: 44, step: "push", text: "Pushed the branch" },
			{ kind: "mark", at: END, step: "pull", text: `Opened pull request ${PULL}` },
			{
				kind: "trailcam",
				at: END,
				text: `Done. Pull request ${PULL} is open. People now land on \`${landing(answers)}\` instead of going in a circle, and a new test keeps it that way.`,
			},
		);
	}
	// The sort is stable, so what you typed during a wait follows what was already said.
	return [...script.filter(item => item.at <= m.t), ...extra].sort((a, b) => a.at - b.at);
}

// ─── The other pages ────────────────────────────────────────────────────────

/** A row of any page: pick it, open it. */
export interface Entry {
	readonly id: string;
	readonly title: string;
	readonly status?: Status;
	/** Short words at the right end. */
	readonly note?: string;
	readonly detail: readonly Detail[];
}

export interface Group {
	readonly title?: string;
	readonly entries: readonly Entry[];
	/** Said when there are no entries. */
	readonly empty?: string;
}

export function changes(m: Moment): { readonly path: string; readonly diff: string }[] {
	const out: { path: string; diff: string }[] = [];
	if (m.started && m.answers.land && m.t >= 21) out.push({ path: "src/auth/login.ts", diff: loginDiff(m.answers) });
	if (m.started && m.answers.land && m.t >= 25)
		out.push({ path: "test/auth/login.test.ts", diff: testDiff(m.answers) });
	return out;
}

export function counts(diff: string): { readonly added: number; readonly removed: number } {
	const lines = diff.split("\n");
	return {
		added: lines.filter(line => line.startsWith("+")).length,
		removed: lines.filter(line => line.startsWith("-")).length,
	};
}

export function helpers(m: Moment): Group[] {
	const { t, started } = m;
	const entries: Entry[] = [];
	if (started && t >= 11) {
		const done = t >= 18;
		entries.push({
			id: "scout",
			title: "Scout",
			status: done ? "done" : "running",
			note: done ? took(11, 18) : "searching",
			detail: [
				text("Asked to: find every place that reads the saved page."),
				output(
					done
						? "1 place: src/auth/login.ts, line 20.\nNothing else needs the fix."
						: "Searching src, 212 files so far",
				),
			],
		});
	}
	if (started && t >= 34) {
		const done = t >= APPROVAL_AT;
		entries.push({
			id: "reviewer",
			title: "Reviewer",
			status: done ? "done" : "running",
			note: done ? took(34, APPROVAL_AT) : "reading",
			detail: [
				text("Asked to: read the fix and try to prove it wrong."),
				output(
					done ? "No problems found.\nThe new test fails without the fix." : "Reading test/auth/login.test.ts",
				),
			],
		});
	}
	return [{ title: "On this job", entries, empty: "No helpers right now. They show up here when a job needs them." }];
}

export function memory(m: Moment): Group[] {
	const used: Entry[] = [
		{
			id: "shop",
			title: "The shop website",
			note: "landscape",
			detail: [
				text("Facts about this project."),
				output("Tests run with `bun test`.\nPull requests need one review.\nLogin lives in src/auth."),
			],
		},
		{
			id: "pr",
			title: "Open a pull request",
			note: "stroke",
			detail: [
				text("Steps for one job."),
				output(
					"1. Work on a branch\n2. Run the tests that cover the change\n3. Ask before pushing\n4. Say what changed in plain words",
				),
			],
		},
	];
	const learned: Entry[] =
		m.started && m.answers.land && m.t >= 34
			? [
					{
						id: "land",
						title: "Where people land after login",
						note: "new",
						detail: [
							text("Saved to: The shop website."),
							output(
								`Without a saved page, login goes to ${landing(m.answers)}.\nYou decided this during ${JOB.toLowerCase()}.`,
							),
						],
					},
				]
			: [];
	return [
		{ title: "Read for this job", entries: m.started && m.t >= 1 ? used : [], empty: "Nothing read yet." },
		{ title: "Learned on this job", entries: learned, empty: "Nothing new yet." },
	];
}

export const ITEM17_PAGES = ["Home", "Doors", "Jobs", "Install"] as const;

const door = (id: string, note: string, may: string, last: string): Entry => ({
	id,
	title: id,
	note,
	detail: [text(may), output(`Last used: ${last}`)],
});

export function item17(page: number, m: Moment): Group[] {
	const waiting = waitingFor(m) === "push";
	const decided = m.answers.push;
	if (page === 1) {
		return [
			{
				title: "Doors",
				entries: [
					door(
						"github",
						waiting ? "waiting" : "asks first",
						"Reads freely. Asks before it pushes or merges.",
						waiting || !decided ? "today, to read acme/shop" : "just now",
					),
					door("cloudflare", "asks first", "Reads freely. Asks before it changes a site.", "yesterday"),
					door("linear", "open", "Reads and updates issues.", "2 hours ago"),
					door("mail", "drafts only", "Reads mail and saves drafts. It can't send.", "this morning"),
					door("database", "closed", "Closed until you open it.", "last week"),
				],
			},
		];
	}
	if (page === 2) {
		return [
			{
				title: "Jobs",
				entries: [
					{
						id: "backup",
						title: "Nightly backup",
						status: "done",
						note: "next 02:00",
						detail: [output("Last run: 02:00, finished in 4 minutes.\n18 GB saved, restore test passed.")],
					},
					{
						id: "repos",
						title: "Repo check",
						status: "done",
						note: "next 06:30",
						detail: [output("Last run: 06:30, 14 repos, nothing to fix.")],
					},
					{
						id: "report",
						title: "Morning report",
						status: "done",
						note: "next 07:00",
						detail: [output("Last run: 07:00, sent to your inbox.")],
					},
					{
						id: "keys",
						title: "Key check",
						status: "next",
						note: "Sunday",
						detail: [output("Never run yet. It looks for keys that are about to expire.")],
					},
				],
			},
		];
	}
	if (page === 3) {
		return [
			{
				title: "Installed on this machine",
				entries: [
					{
						id: "gate",
						title: "Gate",
						status: "done",
						note: "working",
						detail: [output("Every request goes through it.")],
					},
					{
						id: "vault",
						title: "Vault",
						status: "done",
						note: "locked away",
						detail: [output("Keys stay inside. Trailcam never sees them.")],
					},
					{
						id: "phone",
						title: "Phone approvals",
						status: "next",
						note: "not set up",
						detail: [text("Answer approvals from your phone. Setup takes a script you run yourself.")],
					},
				],
			},
		];
	}
	const asks: Group = {
		title: "Waiting for you",
		entries: waiting
			? [
					{
						id: "push",
						title: `Push ${BRANCH}`,
						status: "waiting",
						note: "github",
						detail: [command(`git push origin ${BRANCH}`)],
					},
				]
			: [],
		empty: "Nothing.",
	};
	return [
		...(waiting ? [asks] : []),
		{
			entries: [
				{
					id: "running",
					title: "Item 17",
					status: "done",
					note: "running",
					detail: [output("Started 3 days ago. No errors since.")],
				},
				{ id: "doors", title: "Doors", note: "4 of 5 usable", detail: [text("Press → for the Doors page.")] },
				{
					id: "jobs",
					title: "Jobs",
					note: "4 set up",
					detail: [text("The next one is the nightly backup at 02:00.")],
				},
				{
					id: "window",
					title: "Approval window",
					note: decided === "job" ? "open, this job" : "closed",
					detail: [text("While it's open, requests like the one you allowed don't ask again.")],
				},
				{ id: "sas", title: "Sas Mode", note: "off", detail: [text("Only you can turn it on.")] },
			],
		},
		...(waiting ? [] : [asks]),
		{
			title: "Decided recently",
			entries: [
				...(decided
					? [
							{
								id: "decided",
								title: `Push ${BRANCH}`,
								status: decided === "no" ? "denied" : "done",
								note: decided === "no" ? "you said no" : "allowed",
								detail: [command(`git push origin ${BRANCH}`)],
							} as const,
						]
					: []),
				{
					id: "merge",
					title: "Merge #479",
					status: "done",
					note: "yesterday",
					detail: [command("gh pr merge 479")],
				},
				{
					id: "dns",
					title: "Change a DNS record",
					status: "denied",
					note: "Friday",
					detail: [text("You said no: wrong domain.")],
				},
			],
		},
	];
}

export const PAST: readonly Entry[] = [
	{
		id: "p1",
		title: "Speed up the photo page",
		status: "done",
		note: "yesterday",
		detail: [output("7 steps, 3 files, pull request #479 merged.")],
	},
	{
		id: "p2",
		title: "Update the price table",
		status: "done",
		note: "Friday",
		detail: [output("5 steps, 1 file, pull request #476 merged.")],
	},
];

// ─── The waiting bar ────────────────────────────────────────────────────────

export interface Ask {
	readonly kind: string;
	readonly title: string;
	readonly body: string;
	readonly code?: string;
	readonly options: readonly string[];
	readonly reply: string;
}

export function askOf(m: Moment): Ask | undefined {
	const waiting = waitingFor(m);
	if (waiting === "land")
		return {
			kind: "question",
			title: "Where should people land?",
			body: "This is for when the saved page is the login page itself.",
			options: ["Their dashboard", "The home page"],
			reply: "Or type your own answer here",
		};
	if (waiting === "push")
		return {
			kind: "approval",
			title: "Push this branch to GitHub?",
			code: `git push origin ${BRANCH}`,
			body: "2 files, tests pass. Goes through Item 17.",
			options: ["Allow once", "Allow for this job", "Don't push"],
			reply: "",
		};
	return undefined;
}
