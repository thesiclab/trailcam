/** What the clearing shows for each thing on the horizon: steps, files, Item 17, memory and helpers. */
import {
	FIX,
	HELPERS,
	lineCounts,
	OPTIONS,
	PUSH,
	type Section,
	type Shape,
	type Status,
	STEPS,
	type Story,
} from "./story";

export const PLACES = ["chat", "changes", "item17", "memory", "helpers"] as const;
export type Place = (typeof PLACES)[number];

/** One thing on the horizon and its page. */
export interface Thing {
	readonly name: string;
	/** The line under the name. */
	readonly fact: string;
	readonly title: string;
	readonly shape: Shape;
	readonly status: Status;
	readonly size: number;
	/** How much of it has grown, 0 to 1. */
	readonly grown: number;
	/** A light burns in it: open, in use, or someone at work. */
	readonly lit?: boolean;
	readonly page: () => readonly Section[];
}

const text = (body: string): Section => ({ kind: "text", text: body });
const facts = (...rows: (readonly [string, string])[]): Section => ({ kind: "facts", rows });
const command = (body: string): Section => ({ kind: "command", text: body });
const output = (body: string): Section => ({ kind: "output", text: body });

export function clock(at: Date | undefined): string {
	return at ? at.toTimeString().slice(0, 8) : "";
}

const minutesFromNow = (minutes: number): string => clock(new Date(Date.now() + minutes * 60_000)).slice(0, 5);

/** The made-up approval window: eight hours, a good three of them gone. */
export const WINDOW = {
	opened: minutesFromNow(-204),
	decided: minutesFromNow(-117),
	closes: minutesFromNow(276),
} as const;

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;

const WORDS: Readonly<Record<Status, string>> = {
	next: "next",
	running: "running",
	waiting: "needs you",
	done: "done",
	failed: "failed",
	denied: "denied",
};

function stepPage(story: Story, index: number): readonly Section[] {
	const status = story.status[index]!;
	const step = STEPS[index]!;
	const head = facts(
		["Status", index === 2 && status === "failed" ? "failed, as expected: the test shows the bug" : WORDS[status]],
		...(story.stampOf[index] ? [["Time", `${clock(story.stampOf[index])}, ${seconds(step.ms)}`] as const] : []),
	);
	if (status === "next")
		return [head, text(`Not started. It will ${step.title.charAt(0).toLowerCase()}${step.title.slice(1)}.`)];
	const part = story.progress(index);
	const lines = (all: readonly string[]): string => all.slice(0, Math.ceil(all.length * part)).join("\n");
	switch (index) {
		case 0:
			return [
				head,
				text("Two pages matched your message. Open **Memory** to read them whole."),
				facts(
					["Landscape", "shop-web: sign-in lives in src/auth, tests run with bun test"],
					["Stroke", "Open a pull request: branch, tests, push, then gh pr create"],
				),
			];
		case 1:
			return [
				head,
				command('rg -n "redirect\\(" src/auth'),
				output(
					lines([
						"src/auth/login.ts:34:       return redirect(303, next);",
						"src/auth/logout.ts:12:      return redirect(303, FALLBACK);",
						"src/auth/magic-link.ts:41:  return redirect(303, checked.path);",
					]),
				),
				command("read src/auth/login.ts:28-36"),
				output(
					lines([
						"31  const session = await signIn(email, password);",
						'32  if (!session) return fail(401, "Wrong email or password");',
						'33  const next = url.searchParams.get("next") ?? "/";',
						"34  return redirect(303, next);",
					]),
				),
			];
		case 2:
			return [
				head,
				command("bun test test/auth/login.test.ts"),
				output(
					lines([
						"✓ signs in with the right password",
						"✓ refuses a wrong password",
						"✗ an old link to the login page signs in once",
						"",
						'  expected location "/dashboard"',
						'  received location "/login"',
						"",
						"2 pass, 1 fail",
					]),
				),
			];
		case 3:
			return [
				head,
				text("Both work in the background while I carry on. Open **Helpers** to follow them."),
				facts(...HELPERS.map(helper => [helper.name, helper.task] as const)),
			];
		case 4:
			return [
				head,
				text("A link can name a page that sign-in must not follow. Where should those people land?"),
				facts(
					...OPTIONS.map((option, i) => [`${i + 1}  ${option.label}`, `${option.path}, ${option.why}`] as const),
				),
				text(story.answer ? `You answered: **${story.answer}**` : "Your answer goes below."),
			];
		case FIX:
			return part < 1
				? [head, text("Writing the change. The diff shows here when the files are saved.")]
				: [head, ...story.files().map((file): Section => ({ kind: "diff", path: file.path, hunks: file.hunks }))];
		case 6:
			return [
				head,
				command("bun test test/auth"),
				output(
					lines([
						"✓ login.test.ts        9 tests",
						"✓ logout.test.ts       4 tests",
						"✓ magic-link.test.ts   6 tests",
						"✓ session.test.ts      5 tests",
						"",
						"24 pass, 0 fail",
					]),
				),
			];
		case PUSH:
			return [
				head,
				facts(
					["Door", "GitHub, as trailcam-bot"],
					["Rule", "push needs an open approval window and your yes"],
					["Branch", "fix/login-redirect, 1 commit"],
				),
				command("git push -u origin fix/login-redirect"),
				output(
					status === "waiting"
						? "Not run yet. It waits for your answer."
						: status === "denied"
							? "Not run. You denied it."
							: lines([
									"To github.com:acme/shop-web.git",
									" * [new branch]  fix/login-redirect -> fix/login-redirect",
								]),
				),
			];
		default:
			return [
				head,
				command('gh pr create --title "Fix the redirect after sign-in" --body-file pr.md'),
				output(
					lines([
						"Creating pull request for fix/login-redirect into main",
						"https://github.com/acme/shop-web/pull/482",
					]),
				),
			];
	}
}

