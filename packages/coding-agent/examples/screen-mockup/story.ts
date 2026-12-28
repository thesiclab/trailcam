/** The made-up jobs the mockup plays, and what each of their steps shows. */
import type { FileChange, Helper, Job, JobSpec, Section, Step } from "./job";

const text = (body: string): Section => ({ kind: "text", text: body });
const command = (body: string): Section => ({ kind: "command", text: body });
const output = (...lines: readonly string[]): Section => ({ kind: "output", text: lines.join("\n") });
export const facts = (...rows: (readonly [string, string])[]): Section => ({ kind: "facts", rows });

const helperFacts = (helpers: readonly Helper[]): readonly Section[] => [
	text("They work in the background while I carry on. Open **Helpers** to follow them."),
	facts(...helpers.map(helper => [helper.name, helper.task] as const)),
];

/** The part of `lines` a running step has printed so far. */
const printed = (job: Job, index: number, lines: readonly string[]): Section =>
	output(...lines.slice(0, Math.ceil(lines.length * job.progress(index))));

const running = (name: string, title: string, doing: string, more: Partial<Step> = {}): Step => ({
	name,
	title,
	doing,
	shape: "pine",
	ms: 3000,
	size: 0.6,
	...more,
});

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
	];
};

const LOGIN_PUSH = 7;

