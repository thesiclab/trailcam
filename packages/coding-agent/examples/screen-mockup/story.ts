/**
 * Everything the mockup shows is made up and lives here: five jobs, their steps, what they ask,
 * the files they change, the Item 17 page and the memory pages. Nothing is read from this machine.
 */

/** One line of a diff: its sign, its line number and its text. */
export type DiffLine = readonly [sign: "+" | "-" | " ", line: number, text: string];

export interface FileChange {
	readonly path: string;
	readonly lines: readonly DiffLine[];
}

export interface StepSpec {
	/** What the step is called once it is on the trail. */
	readonly name: string;
	/** What the station says while it runs. */
	readonly doing: string;
	/** What came out of it, in a few words. */
	readonly result: string;
	readonly ms: number;
	readonly command?: string;
	readonly output?: readonly string[];
	/** Files this step changed; `answer` is the letter picked for the job's question. */
	readonly files?: (answer: string) => readonly FileChange[];
}

export interface AskSpec {
	readonly kind: "question" | "approval";
	readonly title: string;
	readonly detail: string;
	readonly options: readonly { readonly key: string; readonly label: string; readonly said: string }[];
}

/** One beat of a job. Beats run in order; an `ask` holds the job until it is answered. */
export type Beat =
	| { readonly do: "you"; readonly text: string }
	| { readonly do: "say"; readonly text: string | ((answer: string, approved: boolean) => string) }
	| { readonly do: "recall"; readonly page: string; readonly text: string }
	| { readonly do: "save"; readonly page: string; readonly text: string }
	| { readonly do: "ask"; readonly ask: AskSpec }
	| { readonly do: "step"; readonly step: number };

export interface HelperSpec {
	readonly name: string;
	readonly task: string;
	/** The step the helper works in. */
	readonly step: number;
	readonly lines: readonly string[];
	readonly result: string;
}

export interface JobSpec {
	readonly title: string;
	/** The name in the camera strip. */
	readonly short: string;
	readonly place: string;
	readonly steps: readonly StepSpec[];
	readonly beats: readonly Beat[];
	readonly helpers: readonly HelperSpec[];
	/** How far the job is when the station opens: a number of beats, or all of them. */
	readonly startsAt: number | "done";
	/** Minutes before the station opened that the job began. */
	readonly began: number;
	/** The one line a finished job leaves on the station. */
	readonly outcome: (approved: boolean) => string;
	/** A job that sleeps until its time. */
	readonly wakes?: string;
}

const sessionFix = (answer: string): FileChange[] =>
	answer === "B"
		? [
				{
					path: "src/auth/session.ts",
					lines: [
						[" ", 38, "export async function requireSession(req: Request) {"],
						[" ", 39, "\tconst session = await readSession(req);"],
						[" ", 40, "\tif (session && !session.expired) return session;"],
						["-", 41, "\tconst fresh = await refreshSession(session);"],
						["+", 41, "\tconst fresh = session && (await refreshSession(session));"],
						[" ", 42, '\tif (!fresh) throw redirect("/login");'],
						[" ", 43, "\treturn fresh;"],
						[" ", 44, "}"],
					],
				},
			]
		: [
				{
					path: "src/auth/session.ts",
					lines: [
						[" ", 38, "export async function requireSession(req: Request) {"],
						[" ", 39, "\tconst session = await readSession(req);"],
						[" ", 40, "\tif (session && !session.expired) return session;"],
						["-", 41, "\tconst fresh = await refreshSession(session);"],
						["-", 42, '\tif (!fresh) throw redirect("/login");'],
						["+", 41, "\tconst fresh = session && (await refreshSession(session));"],
						["+", 42, "\tif (!fresh) throw redirect(loginUrl(req));"],
						[" ", 43, "\treturn fresh;"],
						[" ", 44, "}"],
						["+", 45, ""],
						["+", 46, "/** The login page, carrying the page to come back to. */"],
						["+", 47, "function loginUrl(req: Request) {"],
						["+", 48, "\tconst { pathname, search } = new URL(req.url);"],
						["+", 49, '\treturn "/login?next=" + encodeURIComponent(pathname + search);'],
						["+", 50, "}"],
					],
				},
				{
					path: "src/routes/login.ts",
					lines: [
						[" ", 22, "\tconst session = await signIn(form);"],
						[" ", 23, "\tif (!session) return retry(form);"],
						["-", 24, '\treturn redirect("/", { session });'],
						["+", 24, '\treturn redirect(ownPath(url.searchParams.get("next")), { session });'],
						[" ", 25, "}"],
					],
				},
			];