function trail(story: Story): Thing[] {
	return STEPS.map((step, index) => {
		const status = story.status[index]!;
		return {
			name: step.name,
			fact: status === "done" ? seconds(step.ms) : status === "failed" ? "bug shown" : WORDS[status],
			title: step.title,
			shape: step.shape,
			status,
			size: step.size,
			grown: story.progress(index),
			lit: status === "running" || status === "waiting" || step.shape === "cabin",
			page: () => stepPage(story, index),
		};
	});
}

function changes(story: Story): Thing[] {
	return story.files().map((file, index, all) => {
		const { added, removed } = lineCounts(file.hunks);
		return {
			name: file.path.slice(file.path.lastIndexOf("/") + 1),
			fact: `+${added} -${removed}`,
			title: `Changed file ${index + 1} of ${all.length}`,
			shape: "pine",
			status: "done",
			size: Math.min(1, 0.35 + (added + removed) / 22),
			grown: 1,
			page: () => [
				facts(
					["Lines", `${added} added, ${removed} removed`],
					[
						"Branch",
						story.status[PUSH] === "done"
							? "fix/login-redirect, pushed"
							: "fix/login-redirect, only on this machine",
					],
				),
				{ kind: "diff", path: file.path, hunks: file.hunks },
			],
		};
	});
}

const thing = (
	name: string,
	fact: string,
	title: string,
	shape: Shape,
	page: readonly Section[],
	more: Partial<Thing> = {},
): Thing => ({ name, fact, title, shape, status: "done", size: 0.6, grown: 1, page: () => page, ...more });

function item17(story: Story): Thing[] {
	const push = story.status[PUSH]!;
	const asked = push === "next" || push === "running";
	return [
		thing(
			"Window",
			"open",
			`The approval window is open until ${WINDOW.closes}`,
			"lantern",
			[
				facts(
					["Opened", `${WINDOW.opened}, with your YubiKey`],
					["Closes", `${WINDOW.closes}, by itself`],
					["Allows", "actions marked window. Touch actions still ask every time."],
				),
				text("**Decided recently**"),
				facts(
					...(push === "waiting"
						? [["now", "git push to shop-web: waiting for you"] as const]
						: asked
							? []
							: [
									[
										clock(story.stampOf[PUSH]).slice(0, 5),
										`git push to shop-web: ${push === "denied" ? "denied" : "approved"}`,
									] as const,
								]),
					[WINDOW.decided, "Linear, close SHOP-212: approved"],
					[WINDOW.opened, "open the approval window: approved"],
				),
				text("Ctrl+Alt+W asks for a new window. It always needs your touch."),
			],
			{ lit: true },
		),
		thing("Sas Mode", "off", "Sas Mode is off", "tower", [
			facts(["Now", "off: every action goes through its door"], ["Last on", "yesterday, 16:02 to 16:40"]),
			text(
				"Only you can turn it on: `/sas on 30m`, then touch the YubiKey. While it is on, the bar under the photo says so and this tower is lit.",
			),
		]),
		thing(
			"GitHub",
			push === "waiting" ? "needs you" : "window",
			"GitHub door, as trailcam-bot",
			"gate",
			[
				facts(
					["read", "free"],
					["push a branch", "window"],
					["open a pull request", "window"],
					["merge", "touch, every time"],
					["delete a repository", "never"],
				),
				text("Tested today at 06:00: works. The key stays in the vault, and I never see it."),
			],
			{ status: push === "waiting" ? "waiting" : "done", lit: push === "waiting" },
		),
		thing("Linear", "free", "Linear door, as Trailcam", "gate", [
			facts(["read", "free"], ["comment", "free"], ["close an issue", "window"]),
			text("Tested today at 06:00: works."),
		]),
		thing("Cloudflare", "touch", "Cloudflare door, zone shop.example", "gate", [
			facts(["read", "free"], ["change DNS", "touch, every time"], ["deploy a Worker", "touch, every time"]),
			text("Tested today at 06:00: works."),
		]),
		thing(
			"dep-watch",
			"job, daily",
			"Job: dep-watch",
			"tent",
			[
				facts(
					["Does", "looks for security fixes in shop-web's packages"],
					["Runs", "every day at 06:00, as its own user"],
					["Doors", "GitHub, read only"],
					["Last run", "today 06:00, 41s, nothing found"],
				),
			],
			{ lit: true },
		),
		thing("notes", "job, paused", "Job: nightly notes", "tent", [
			facts(
				["Does", "writes the day's notes to the sketchbook"],
				["Runs", "paused by you on 26 December"],
				["Doors", "none"],
			),
		]),
	];
}

