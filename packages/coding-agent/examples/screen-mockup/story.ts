/** The made-up jobs the mockup plays, and every call of each of their steps. */
import type { Call, FileChange, Helper, Job, JobSpec, Section, Step } from "./job";

const text = (body: string): Section => ({ kind: "text", text: body });
export const facts = (...rows: (readonly [string, string])[]): Section => ({ kind: "facts", rows });

type More = Pick<Call, "weight" | "fails">;
const call = (tool: string, what: string, output: readonly string[], more: More = {}): Call => ({
	tool,
	what,
	output,
	...more,
});
const run = (what: string, output: readonly string[], more?: More): Call => call("Run", what, output, more);
const read = (what: string, output: readonly string[], more?: More): Call => call("Read", what, output, more);
const search = (what: string, output: readonly string[], more?: More): Call => call("Search", what, output, more);
const edit = (file: FileChange, more: More = {}): Call => ({ tool: "Edit", what: file.path, file, ...more });
/** The call that holds a step until the user has answered its question. */
const asked = (job: Job, what: string): Call =>
	call("Ask", what, [`You answered: ${job.answer ?? ""}`], { weight: 0.2 });

const step = (
	name: string,
	title: string,
	doing: string,
	calls: Step["calls"],
	more: Partial<Omit<Step, "calls">> = {},
): Step => ({ name, title, doing, calls, shape: "pine", ms: 3000, size: 0.6, ...more });

// ─── Login bug ──────────────────────────────────────────────────────────────

/** Where sign-in sends people when a link is not safe: the option, a typed path, or the dashboard. */
function landing(job: Job): string {
	if (job.option) return job.option.value;
	return job.answer && /^\/[\w/-]*$/.test(job.answer) ? job.answer : "/dashboard";
}

const LOGIN_HELPERS: readonly Helper[] = [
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

const LOGIN_TEST = "test/auth/login.test.ts";

/** The test that shows the bug, written before anyone was asked where people should land. */
const FIRST_TEST: FileChange = {
	path: LOGIN_TEST,
	hunks: [
		{
			oldStart: 58,
			newStart: 58,
			lines: [
				" ",
				'+test("an old link to the login page signs in once", async () => {',
				'+\tconst reply = await signInFrom("/login?next=/login");',
				'+\texpect(reply.headers.get("location")).toBe("/dashboard");',
				"+});",
			],
		},
	],
};

/** What the fix adds to that test: the user's landing page and two more links. */
function moreTests(job: Job): FileChange {
	const lands = (path: string): string => `\texpect(reply.headers.get("location")).toBe("${path}");`;
	const page = landing(job);
	return {
		path: LOGIN_TEST,
		hunks: [
			{
				oldStart: 60,
				newStart: 60,
				lines: [
					' \tconst reply = await signInFrom("/login?next=/login");',
					...(page === "/dashboard" ? [` ${lands(page)}`] : [`-${lands("/dashboard")}`, `+${lands(page)}`]),
					" });",
					"+",
					'+test("a link to another website is ignored", async () => {',
					'+\tconst reply = await signInFrom("/login?next=https://evil.example/pay");',
					`+${lands(page)}`,
					"+});",
					"+",
					'+test("a link inside the shop still works", async () => {',
					'+\tconst reply = await signInFrom("/login?next=/orders?page=2");',
					`+${lands("/orders?page=2")}`,
					"+});",
				],
			},
		],
	};
}

const loginFiles = (job: Job): readonly FileChange[] => {
	const fallback = landing(job);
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
			path: LOGIN_TEST,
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
	];
};

const LOGIN_FIX = 5;
const LOGIN_PUSH = 7;