const LOGIN: JobSpec = {
	name: "Login bug",
	project: "shop-web",
	branch: job => (job.progress(5) > 0 ? "fix/login-redirect" : "main"),
	where: job =>
		job.status[LOGIN_PUSH] === "done" ? "fix/login-redirect, pushed" : "fix/login-redirect, only on this machine",
	outcome: job =>
		job.status[LOGIN_PUSH] === "denied" ? "Fixed on its branch, not pushed" : "Pull request #482 is open",
	memory: ["shop-web", "Open a PR"],
	helpers: LOGIN_HELPERS,
	already: {
		said: "Signing in from an old link sends people back to the login page. Fix it and open a pull request.",
		beats: 0,
	},
	steps: [
		running("Recall", "Recall what I know about shop-web", "reading 2 memory pages", {
			shape: "cabin",
			ms: 1500,
			size: 0.5,
			page: () => [
				text("Two pages matched your message. Open **Memory** to read them whole."),
				facts(
					["Landscape", "shop-web: sign-in lives in src/auth, tests run with bun test"],
					["Stroke", "Open a pull request: branch, tests, push, then gh pr create"],
				),
			],
		}),
		running("Read", "Find where sign-in sends people", "searching src/auth", {
			shape: "birch",
			ms: 2400,
			page: job => [
				command('rg -n "redirect\\(" src/auth'),
				printed(job, 1, [
					"src/auth/login.ts:34:       return redirect(303, next);",
					"src/auth/logout.ts:12:      return redirect(303, FALLBACK);",
					"src/auth/magic-link.ts:41:  return redirect(303, checked.path);",
				]),
				command("read src/auth/login.ts:31-34"),
				printed(job, 1, [
					"31  const session = await signIn(email, password);",
					'32  if (!session) return fail(401, "Wrong email or password");',
					'33  const next = url.searchParams.get("next") ?? "/";',
					"34  return redirect(303, next);",
				]),
			],
		}),
		running("Reproduce", "Reproduce the bug with a test", "bun test test/auth/login.test.ts", {
			ms: 3600,
			size: 0.75,
			fails: "bug shown",
			page: job => [
				text("The new test fails on purpose: it shows the bug."),
				command("bun test test/auth/login.test.ts"),
				printed(job, 2, [
					"✓ signs in with the right password",
					"✓ refuses a wrong password",
					"✗ an old link to the login page signs in once",
					"",
					'  expected location "/dashboard"',
					'  received location "/login"',
					"",
					"2 pass, 1 fail",
				]),
			],
		}),
		running("Helpers", "Send two helpers", "starting Scout and Checker", {
			shape: "tent",
			ms: 1300,
			size: 0.5,
			sendsHelpers: true,
			page: () => helperFacts(LOGIN_HELPERS),
		}),
		running("Ask", "Ask where blocked links should land", "waiting for your answer", {
			shape: "sign",
			ms: 300,
			size: 0.5,
			page: job => [
				text("A link can name a page that sign-in must not follow. Those people still have to land somewhere."),
				text(job.answer ? `You answered: **${job.answer}**` : "Your answer goes below."),
			],
		}),
		running("Fix", "Fix the redirect after sign-in", "editing src/auth/next.ts", {
			shape: "pines",
			ms: 4600,
			size: 1,
			files: loginFiles,
		}),
		running("Test", "Run the sign-in tests again", "bun test test/auth", {
			ms: 3800,
			size: 0.85,
			page: job => [
				command("bun test test/auth"),
				printed(job, 6, [
					"✓ login.test.ts        9 tests",
					"✓ logout.test.ts       4 tests",
					"✓ magic-link.test.ts   6 tests",
					"✓ session.test.ts      5 tests",
					"",
					"24 pass, 0 fail",
				]),
			],
		}),
		running("Push", "Push the branch to GitHub", "git push -u origin fix/login-redirect", {
			shape: "gate",
			ms: 1900,
			size: 0.5,
			page: job => [
				facts(
					["Door", "GitHub, as trailcam-bot"],
					["Rule", "a push needs an open approval window and your yes"],
					["Branch", "fix/login-redirect, 1 commit"],
				),
				command("git push -u origin fix/login-redirect"),
				job.status[LOGIN_PUSH] === "waiting"
					? output("Not run yet. It waits for your answer.")
					: job.status[LOGIN_PUSH] === "denied"
						? output("Not run. You denied it.")
						: printed(job, LOGIN_PUSH, [
								"To github.com:acme/shop-web.git",
								" * [new branch]  fix/login-redirect -> fix/login-redirect",
							]),
			],
		}),
		running("Open PR", "Open the pull request", "gh pr create", {
			shape: "flag",
			ms: 2100,
			page: job => [
				command('gh pr create --title "Fix the redirect after sign-in" --body-file pr.md'),
				printed(job, 8, [
					"Creating pull request for fix/login-redirect into main",
					"https://github.com/acme/shop-web/pull/482",
				]),
			],
		}),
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
		running("Read", "Read the old site", "counting pages", {
			shape: "birch",
			page: () => [command("fd -e md -e mdx . src/content | wc -l"), output("214")],
		}),
		running("Settings", "Move the settings", "editing astro.config.ts", {
			size: 0.5,
			sendsHelpers: true,
			files: () => [
				{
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
				},
			],
		}),
		running("Build", "Build every page", "bun run build", {
			shape: "pines",
			ms: 48000,
			size: 1,
			page: job => [
				command("bun run build"),
				printed(job, 2, [
					"start        18 pages",
					"guides       61 pages",
					"reference   104 pages",
					"blog         31 pages",
					"",
					"214 pages built",
				]),
			],
		}),
		running("Old links", "Mend the old links", "bun scripts/links.ts --fix", {
			ms: 5000,
			page: job => [
				text(job.answer ? `You answered: **${job.answer}**` : "Your answer goes below."),
				command("bun scripts/links.ts --fix"),
				job.answer
					? printed(job, 3, ["12 old blog addresses handled", "0 broken links left"])
					: output("Not run yet. It waits for your answer."),
			],
		}),
		running("Publish", "Publish the new docs", "bun run deploy", {
			shape: "flag",
			ms: 4000,
			page: job => [
				facts(["Door", "Cloudflare, zone shop.example"], ["Rule", "a deploy needs your yes, every time"]),
				command("bun run deploy"),
				job.status[DOCS_PUBLISH] === "waiting"
					? output("Not run yet. It waits for your answer.")
					: job.status[DOCS_PUBLISH] === "denied"
						? output("Not run. You denied it.")
						: printed(job, DOCS_PUBLISH, ["214 pages uploaded", "https://docs.shop.example is live"]),
			],
		}),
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
		running("Fetch", "Fetch the price list", "GET /prices.csv", {
			shape: "gate",
			page: () => [command("item17-door supplier GET /prices.csv"), output("1207 rows")],
		}),
		running("Match", "Match rows to products", "matching 1,207 rows", {
			ms: 24000,
			size: 0.8,
			page: job => [
				command("bun scripts/match.ts prices.csv"),
				printed(job, 1, ["400 of 1207", "800 of 1207", "1204 matched", "3 skipped: no product with that number"]),
			],
		}),
		running("Import", "Import the prices", "writing 1,204 prices", {
			shape: "pines",
			ms: 20000,
			size: 0.9,
			page: job => [command("bun scripts/import.ts"), printed(job, 2, ["600 of 1204", "1204 imported"])],
		}),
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
		running("List", "List the backups", "restic snapshots", {
			shape: "birch",
			page: () => [command("restic snapshots --latest 1"), output("14 snapshots, newest 03:12")],
		}),
		running("Restore", "Restore each one to a scratch disk", "restoring 14 backups", {
			shape: "pines",
			ms: 41000,
			size: 0.9,
			page: () => [command("scripts/restore-check.sh --all"), output("✓ 14 of 14 restored, every checksum matches")],
		}),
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

const CART: JobSpec = {
	...quiet,
	name: "Empty cart",
	project: "shop-web",
	outcome: () => "Pull request #479 is merged",
	memory: ["shop-web"],
	already: { said: "The cart page crashes when the cart is empty. Fix it.", beats: 4, endedMinutesAgo: 92 },
	steps: [
		running("Reproduce", "Make it crash", "bun test test/cart", {
			fails: "bug shown",
			page: () => [
				command("bun test test/cart -t empty"),
				output("✗ shows an empty cart", "", "TypeError: undefined is not an object (cart.items[0].price)"),
			],
		}),
		running("Fix", "Fix the total", "editing src/cart/total.ts", {
			ms: 6000,
			size: 0.7,
			files: () => [
				{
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
				},
			],
		}),
		running("Merge", "Merge the pull request", "gh pr merge 479", {
			shape: "flag",
			page: () => [command("gh pr merge 479 --squash"), output("✓ Merged #479")],
		}),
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
			running("Look", "Look around", "reading 12 files", { shape: "birch", ms: 5000 }),
			running("Work", "Do the work", "working on it", { ms: 7000, size: 0.8 }),
			running("Check", "Check it", "running the checks", { ms: 5000 }),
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