function memory(story: Story): Thing[] {
	const used = story.progress(0) >= 1;
	return [
		thing("Identity", "who I am", "Identity", "cabin", [
			text(
				"I'm Mabus. I work with Dan. I say what I checked and what I did not, and I ask before I delete anything.\n\n" +
					"**The user's name:** Dan",
			),
			text("Only you change this page: `/essence`, then **Edit Identity**."),
		]),
		thing(
			"shop-web",
			used ? "in use now" : "landscape",
			"Landscape: shop-web",
			"hill",
			[
				facts(["About", "the web shop: sign-in, orders and how we ship it"], ["Last change", "9 days ago"]),
				text(
					"- Sign-in lives in `src/auth`. Sessions last 30 days.\n" +
						"- Tests run with `bun test`. The browser checks need port 4310.\n" +
						"- Pull requests go to `main` and need one review.\n" +
						"- Old newsletter links still carry `?next=`. They can be years old.",
				),
			],
			{ lit: used },
		),
		thing("deploys", "landscape", "Landscape: deploys", "hill", [
			facts(["About", "where things run and how a release goes out"], ["Last change", "3 weeks ago"]),
			text(
				"- The shop deploys from `main` after the checks pass.\n- A rollback is the previous version, one command.",
			),
		]),
		thing(
			"Open a PR",
			used ? "in use now" : "stroke",
			"Stroke: open a pull request",
			"sign",
			[
				text(
					"1. Branch from `main`, one change only.\n2. Run the tests that cover the change.\n3. Push through the GitHub door.\n4. `gh pr create`, with what changed and how it was tested.",
				),
			],
			{ lit: used },
		),
		thing("December", "sketchbook", "Sketchbook: December 2026", "stump", [
			facts(
				["28 Dec", "Old login links loop. Fix is in progress."],
				["26 Dec", "Dan paused the nightly notes job."],
				["19 Dec", "Orders page: paging moved to the server."],
			),
		]),
	];
}

function helpers(story: Story): Thing[] {
	if (story.helpersFrom === undefined) return [];
	return HELPERS.map((helper, index) => {
		const part = story.helperProgress(index);
		const done = part >= 1;
		const at = Math.min(helper.log.length, Math.floor(part * helper.log.length) + 1);
		return {
			name: helper.name,
			fact: done ? "done" : `${Math.round(part * 100)}%`,
			title: `${helper.name}: ${helper.task}`,
			shape: "tent",
			status: done ? "done" : "running",
			size: 0.6,
			grown: 1,
			lit: !done,
			page: () => [
				facts(["Status", done ? `done after ${seconds(helper.ms)}` : "running in the background"]),
				output(
					helper.log
						.slice(0, at)
						.map((line, i) => `${done || i < at - 1 ? "✓" : "▸"} ${line}`)
						.join("\n"),
				),
				text(done ? `**Result.** ${helper.result}` : "The result goes to me first. I tell you what matters."),
			],
		};
	});
}

const VIEWS: Readonly<Record<Place, (story: Story) => Thing[]>> = { chat: trail, changes, item17, memory, helpers };

export function thingsOf(place: Place, story: Story): Thing[] {
	return VIEWS[place](story);
}

/** What an empty place says. */
export const EMPTY: Readonly<Partial<Record<Place, string>>> = {
	changes: "No files changed yet. Each changed file will stand here as a tree: more lines, taller tree.",
	helpers: "No helpers yet. Each one will pitch a tent here, with a fire while it works.",
};