const LOGIN: JobSpec = {
	name: "Login bug",
	project: "shop-web",
	branch: job => (job.progress(LOGIN_FIX) > 0 ? "fix/login-redirect" : "main"),
	where: job => {
		if (job.progress(LOGIN_FIX) === 0) return "main, not committed";
		return `fix/login-redirect, ${job.status[LOGIN_PUSH] === "done" ? "pushed" : "only on this machine"}`;
	},
	outcome: job =>
		job.status[LOGIN_PUSH] === "denied" ? "Fixed on its branch, not pushed" : "Pull request #482 is open",
	memory: ["shop-web", "Open a PR"],
	helpers: LOGIN_HELPERS,
	already: {
		said: "Signing in from an old link sends people back to the login page. Fix it and open a pull request.",
		beats: 0,
	},
	steps: [
		step(
			"Recall",
			"Recall what I know about shop-web",
			"reading 2 memory pages",
			() => [
				read("memory: shop-web", [
					"Sign-in lives in src/auth. Sessions last 30 days.",
					"Tests run with bun test.",
					"Old newsletter links still carry ?next=.",
				]),
				read("memory: Open a PR", ["Branch, tests, push, then gh pr create."]),
			],
			{ shape: "cabin", ms: 1500, size: 0.5 },
		),
		step(
			"Read",
			"Find where sign-in sends people",
			"searching src/auth",
			() => [
				search("redirect( in src/auth", [
					"login.ts:34        return redirect(303, next);",
					"logout.ts:12       return redirect(303, FALLBACK);",
					"magic-link.ts:41   return redirect(303, checked.path);",
				]),
				read("src/auth/login.ts:31-34", [
					"31  const session = await signIn(email, password);",
					'32  if (!session) return fail(401, "Wrong email or password");',
					'33  const next = url.searchParams.get("next") ?? "/";',
					"34  return redirect(303, next);",
				]),
				read("src/auth/magic-link.ts:38-41", [
					"38  const checked = checkPath(link.next);",
					'39  if (!checked.ok) return fail(400, "Bad link");',
					"40",
					"41  return redirect(303, checked.path);",
				]),
				run("git log --oneline -2 -- src/auth/login.ts", [
					"a91c04e Keep people on the page they came from",
					"5d20b7f Move sign-in to its own file",
				]),
			],
			{ shape: "birch", ms: 4400 },
		),
		step(
			"Reproduce",
			"Reproduce the bug with a test",
			"bun test test/auth/login.test.ts",
			() => [
				read("test/auth/login.test.ts:50-53", [
					'50  test("refuses a wrong password", async () => {',
					'51    const reply = await signIn("test@shop.example", "wrong");',
					"52    expect(reply.status).toBe(401);",
					"53  });",
				]),
				edit(FIRST_TEST),
				run(
					"bun test test/auth/login.test.ts",
					[
						"✓ signs in with the right password",
						"✓ refuses a wrong password",
						"✗ an old link to the login page signs in once",
						"",
						'  expected location "/dashboard"',
						'  received location "/login"',
						"",
						"2 pass, 1 fail",
					],
					{ fails: true, weight: 1.6 },
				),
			],
			{
				ms: 5200,
				size: 0.75,
				fails: "bug shown",
				files: () => [FIRST_TEST],
				note: () => [text("The new test fails on purpose: it shows the bug.")],
			},
		),
		step(
			"Helpers",
			"Send two helpers",
			"starting Scout and Checker",
			() => LOGIN_HELPERS.map(helper => call("Start", helper.name, [helper.task])),
			{
				shape: "tent",
				ms: 1300,
				size: 0.5,
				sendsHelpers: true,
				note: () => [text("They work in the background while I carry on. Open **Helpers** to follow them.")],
			},
		),
		step(
			"Ask",
			"Ask where blocked links should land",
			"waiting for your answer",
			job => [asked(job, "Where should people land when a link is not safe to follow?")],
			{
				shape: "sign",
				ms: 300,
				size: 0.5,
				note: () => [
					text("A link can name a page that sign-in must not follow. Those people still have to land somewhere."),
				],
			},
		),
		step(
			"Fix",
			"Fix the redirect after sign-in",
			"editing src/auth",
			job => {
				const [next, login] = loginFiles(job);
				return [
					run("git switch -c fix/login-redirect", ["Switched to a new branch 'fix/login-redirect'"], {
						weight: 0.5,
					}),
					edit(next!, { weight: 1.4 }),
					edit(login!, { weight: 1.2 }),
					edit(moreTests(job), { weight: 1.2 }),
					run("bun run check:types", ["0 errors in 212 files"]),
				];
			},
			{ shape: "pines", ms: 8200, size: 1, files: loginFiles },
		),
		step(
			"Test",
			"Run the sign-in tests again",
			"bun test test/auth",
			() => [
				run(
					"bun test test/auth",
					[
						"✓ login.test.ts        9 tests",
						"✓ logout.test.ts       4 tests",
						"✓ magic-link.test.ts   6 tests",
						"✓ session.test.ts      5 tests",
						"",
						"24 pass, 0 fail",
					],
					{ weight: 2 },
				),
				run("git add src test && git diff --cached --stat", [
					"src/auth/login.ts         4 ++--",
					"src/auth/next.ts          8 ++++++++",
					"test/auth/login.test.ts  14 ++++++++++++++",
				]),
				run('git commit -m "Fix the redirect after sign-in"', [
					"[fix/login-redirect 4c1e9a2] Fix the redirect after sign-in",
					" 3 files changed, 24 insertions(+), 2 deletions(-)",
				]),
			],
			{ ms: 5000, size: 0.85 },
		),
		step(
			"Push",
			"Push the branch to GitHub",
			"git push -u origin fix/login-redirect",
			() => [
				run("git push -u origin fix/login-redirect", [
					"To github.com:acme/shop-web.git",
					" * [new branch]  fix/login-redirect -> fix/login-redirect",
				]),
				run("git status -sb", ["## fix/login-redirect...origin/fix/login-redirect"]),
			],
			{
				shape: "gate",
				ms: 2400,
				size: 0.5,
				note: () => [
					facts(
						["Door", "GitHub, as trailcam-bot"],
						["Rule", "a push needs an open approval window and your yes"],
						["Branch", "fix/login-redirect, 1 commit"],
					),
				],
			},
		),
		step(
			"Open PR",
			"Open the pull request",
			"gh pr create",
			job => [
				call("Write", "pr.md", [
					`Old links sign people in once and land on ${landing(job)}.`,
					"Links to other websites are ignored.",
				]),
				run('gh pr create --title "Fix the redirect after sign-in" --body-file pr.md', [
					"Creating pull request for fix/login-redirect into main",
					"https://github.com/acme/shop-web/pull/482",
				]),
				run("gh pr view 482 --json state,mergeable", ['{"state":"OPEN","mergeable":"MERGEABLE"}']),
			],
			{ shape: "flag", ms: 3300 },
		),
	],
	beats: [
		{ kind: "step", index: 0 },
		{ kind: "step", index: 1 },
		{ kind: "step", index: 2 },
		{
			kind: "say",
			text:
				"I can reproduce it. An old link ends in `?next=/login`, and sign-in follows that blindly, so people land on the login page again.\n\n" +
				"The same line would also send someone to **another website** if a link said so. I'll close both in one change.",
		},
		{ kind: "step", index: 3 },
		{
			kind: "ask",
			index: 4,
			ask: {
				kind: "question",
				title: "Where should people land when a link is not safe to follow?",
				options: [
					{ label: "The dashboard", why: "/dashboard, where a normal sign-in goes today", value: "/dashboard" },
					{ label: "The home page", why: "/, safe, but one more click for everyone", value: "/" },
				],
			},
		},
		{ kind: "step", index: 4 },
		{ kind: "step", index: 5 },
		{
			kind: "say",
			text: job =>
				`Fixed in \`src/auth/next.ts\`. Sign-in now only follows links inside the shop, and everything else lands on \`${landing(job)}\`. Running the tests before I push.`,
		},
		{ kind: "step", index: 6 },
		{
			kind: "ask",
			index: LOGIN_PUSH,
			ask: {
				kind: "approval",
				title: "Push fix/login-redirect to GitHub?",
				command: "git push -u origin fix/login-redirect",
				detail: "1 commit, 3 files, through the GitHub door as trailcam-bot.",
				door: "GitHub",
				record: "git push to shop-web",
				denied:
					"I did not push. The fix is committed on `fix/login-redirect` on this machine, and nothing left it.\n\nWrite **push it** when you want me to ask again.",
			},
		},
		{ kind: "step", index: LOGIN_PUSH },
		{ kind: "step", index: 8 },
		{
			kind: "say",
			text: job =>
				"The login bug is fixed and the pull request is open: **#482, Fix the redirect after sign-in**.\n\n" +
				`- Old links now sign people in once and take them to \`${landing(job)}\`.\n` +
				"- Links to other websites are ignored.\n" +
				"- 24 sign-in tests pass, 3 of them new.\n\n" +
				"#482 is ready for review.",
		},
	],
};

