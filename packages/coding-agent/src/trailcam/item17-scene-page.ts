/** Item 17 as one place of the fullscreen screen (`ui/scene/page.ts`). It only shows: nothing here approves or changes. */
import { computed, signal } from "@thesiclab/trailcam-tui";
import { padTo, truncate, visibleWidth, wrap } from "@thesiclab/trailcam-tui/text/width";
import type { Theme } from "@thesiclab/trailcam-tui/theme/contract";
import type { ScenePage, StandView } from "../ui/scene/page";
import { day } from "./item17-doors-page";
import {
	clock,
	ITEM17_ASK,
	ITEM17_STATE,
	type Item17Door,
	type Item17Home,
	item17HomeRows,
	type Item17Job,
	type Item17Request,
	type Item17State,
	plain,
} from "./item17-home";
import { askItem17, type Item17Context } from "./item17-home-widget";
import { runsOf } from "./item17-jobs-page";

/** A part of a page: a heading, a sentence, or names with what is known of them. */
type Section = { readonly head: string } | { readonly text: string } | readonly (readonly [string, string])[];

/** One thing on the photo and its page. */
interface Thing extends StandView {
	/** Tells a door from a job of the same name. */
	readonly key: string;
	readonly title: string;
	readonly about: string;
	readonly page: readonly Section[];
}

/** `on`: a light burns in it. `waits`: a request for it waits, which goes before its `fact`. `known`: it works as said. */
const thing = (
	shape: StandView["shape"],
	name: string,
	{
		on,
		waits,
		known = on,
		fact,
		...page
	}: Pick<Thing, "fact" | "title" | "about" | "page"> & { on: boolean; waits: boolean; known?: boolean },
): Thing => ({
	...page,
	key: `${shape} ${name}`,
	name,
	shape,
	fact: waits ? "needs you" : fact,
	lit: on || waits,
	status: waits ? "waiting" : known ? "done" : "cancelled",
	size: 0.6,
	grown: 1,
});

const requests = (waiting: readonly Item17Request[]): Section =>
	waiting.map(({ who, operation, tier }) => [plain(who), `${plain(operation)} · ${tier}`] as const);

/** What waits for one door or job, over its own facts. */
const asks = (waiting: readonly Item17Request[]): readonly Section[] =>
	waiting.length ? [{ head: "Waiting for you" }, requests(waiting)] : [];

const DECIDED = { approved: "✓", refused: "✗", expired: "–" } as const;

function windowThing({ approvals, decided }: Item17State, waits: boolean, now: number): Thing {
	const until = approvals?.windowUntil ?? 0;
	const open = until > now;
	const opened = approvals?.windowOpened;
	return thing("lantern", "Window", {
		on: open,
		waits,
		fact: !approvals ? "unknown" : open ? `until ${clock(until)}` : "closed",
		title: "Approval window",
		about: !approvals
			? "Unknown: no answer from the approval service"
			: open
				? `Open until ${clock(until)}, then it closes by itself`
				: "Closed. /window asks to open it",
		page: [
			[
				...(open && opened !== undefined ? [["Opened", clock(opened)] as const] : []),
				["Allows", "actions marked window. Touch actions still ask every time"],
			],
			{ head: "Waiting for you" },
			!approvals
				? { text: "Unknown." }
				: approvals.waiting.length
					? requests(approvals.waiting)
					: { text: "Nothing." },
			{ head: "Decided in this session" },
			!decided
				? { text: "Unknown." }
				: decided.length
					? decided.map(
							({ at, operation, word }) => [clock(at), `${DECIDED[word]} ${word}  ${plain(operation)}`] as const,
						)
					: { text: "Nothing yet." },
		],
	});
}

function sasThing({ sas }: Item17State, now: number): Thing {
	// A lease past its end is not a reading of what holds now.
	const known = sas && (!sas.on || sas.until > now) ? sas : undefined;
	return thing("tower", "Sas Mode", {
		on: known?.on === true,
		waits: false,
		fact: !known ? "unknown" : known.on ? `until ${clock(known.until)}` : "off",
		title: "Sas Mode",
		about: !known
			? "Unknown: its status cannot be read"
			: known.on
				? `On until ${clock(known.until)}`
				: "Off: every action goes through its door",
		page: [
			known?.on
				? [
						["Renew", "/sas renew, then touch the YubiKey"],
						["Turn off", "/sas off"],
					]
				: [["Turn on", "/sas on 30m, then touch the YubiKey"]],
			{ text: "Only you can turn it on. While it is on, this tower is lit." },
		],
	});
}

const TESTS = { ok: "works", failed: "failed", "not tested": "not tested" } as const;

function doorThing(door: Item17Door, waiting: readonly Item17Request[]): Thing {
	const { account, service, tiers, test, testedAt, actions } = door;
	const name = plain(door.name);
	const tested = test === "ok" || test === "failed";
	const when = tested && testedAt !== undefined ? ` on ${day(testedAt)}` : "";
	return thing("gate", name, {
		on: false,
		waits: waiting.length > 0,
		known: !!tiers?.length,
		fact: tiers?.length ? [...new Set([tiers[0], tiers.at(-1)])].join("–") : "unknown",
		title: `${name} door`,
		about: `${account ? `As ${plain(account)}. ` : ""}Test at install${when}: ${test ? TESTS[test] : "unknown"}`,
		page: [
			...asks(waiting),
			[["Reaches", plain(service)]],
			{ head: "What it may do" },
			!actions
				? { text: "Unknown: its door file cannot be read." }
				: actions.length
					? actions.map(
							({ what, tier }) =>
								[plain(what), tier === "touch" ? "touch, every time" : (tier ?? "unknown")] as const,
						)
					: { text: "Unknown: its door file lists no actions." },
		],
	});
}