const sessionTest = (answer: string): FileChange[] => [
	{
		path: "test/auth/session.test.ts",
		lines: [
			[" ", 61, "});"],
			["+", 62, ""],
			[
				"+",
				63,
				answer === "B"
					? 'test("an expired session goes to the login page once", async () => {'
					: 'test("an expired session comes back to the same page", async () => {',
			],
			["+", 64, '\tconst res = await visit("/orders?page=3", { session: expired });'],
			[
				"+",
				65,
				answer === "B"
					? '\texpect(res.location).toBe("/login");'
					: '\texpect(res.location).toBe("/login?next=%2Forders%3Fpage%3D3");',
			],
			["+", 66, "\texpect(res.redirects).toBe(1);"],
			["+", 67, "});"],
		],
	},
];

const LOGIN: JobSpec = {
	title: "Fix the login bug",
	short: "Login bug",
	place: "storefront",
	began: 0,
	startsAt: 1,
	helpers: [
		{
			name: "Fresh eyes",
			task: "Read the change as if someone else wrote it",
			step: 5,
			lines: [
				"Reading src/auth/session.ts",
				"Checking that next= only takes our own paths",
				"Trying it with no session at all",
			],
			result: "No problems found",
		},
	],
	outcome: approved => (approved ? "Pull request #219 is open" : "Fixed on its branch, no pull request"),
	steps: [
		{
			name: "Read the bug report",
			doing: "Reading the bug report",
			result: "issue #218, 3 comments",
			ms: 2600,
			command: "gh issue view 218 --comments",
			output: [
				"Login loops after a session runs out  #218",
				"Leave the shop open over lunch, click Orders, and you",
				"land on the login page again and again.",
				"",
				"ana: same here, only after about half an hour",
				"tom: clearing cookies helps, so it is the old session",
			],
		},
		{
			name: "Find the cause",
			doing: "Finding the cause",
			result: "src/auth/session.ts:41",
			ms: 3400,
			command: 'rg -n "refreshSession" src',
			output: [
				"src/auth/session.ts:41:  const fresh = await refreshSession(session);",
				"src/auth/refresh.ts:9:export async function refreshSession(old: Session) {",
				'src/auth/refresh.ts:12:  if (!old.id) throw redirect("/login");',
			],
		},
		{
			name: "Fix the redirect",
			doing: "Fixing the redirect",
			result: "session.ts and login.ts",
			ms: 4200,
			files: sessionFix,
		},
		{
			name: "Add a test for it",
			doing: "Adding a test for it",
			result: "1 new test",
			ms: 3200,
			files: sessionTest,
		},
		{
			name: "Run the tests",
			doing: "Running the tests",
			result: "42 passed",
			ms: 5200,
			command: "bun test test/auth",
			output: [
				"test/auth/refresh.test.ts    11 pass",
				"test/auth/login.test.ts      19 pass",
				"test/auth/session.test.ts    12 pass",
				"",
				"42 pass, 0 fail  [1.84s]",
			],
		},
		{
			name: "Have a helper check it",
			doing: "A helper is checking it",
			result: "no problems found",
			ms: 4800,
		},
		{
			name: "Open the pull request",
			doing: "Opening the pull request",
			result: "#219",
			ms: 2400,
			command: 'gh pr create --title "Stop the login loop" --base main',
			output: ["Pushed fix/login-loop", "https://github.com/thesiclab/storefront/pull/219"],
		},
	],
	beats: [
		{
			do: "you",
			text: "People get thrown back to the login page over and over after their session runs out. Issue 218. Please fix it and open a pull request.",
		},
		{ do: "say", text: "I'll read the report first, then find where the loop starts." },
		{ do: "step", step: 0 },
		{ do: "recall", page: "landscape:storefront", text: "Sessions last 30 minutes" },
		{ do: "step", step: 1 },
		{
			do: "say",
			text: "Found it. When the old session is gone we still try to refresh it, and that sends people to the login page again. One choice is yours before I change it.",
		},
		{
			do: "ask",
			ask: {
				kind: "question",
				title: "After people sign in again, where should they land?",
				detail: "Today they always land on the start page and lose their place.",
				options: [
					{ key: "A", label: "Back on the page they were on", said: "Back on the page they were on" },
					{ key: "B", label: "Always on the start page", said: "Always on the start page" },
				],
			},
		},
		{ do: "step", step: 2 },
		{ do: "step", step: 3 },
		{ do: "step", step: 4 },
		{ do: "step", step: 5 },
		{
			do: "say",
			text: "The loop is gone, the tests pass and a helper found nothing wrong. Opening the pull request needs your OK.",
		},
		{
			do: "ask",
			ask: {
				kind: "approval",
				title: "Open a pull request on thesiclab/storefront?",
				detail: "“Stop the login loop” into main, through the GitHub door",
				options: [
					{ key: "A", label: "Approve", said: "Approved" },
					{ key: "D", label: "Deny", said: "Denied" },
				],
			},
		},
		{ do: "step", step: 6 },
		{
			do: "say",
			text: (answer, approved) =>
				approved
					? `Pull request #219 is open. ${answer === "B" ? "People see the login page once, then the start page." : "People now sign in once and land back where they were."}`
					: "Understood, I did not open it. The fix is on the branch fix/login-loop if you want it later.",
		},
		{ do: "save", page: "month:2026-12", text: "Login loop fixed, cause was session.ts:41" },
	],
};