// ─── Docs ───────────────────────────────────────────────────────────────────

const DOCS_PUBLISH = 4;

const ASTRO: FileChange = {
	path: "astro.config.ts",
	hunks: [
		{
			oldStart: 7,
			newStart: 7,
			lines: [
				" export default defineConfig({",
				"-\texperimental: { contentLayer: true },",
				'+\tcontent: { loader: glob({ base: "src/content" }) },',
				' \tsite: "https://docs.shop.example",',
			],
		},
	],
};

const DOCS: JobSpec = {
	name: "Docs",
	project: "docs-site",
	branch: () => "astro-6",
	where: job => (job.status[DOCS_PUBLISH] === "done" ? "astro-6, live" : "astro-6, on the preview site"),
	outcome: job =>
		job.status[DOCS_PUBLISH] === "denied" ? "Ready on the preview site, not published" : "Live, 214 pages",
	memory: ["docs-site"],
	helpers: [
		{
			name: "Links",
			task: "Follow every link on the new pages",
			ms: 9000,
			log: ["guides: 61 of 61 fine", "reference: 104 of 104 fine", "blog: 12 old addresses found"],
			result: "12 links go to blog posts that were removed last year.",
		},
	],
	already: {
		said: "Move the docs site to Astro 6. Keep every address working.",
		beats: 5,
	},
	steps: [
		step(
			"Read",
			"Read the old site",
			"counting pages",
			() => [run("fd -e md -e mdx . src/content | wc -l", ["214"]), read("astro.config.ts", ["19 lines"])],
			{ shape: "birch" },
		),
		step(
			"Settings",
			"Move the settings",
			"editing astro.config.ts",
			() => [run("bun add astro@6", ["installed astro"]), edit(ASTRO), run("bun astro check", ["0 errors"])],
			{ size: 0.5, sendsHelpers: true, files: () => [ASTRO] },
		),
		step(
			"Build",
			"Build every page",
			"bun run build",
			() => [
				run(
					"bun run build",
					[
						"start        18 pages",
						"guides       61 pages",
						"reference   104 pages",
						"blog         31 pages",
						"",
						"214 pages built",
					],
					{ weight: 9 },
				),
				run("bun scripts/compare.ts old new", ["214 of 214 addresses are the same"]),
			],
			{ shape: "pines", ms: 48000, size: 1 },
		),
		step(
			"Old links",
			"Mend the old links",
			"bun scripts/links.ts --fix",
			job => [
				asked(job, "What should happen to the 12 old blog links?"),
				run("bun scripts/links.ts --fix", ["12 old blog addresses handled"]),
				run("bun scripts/links.ts --check", ["0 broken links left"]),
			],
			{ ms: 5000 },
		),
		step(
			"Publish",
			"Publish the new docs",
			"bun run deploy",
			() => [
				run("bun run deploy", ["214 pages uploaded", "https://docs.shop.example is live"], { weight: 2 }),
				run("curl -sI https://docs.shop.example", ["HTTP/2 200"]),
			],
			{
				shape: "flag",
				ms: 4000,
				note: () => [
					facts(["Door", "Cloudflare, zone shop.example"], ["Rule", "a deploy needs your yes, every time"]),
				],
			},
		),
	],
	beats: [
		{ kind: "step", index: 0 },
		{ kind: "step", index: 1 },
		{ kind: "say", text: "The settings are moved. I'm building every page while a helper checks the links." },
		{ kind: "step", index: 2 },
		{
			kind: "say",
			text: "All 214 pages build. The helper found 12 links to blog posts that were removed last year.",
		},
		{
			kind: "ask",
			index: 3,
			ask: {
				kind: "question",
				title: "What should happen to the 12 old blog links?",
				options: [
					{ label: "Send them to the blog page", why: "readers find newer posts there", value: "blog" },
					{ label: "Say the page is gone", why: "honest, but a dead end", value: "gone" },
				],
			},
		},
		{ kind: "step", index: 3 },
		{
			kind: "ask",
			index: DOCS_PUBLISH,
			ask: {
				kind: "approval",
				title: "Publish the new docs?",
				command: "bun run deploy",
				detail: "214 pages to docs.shop.example, through the Cloudflare door.",
				door: "Cloudflare",
				record: "deploy docs-site",
				denied:
					"I did not publish. The new docs stay on the preview site.\n\nWrite **publish** when you want me to ask again.",
			},
		},
		{ kind: "step", index: DOCS_PUBLISH },
		{ kind: "say", text: "The new docs are live. All 214 pages are there, and no link is broken." },
	],
};

