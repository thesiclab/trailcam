/**
 * The pages you call over the chat: Changes, Item 17, Memory, Helpers and Keys.
 * Each is a list of headings and {@link Line}s, the same lines the job is made of.
 */
import { BRANCH, clock, type Line, type Part, PROJECT, type Story, tally } from "./story";

export type PageId = "changes" | "item17" | "memory" | "helpers" | "keys";

export const PAGES: readonly { readonly id: PageId; readonly name: string }[] = [
	{ id: "changes", name: "Changes" },
	{ id: "item17", name: "Item 17" },
	{ id: "memory", name: "Memory" },
	{ id: "helpers", name: "Helpers" },
	{ id: "keys", name: "Keys" },
];

/** A page row: a heading, a sentence, or a line that opens. */
export type PageRow = { readonly heading: string } | { readonly text: string } | Line;

export function isLine(row: PageRow): row is Line {
	return "id" in row;
}

function fold(id: string, title: string, note: string, body: readonly Part[], side?: string): Line {
	return { id, mark: "fold", title, note, body, ...(side ? { side } : {}) };
}

function facts(...rows: (readonly [string, string])[]): Part {
	return { kind: "facts", rows };
}

function text(value: string): Part {
	return { kind: "text", text: value };
}

function changes(story: Story): PageRow[] {
	const files = story.files();
	if (files.length === 0) return [{ text: `No files changed yet in ${PROJECT}.` }];
	const where = story.index > 5 ? "pushed to GitHub" : "only on this computer";
	return [
		{ text: `${files.length} ${files.length === 1 ? "file" : "files"}, ${tally(files)}, on ${BRANCH}, ${where}.` },
		...files.map(file =>
			fold(
				`file:${file.path}`,
				file.path,
				`${file.kind}: ${file.why}`,
				[{ kind: "diff", file, named: false }],
				tally([file]),
			),
		),
	];
}

function item17(story: Story): PageRow[] {
	const open = story.approval === "window";
	const rows: PageRow[] = [
		{ text: "Running. Your keys stay outside the agent. It reaches services through these doors." },
		{ heading: "Approvals" },
	];
	if (story.ask?.kind === "approval")
		rows.push({
			id: "i17:waiting",
			mark: "needs",
			title: story.ask.title,
			note: "answer with 1, 2 or 3 below",
			body: [{ kind: "command", text: story.ask.command ?? "" }, text(story.ask.detail)],
		});
	rows.push(
		fold(
			"i17:window",
			"Approval window",
			open ? `open until ${clock(story.windowUntil)}` : "closed, so each push asks you",
			[
				text(
					"While the window is open, actions on the Window tier run without asking. Actions on the Touch tier always ask, window or not.",
				),
			],
		),
		fold("i17:sas", "Sas Mode", "off", [
			text(
				"The fallback for when the normal way does not work: root and the keys, for a set time. Only you can turn it on.",
			),
			facts(["Turn on", "/sas on 30m"], ["Turn off", "/sas off"]),
		]),
	);
	if (story.approval !== "none")
		rows.push({
			id: "i17:decided",
			mark: story.approval === "refused" ? "stopped" : "done",
			title: story.approval === "refused" ? "Push refused" : "Push allowed",
			note: story.approval === "window" ? "by you, with the 8-hour window" : "by you",
			side: clock(story.decidedAt),
			body: [{ kind: "command", text: `git push -u origin ${BRANCH}` }],
		});
	rows.push(
		{ heading: "Doors" },
		fold("i17:github", "github", "acme-bot, working", [
			facts(["Read code and issues", "Free"], ["Push a branch", "Window"], ["Merge or delete", "Touch, every time"]),
		]),
		fold("i17:registry", "npm registry", "read only, working", [
			facts(["Read packages", "Free"], ["Publish", "not allowed through this door"]),
		]),
		fold("i17:errors", "error tracker", "acme, working", [
			facts(["Read errors", "Free"], ["Close an error", "Window"]),
		]),
		{ heading: "Jobs" },
		fold("i17:deps", "dependency check", "every night at 02:00", [
			facts(["Last run", "02:00, 2 updates found"], ["May use", "npm registry, read only"]),
		]),
		fold("i17:digest", "error digest", "weekdays at 08:00", [
			facts(["Last run", "08:00, sent to you"], ["May use", "error tracker, read only"]),
		]),
	);
	return rows;
}