const DOCS: JobSpec = {
	title: "Move the docs to Astro 6",
	short: "Docs",
	place: "docs-site",
	began: 14,
	startsAt: 6,
	outcome: () => "On the preview site, 214 pages",
	helpers: [
		{
			name: "Link checker",
			task: "Follow every link on the new pages",
			step: 2,
			lines: ["guides/ 61 of 61 fine", "reference/ 88 of 104", "blog/ 12 old addresses found"],
			result: "12 old blog links to decide on",
		},
		{
			name: "Picture sizes",
			task: "Shrink pictures wider than 1600 pixels",
			step: 2,
			lines: ["9 of 31 done", "18 of 31 done", "27 of 31 done"],
			result: "31 pictures, 18 MB smaller",
		},
	],
	steps: [
		{
			name: "Read the old site",
			doing: "Reading the old site",
			result: "214 pages",
			ms: 1000,
			command: "fd -e md -e mdx . src/content | wc -l",
			output: ["214"],
		},
		{
			name: "Move the settings",
			doing: "Moving the settings",
			result: "astro.config.ts",
			ms: 1000,
			files: () => [
				{
					path: "astro.config.ts",
					lines: [
						[" ", 7, "export default defineConfig({"],
						["-", 8, "\texperimental: { contentLayer: true },"],
						["+", 8, '\tcontent: { loader: glob({ base: "src/content" }) },'],
						[" ", 9, '\tsite: "https://docs.example.com",'],
					],
				},
			],
		},
		{
			name: "Rebuild every page",
			doing: "Rebuilding 214 pages",
			result: "214 pages in 48 s",
			ms: 21000,
			command: "bun run build",
			output: [
				"src/content/start        18 pages",
				"src/content/guides       61 pages",
				"src/content/reference   104 pages",
				"src/content/blog         31 pages",
				"214 pages built",
			],
		},
		{
			name: "Mend the old links",
			doing: "Mending the old links",
			result: "12 links",
			ms: 5000,
			command: "bun scripts/links.ts --fix",
			output: ["12 old blog addresses handled", "0 broken links left"],
		},
		{
			name: "Put it on the preview site",
			doing: "Putting it on the preview site",
			result: "preview is up",
			ms: 5000,
			command: "bun run preview:push",
			output: ["Uploaded 214 pages", "Preview is up"],
		},
	],
	beats: [
		{ do: "you", text: "Move the docs site to Astro 6. Keep every address working and show me a preview." },
		{ do: "step", step: 0 },
		{ do: "recall", page: "landscape:docs-site", text: "Addresses must never change" },
		{ do: "step", step: 1 },
		{
			do: "say",
			text: "The settings are moved. I'm rebuilding every page while two helpers check links and pictures.",
		},
		{ do: "say", text: "The first pages look the same as before." },
		{ do: "step", step: 2 },
		{
			do: "ask",
			ask: {
				kind: "question",
				title: "What should happen to 12 old blog links?",
				detail: "They point to posts that were removed last year.",
				options: [
					{ key: "A", label: "Send them to the blog page", said: "Send them to the blog page" },
					{ key: "B", label: "Let them say “not found”", said: "Let them say “not found”" },
				],
			},
		},
		{ do: "step", step: 3 },
		{ do: "step", step: 4 },
		{ do: "say", text: "The new docs are on the preview site. All 214 pages are there and no link is broken." },
	],
};