// ─── Jobs that ask for nothing ──────────────────────────────────────────────

const quiet = { branch: () => "main", where: () => "main, merged", helpers: [] } as const;

const PRICES: JobSpec = {
	...quiet,
	name: "Prices",
	project: "price-import",
	outcome: () => "1,204 prices imported, 3 skipped",
	memory: [],
	wakes: "02:00",
	already: {
		said: "Every night, import the supplier's price list. Tell me if more than 20 rows fail.",
		beats: 1,
	},
	steps: [
		step(
			"Fetch",
			"Fetch the price list",
			"GET /prices.csv",
			() => [
				run("item17-door supplier GET /prices.csv", ["1207 rows"]),
				read("prices.csv:1", ["number,name,price"]),
			],
			{ shape: "gate" },
		),
		step(
			"Match",
			"Match rows to products",
			"matching 1,207 rows",
			() => [
				run("bun scripts/match.ts prices.csv", ["400 of 1207", "800 of 1207", "1204 matched, 3 not"], {
					weight: 5,
				}),
				read("skipped.csv", ["3 rows: no product with that number"]),
			],
			{ ms: 24000, size: 0.8 },
		),
		step(
			"Import",
			"Import the prices",
			"writing 1,204 prices",
			() => [
				run("bun scripts/import.ts", ["600 of 1204", "1204 imported"], { weight: 5 }),
				run("bun scripts/import.ts --verify", ["1204 of 1204 match the list"]),
			],
			{ shape: "pines", ms: 20000, size: 0.9 },
		),
	],
	beats: [
		{ kind: "step", index: 0 },
		{ kind: "step", index: 1 },
		{ kind: "step", index: 2 },
		{
			kind: "say",
			text: "1,204 prices are in. Three rows had no matching product, so I skipped them. I run again at 02:00.",
		},
	],
};