function memory(story: Story): PageRow[] {
	const rows: PageRow[] = [
		{ text: "Essence is on. These pages are files on this computer, and you can edit all of them." },
		{ heading: "Used in this chat" },
		fold("mem:acme", "acme-web", 'landscape, matched "login"', [
			text("The shop's web app. Sign-in lives in src/auth. Tests need no network. Pull requests go to main."),
			...(story.phase === "finished"
				? [
						text(
							"New today: the session cookie must stay Lax, because signing in with Google returns from another site.",
						),
					]
				: []),
		]),
		fold("mem:prs", "Open a pull request", "stroke, 5 steps", [
			text(
				"1. Tests pass.  2. One change per pull request.  3. Ask before the push.  4. Say what was wrong.  5. Link it.",
			),
		]),
	];
	if (story.phase === "finished")
		rows.push({ heading: "Changes" }, { ...story.memoryLine(), id: "mem:new", title: "Saved just now" });
	rows.push(
		{ heading: "All pages" },
		fold("mem:identity", "Identity", "who the agent is with you", [
			text(
				"Friendly and direct. Uses plain words, says so when it doesn't know, and asks before anything it can't undo.",
			),
		]),
		fold("mem:landscapes", "Landscapes", "4 areas of work", [
			facts(
				["acme-web", "the shop's web app"],
				["billing", "invoices and refunds"],
				["infra", "servers and backups"],
				["writing", "how release notes sound"],
			),
		]),
		fold("mem:strokes", "Strokes", "7 procedures", [
			facts(["Open a pull request", "5 steps"], ["Cut a release", "9 steps"], ["Restore a backup", "6 steps"]),
		]),
		fold("mem:brushes", "Brushes", "3 tools and where their keys are", [
			facts(
				["github", "through Item 17"],
				["npm registry", "through Item 17"],
				["error tracker", "through Item 17"],
			),
		]),
		fold("mem:sketchbook", "Sketchbook", "12 notes this month", [
			text(
				"The dependency check found two updates. Neither touches sign-in, so they can wait for the next release.",
			),
		]),
	);
	return rows;
}

function helpers(story: Story): PageRow[] {
	const rows: PageRow[] = [];
	if (story.helper === "none") rows.push({ text: "No helpers are running." });
	else {
		const line = story.helperLine();
		rows.push(
			{ text: story.helper === "running" ? "1 helper is running beside the job." : "No helpers are running." },
			{ heading: "This job" },
			{ ...line, id: "help:cookies", title: "Cookie check" },
		);
	}
	rows.push(
		{ heading: "Earlier today" },
		{
			id: "help:notes",
			mark: "done",
			title: "Release notes",
			note: "drafted from 11 pull requests",
			side: "1m 48s",
			body: [
				text("Wrote docs/releases/2.14.md. Two pull requests had no description, so their lines need your eye."),
			],
		},
	);
	return rows;
}

const KEYS: readonly PageRow[] = [
	{ text: "Numbers answer. Letters write. Everything else is a line you can open." },
	...(
		[
			["1 2 3", "answer what needs you (when the box is empty)"],
			["Enter", "send, or open and close the picked line"],
			["Up Down", "pick a line in the chat or on a page"],
			["Tab", "next page: Changes, Item 17, Memory, Helpers"],
			["Left Right", "turn the page while one is open"],
			["Esc", "back to the chat, where you left it"],
			["PgUp PgDn", "scroll, also with the wheel; End goes to the newest"],
			["Ctrl+T", "light or dark"],
			["Ctrl+R", "play the sample job from the start"],
			["Ctrl+C", "quit"],
		] as const
	).map(([title, note]): Line => ({ id: `key:${title}`, mark: "fold", title, note, body: [] })),
];

export function pageRows(id: PageId, story: Story): readonly PageRow[] {
	switch (id) {
		case "changes":
			return changes(story);
		case "item17":
			return item17(story);
		case "memory":
			return memory(story);
		case "helpers":
			return helpers(story);
		case "keys":
			return KEYS;
	}
}