const IMPORT: JobSpec = {
	title: "Import the supplier prices",
	short: "Prices",
	place: "price-import",
	began: 1180,
	startsAt: "done",
	wakes: "02:00",
	helpers: [],
	outcome: () => "Last night: 1,204 prices, 3 skipped",
	steps: [
		{
			name: "Fetch the price list",
			doing: "Fetching the price list",
			result: "1,207 rows",
			ms: 1000,
			command: "item17-door supplier GET /prices.csv",
			output: ["1207 rows"],
		},
		{
			name: "Import the prices",
			doing: "Importing the prices",
			result: "1,204 imported, 3 skipped",
			ms: 1000,
			command: "bun scripts/import-prices.ts prices.csv",
			output: ["1204 imported", "3 skipped: no product with that number"],
		},
	],
	beats: [
		{
			do: "you",
			text: "Every night at 2, import the supplier's price list. Tell me only if more than 20 rows fail.",
		},
		{ do: "step", step: 0 },
		{ do: "step", step: 1 },
		{
			do: "say",
			text: "1,204 prices are in. Three rows had no matching product, so I skipped them. I'll run again at 02:00.",
		},
	],
};

const BACKUPS: JobSpec = {
	title: "Check last night's backups",
	short: "Backups",
	place: "homelab",
	began: 38,
	startsAt: "done",
	helpers: [],
	outcome: () => "All 14 restored cleanly",
	steps: [
		{
			name: "List the backups",
			doing: "Listing the backups",
			result: "14 from last night",
			ms: 1000,
			command: "restic snapshots --latest 1",
			output: ["14 snapshots, newest 03:12"],
		},
		{
			name: "Restore each one to a scratch disk",
			doing: "Restoring them",
			result: "14 of 14",
			ms: 1000,
			command: "scripts/restore-check.sh --all",
			output: ["14 of 14 restored, every checksum matches"],
		},
	],
	beats: [
		{ do: "you", text: "Can we really restore last night's backups? Try all of them." },
		{ do: "step", step: 0 },
		{ do: "step", step: 1 },
		{
			do: "say",
			text: "Yes. I restored all 14 to a scratch disk and every checksum matches. The scratch disk is empty again.",
		},
	],
};

const CRASH: JobSpec = {
	title: "Stop the crash on empty carts",
	short: "Empty cart",
	place: "storefront",
	began: 96,
	startsAt: "done",
	helpers: [],
	outcome: () => "Pull request #216 is merged",
	steps: [
		{
			name: "Make it crash",
			doing: "Making it crash",
			result: "cart.ts:88",
			ms: 1000,
			command: "bun test test/cart -t empty",
			output: ["TypeError: undefined is not an object (cart.items[0].price)"],
		},
		{
			name: "Fix the total",
			doing: "Fixing the total",
			result: "1 file",
			ms: 1000,
			files: () => [
				{
					path: "src/cart/total.ts",
					lines: [
						[" ", 87, "export function currency(cart: Cart) {"],
						["-", 88, "\treturn cart.items[0].price.currency;"],
						["+", 88, "\treturn cart.items[0]?.price.currency ?? cart.shop.currency;"],
						[" ", 89, "}"],
					],
				},
			],
		},
	],
	beats: [
		{ do: "you", text: "The cart page crashes when the cart is empty. Fix it." },
		{ do: "step", step: 0 },
		{ do: "step", step: 1 },
		{
			do: "say",
			text: "An empty cart now shows the shop's own currency instead of crashing. Pull request #216 is merged.",
		},
	],
};

export const JOBS: readonly JobSpec[] = [LOGIN, DOCS, IMPORT, BACKUPS, CRASH];