const BACKUPS: JobSpec = {
	...quiet,
	name: "Backups",
	project: "homelab",
	outcome: () => "All 14 backups restore cleanly",
	memory: [],
	already: { said: "Can we really restore last night's backups? Try all of them.", beats: 3, endedMinutesAgo: 34 },
	steps: [
		step(
			"List",
			"List the backups",
			"restic snapshots",
			() => [
				run("restic snapshots --latest 1", ["14 snapshots, newest 03:12"]),
				run("df -h /scratch", ["1.8T free"]),
			],
			{ shape: "birch" },
		),
		step(
			"Restore",
			"Restore each one to a scratch disk",
			"restoring 14 backups",
			() => [
				run("scripts/restore-check.sh --all", ["✓ 14 of 14 restored, every checksum matches"], { weight: 9 }),
				run("scripts/restore-check.sh --clean", ["/scratch is empty"]),
			],
			{ shape: "pines", ms: 41000, size: 0.9 },
		),
	],
	beats: [
		{ kind: "step", index: 0 },
		{ kind: "step", index: 1 },
		{
			kind: "say",
			text: "Yes. I restored all 14 to a scratch disk and every checksum matches. The scratch disk is empty again.",
		},
	],
};

const CART_TOTAL: FileChange = {
	path: "src/cart/total.ts",
	hunks: [
		{
			oldStart: 87,
			newStart: 87,
			lines: [
				" export function currency(cart: Cart) {",
				"-\treturn cart.items[0].price.currency;",
				"+\treturn cart.items[0]?.price.currency ?? cart.shop.currency;",
				" }",
			],
		},
	],
};