function jobThing(job: Item17Job, waiting: readonly Item17Request[]): Thing {
	const { what, runs, off, doors } = job;
	const name = plain(job.name);
	const when = runsOf(job);
	return thing("tent", name, {
		on: !off && !!runs?.length,
		waits: waiting.length > 0,
		fact: off ? "off" : when[0]!,
		title: `Job: ${name}`,
		about: !runs
			? "Unknown: its job file cannot be read"
			: off
				? "Installed with its schedule off"
				: "Runs as its own user",
		page: [
			...asks(waiting),
			[
				["Does", what === "" ? "its job file does not say" : plain(what)],
				["Runs", when.join(", ")],
				["Doors", !doors ? "unknown" : doors.length ? doors.map(plain).join(", ") : "none"],
			],
		],
	});
}

/**
 * What stands on the photo: the window, Sas Mode, every door, every job. The approval service names a request by the
 * action, or by `<door>.<tool>`, and by who asks; one that fits no door or job here marks the window.
 */
function things(state: Item17State | undefined, now = Date.now()): readonly Thing[] {
	if (!state) return [];
	const { approvals, doors = [], jobs = [] } = state;
	const waiting = approvals?.waiting ?? [];
	const placed = new Set<Item17Request>();
	const take = (mine: (request: Item17Request) => boolean): Item17Request[] => {
		const out = waiting.filter(mine);
		for (const request of out) placed.add(request);
		return out;
	};
	const gates = doors.map(door =>
		doorThing(
			door,
			take(
				({ operation }) =>
					operation.startsWith(`${door.name}.`) || !!door.actions?.some(({ id }) => id === operation),
			),
		),
	);
	const tents = jobs.map(job =>
		jobThing(
			job,
			take(
				({ who }) => who === `job:${job.name}` || (who.startsWith("spiffe://") && who.endsWith(`/job/${job.name}`)),
			),
		),
	);
	return [windowThing(state, placed.size < waiting.length, now), sasThing(state, now), ...gates, ...tents];
}

const BACK = "F7/F8 goes to the previous or next one. Past the first or the last, the overview comes back.";

/** The page of one thing: its title, a quiet line, then its parts, each after an empty row. */
function pageRows({ title, about, page }: Thing, width: number, theme: Theme): string[] {
	const quiet = (text: string): string => theme.fg("muted", text);
	const rows = [...wrap(theme.style("strong", title), width), ...wrap(quiet(about), width)];
	let headed = false;
	for (const section of page) {
		if (!headed) rows.push("");
		headed = "head" in section;
		if ("head" in section) rows.push(theme.style("strong", section.head));
		else if ("text" in section) rows.push(...wrap(section.text, width));
		else {
			const longest = Math.max(...section.map(([name]) => visibleWidth(name)));
			const label = Math.min(36, Math.floor(width * 0.45), longest);
			for (const [name, value] of section)
				wrap(value, Math.max(1, width - label - 3)).forEach((row, i) =>
					rows.push(padTo(i === 0 ? quiet(truncate(name, label)) : "", label + 3) + row),
				);
		}
	}
	return [...rows, "", ...wrap(quiet(BACK), width)];
}

/**
 * The overview, or the page of the picked thing; picking it again goes back. It listens to the extension from its
 * creation until the session ends, so its tab can say that something waits while another page is open. The extension
 * clears its values itself when the session switches.
 */
export function item17ScenePage(ctx: Item17Context): ScenePage {
	const home = signal<Item17Home>({ host: "checking" });
	const stop = ctx.eventBus?.on(ITEM17_STATE, data => home.set({ state: data as Item17State }));
	let stopAsking: (() => void) | undefined;
	ctx.session.addDisposer(() => {
		stop?.();
		stopAsking?.();
		home.set({ host: "checking" });
	});
	ctx.eventBus?.emit(ITEM17_ASK, undefined);
	const standing = computed(() => things(home().state));
	// By key: doors and jobs come and go, and another page must not open because of that.
	const chosen = signal<string | undefined>(undefined);
	const picked = computed(() => standing().findIndex(({ key }) => key === chosen()));
	// A computed value: the tabs are drawn again when this changes, not at every reading.
	const flag = computed(() => (home().state?.approvals?.waiting.length ? "!" : ""));
	return {
		stand: {
			count: () => standing().length,
			picked,
			view: index => standing()[index]!,
			pick(index) {
				const key = standing()[index]?.key;
				chosen.set(key === chosen.peek() ? undefined : key);
			},
		},
		// The panel scrolls, so every request, action and job is listed.
		body({ width, theme }) {
			const open = standing()[picked()];
			if (open) return { rows: pageRows(open, width, theme) };
			const leave = standing().length ? "F8 or a click opens one" : "";
			const words = { leave, toDoors: "", toJobs: "" };
			return { rows: item17HomeRows(home(), width, Infinity, theme, Date.now(), words) };
		},
		open: () => (stopAsking = askItem17(ctx, home)),
		flag,
	};
}