/** A job typed in at the station. */
export function newJob(text: string): JobSpec {
	return {
		title: text,
		short: text.split(/\s+/).slice(0, 2).join(" "),
		place: "storefront",
		began: 0,
		startsAt: 1,
		helpers: [],
		outcome: () => "Finished",
		steps: [
			{ name: "Look around", doing: "Looking around", result: "12 files read", ms: 5000 },
			{ name: "Do the work", doing: "Doing the work", result: "done", ms: 7000 },
			{ name: "Check it", doing: "Checking it", result: "checks pass", ms: 5000 },
		],
		beats: [
			{ do: "you", text },
			{ do: "say", text: "On it. I'll light up here if I need you." },
			{ do: "step", step: 0 },
			{ do: "step", step: 1 },
			{ do: "step", step: 2 },
			{ do: "say", text: "Done. (This is a mockup, so nothing really happened.)" },
		],
	};
}

export interface Door {
	readonly name: string;
	readonly as: string;
	readonly can: string;
	/** `free` works now, `window` needs the approval window, `touch` asks every time. */
	readonly tier: "free" | "window" | "touch";
}

export const DOORS: readonly Door[] = [
	{ name: "GitHub, read", as: "trailcam-agent", can: "issues, code, pull requests", tier: "free" },
	{ name: "GitHub, write", as: "trailcam-agent", can: "open pull requests, comment", tier: "touch" },
	{ name: "Cloudflare", as: "docs-preview", can: "push to the preview site", tier: "window" },
	{ name: "Supplier", as: "price-import", can: "read the price list", tier: "free" },
	{ name: "Mail", as: "shop inbox", can: "read, never send", tier: "window" },
];

export interface TimedJob {
	readonly name: string;
	readonly last: string;
	readonly next: string;
	readonly ok: boolean;
}

export const TIMED: readonly TimedJob[] = [
	{ name: "price-import", last: "1,204 prices", next: "02:00", ok: true },
	{ name: "backup-check", last: "14 of 14", next: "06:00", ok: true },
	{ name: "cert-watch", last: "all good for 61 days", next: "22:00", ok: true },
	{ name: "crash-digest", last: "stopped, mail door was shut", next: "07:30", ok: false },
];

export interface Decision {
	readonly what: string;
	readonly who: string;
	readonly at: string;
	readonly yes: boolean;
}

export const DECIDED: readonly Decision[] = [
	{ what: "Merge pull request #216", who: "Empty cart", at: "20:08", yes: true },
	{ what: "Open the approval window", who: "you", at: "18:40", yes: true },
	{ what: "Send mail to a customer", who: "crash-digest", at: "07:31", yes: false },
];

export interface MemoryPage {
	readonly id: string;
	readonly kind: string;
	readonly title: string;
	readonly lines: readonly string[];
}

export const MEMORY: readonly MemoryPage[] = [
	{
		id: "landscape:storefront",
		kind: "Landscape",
		title: "storefront",
		lines: [
			"The shop. Bun, TypeScript, one Postgres database.",
			"",
			"- Sessions last 30 minutes. The refresh is in src/auth/session.ts.",
			"- Tests: bun test. The auth tests take about 2 seconds.",
			"- main is protected. Every change goes through a pull request.",
			"",
			"Strokes: open-a-pull-request, release-the-shop",
			"Brushes: github",
		],
	},
	{
		id: "landscape:docs-site",
		kind: "Landscape",
		title: "docs-site",
		lines: [
			"The public docs. 214 pages, built with Astro.",
			"",
			"- Addresses must never change. People link to them.",
			"- Show a preview before anything goes live.",
		],
	},
	{
		id: "stroke:open-a-pull-request",
		kind: "Stroke",
		title: "open-a-pull-request",
		lines: [
			"1. Run the tests that cover the change.",
			"2. Have a helper read the diff.",
			"3. Ask for the OK, then open it through the GitHub door.",
			"4. Say what changed in two sentences.",
		],
	},
	{
		id: "brush:github",
		kind: "Brush",
		title: "github",
		lines: ["Reads are free. Writing asks every time.", "The key stays in Item 17. The agent never sees it."],
	},
	{
		id: "month:2026-12",
		kind: "Sketchbook",
		title: "December 2026",
		lines: [
			"Dec 28  Docs: started the move to Astro 6.",
			"Dec 28  Shop: empty carts no longer crash, #216 merged.",
			"Dec 27  Backups: moved the restore check to 06:00.",
		],
	},
	{
		id: "portrait",
		kind: "Portrait",
		title: "Who I am",
		lines: ["Direct and friendly. Plain words, short answers.", "I say what I checked and what I did not."],
	},
];