const CART: JobSpec = {
	...quiet,
	name: "Empty cart",
	project: "shop-web",
	outcome: () => "Pull request #479 is merged",
	memory: ["shop-web"],
	already: { said: "The cart page crashes when the cart is empty. Fix it.", beats: 4, endedMinutesAgo: 92 },
	steps: [
		step(
			"Reproduce",
			"Make it crash",
			"bun test test/cart",
			() => [
				read("src/cart/total.ts:87-89", ["88  return cart.items[0].price.currency;"]),
				run(
					"bun test test/cart -t empty",
					["✗ shows an empty cart", "", "TypeError: undefined is not an object (cart.items[0].price)"],
					{ fails: true },
				),
			],
			{ fails: "bug shown" },
		),
		step(
			"Fix",
			"Fix the total",
			"editing src/cart/total.ts",
			() => [edit(CART_TOTAL), run("bun test test/cart", ["✓ 11 tests", "", "11 pass, 0 fail"])],
			{ ms: 6000, size: 0.7, files: () => [CART_TOTAL] },
		),
		step(
			"Merge",
			"Merge the pull request",
			"gh pr merge 479",
			() => [run("gh pr checks 479", ["✓ tests", "✓ types"]), run("gh pr merge 479 --squash", ["✓ Merged #479"])],
			{ shape: "flag" },
		),
	],
	beats: [
		{ kind: "step", index: 0 },
		{ kind: "step", index: 1 },
		{ kind: "step", index: 2 },
		{
			kind: "say",
			text: "An empty cart now shows the shop's own currency instead of crashing. Pull request #479 is merged.",
		},
	],
};

/** A job started from the user's own words. */
export function newJob(said: string): JobSpec {
	const words = said.trim().split(/\s+/).slice(0, 2).join(" ");
	return {
		...quiet,
		name: words.length > 12 ? `${words.slice(0, 11)}…` : words,
		project: "shop-web",
		outcome: () => "Finished",
		memory: ["shop-web"],
		steps: [
			step(
				"Look",
				"Look around",
				"reading files",
				() => [
					run("git status -sb", ["## main"]),
					read("README.md", ["84 lines"]),
					read("package.json", ["61 lines"]),
				],
				{ shape: "birch", ms: 5000 },
			),
			step(
				"Work",
				"Do the work",
				"working on it",
				() => [search("TODO in src", ["7 places"]), run("sleep 5", ["This is a mockup: nothing was changed."])],
				{ ms: 7000, size: 0.8 },
			),
			step(
				"Check",
				"Check it",
				"running the checks",
				() => [run("bun run check", ["✓ format", "✓ types"]), run("bun test", ["✓ 212 tests"])],
				{ ms: 5000 },
			),
		],
		beats: [
			{ kind: "say", text: "On it. This is a mockup, so I only pretend to work." },
			{ kind: "step", index: 0 },
			{ kind: "step", index: 1 },
			{ kind: "step", index: 2 },
			{ kind: "say", text: "Done. Nothing really happened, because this is a mockup." },
		],
	};
}

/** Several jobs at once, or one alone. */
export const SEVERAL: readonly JobSpec[] = [DOCS, LOGIN, PRICES, BACKUPS, CART];
export const ONE: readonly JobSpec[] = [LOGIN];
