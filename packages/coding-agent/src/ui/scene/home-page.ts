/**
 * Home: live chats and saved sessions, what needs the user first. What another window does right
 * now is only known when that window shares it (`/collab`), so an open one says no more than that.
 */
import { type Accessor, computed, signal, type UiNode } from "@thesiclab/trailcam-tui";
import { bubbleEvent, keypathOf, pathTo } from "@thesiclab/trailcam-tui/dispatch";
import { padTo, truncate, visibleWidth, wrap } from "@thesiclab/trailcam-tui/text/width";
import { formatAge } from "@thesiclab/trailcam-utils/format";
import type { CollabHostSnapshot } from "../../collab/registry";
import type { SessionInfo } from "../../session/session-listing";
import { sessionDisplayName } from "../../session/session-listing";
import { stampTime } from "../welcome/stamp";
import { chatShape, MARKS, type StepStatus, THEME_TONES } from "./horizon";
import type { PageBody, ScenePage, StandView } from "./page";
import { savedTrees, type Tree } from "./steps";

/** A live chat in this window. */
export interface OpenJob {
	readonly id: string;
	readonly name: string;
	readonly cwd: string;
	readonly state: "waiting" | "running" | "resting";
	/** What it does or did last, in words. */
	readonly said: string;
	/** One for each step so far. */
	readonly trees?: readonly Tree[];
	/** Helpers at work for it. */
	readonly helpers?: number;
	/** What waits is a question, not an approval. */
	readonly question?: boolean;
	/** When it began to wait. */
	readonly waitingSince?: number;
	/** The dialog that waits, as the dock has it: the only thing that takes the answer. */
	readonly request?: UiNode;
}

/** What is known of the other windows. */
export interface OtherWindows {
	/** Sessions another process has open; undefined when that could not be asked. */
	readonly open: ReadonlySet<string> | undefined;
	/** The ones that say how they stand. */
	readonly hosts: readonly CollabHostSnapshot[];
}

export interface HomeSource {
	readonly current: Accessor<OpenJob>;
	/** All live chats in this window, including the current one. */
	readonly chats?: Accessor<readonly OpenJob[]>;
	/** Show an already-open chat without resuming its saved session. */
	select?(id: string): void;
	readonly version: Accessor<string>;
	/** The newest saved sessions, newest first. */
	sessions(): Promise<readonly SessionInfo[]>;
	others(ids: readonly string[]): Promise<OtherWindows>;
	/** Open `session`, or show the chat when it is the open one. */
	open(session: SessionInfo | undefined): void;
	/** `session` is open in another window. */
	refuse(name: string): void;
}

const SECTIONS = ["Needs You", "Running", "Open Chats", "History"] as const;

interface Row {
	readonly id: string;
	readonly name: string;
	readonly section: (typeof SECTIONS)[number];
	readonly status: StepStatus;
	readonly question?: boolean;
	readonly said: string;
	/** Under its name on the photo. */
	readonly fact: string;
	/** At the end of its row; a running one says its step there. */
	readonly right: string;
	readonly session?: SessionInfo;
	readonly live?: OpenJob;
	readonly active?: boolean;
	readonly elsewhere?: boolean;
}

/** How a saved session ended: its mark, the word on the photo and the one before the time. */
const ENDS: Readonly<Record<string, readonly [StepStatus, string]>> = {
	error: ["failed", "failed"],
	aborted: ["cancelled", "stopped"],
	interrupted: ["cancelled", "cut off"],
	pending: ["cancelled", "no reply"],
};
/** How often the other windows are asked, and every how many times the sessions are read again. */
const TICK_MS = 5000;
const REREAD = 6;
/** Columns before a name (the pointer and its mark), and the most a name gets. */
const MARGIN = 4;
const NAME_MAX = 28;
/** Columns before the open request where there is room for them. */
const INSET = 18;

/** One line of a reply, without its Markdown marks. */
const plain = (text: string): string => text.replace(/\*\*|`/g, "").replace(/\s+/g, " ");

/** `14:47` today, else how long ago. */
function when(at: Date): string {
	const now = new Date();
	return at.toDateString() === now.toDateString()
		? stampTime(at, "clock")
		: formatAge((now.getTime() - at.getTime()) / 1000);
}

const waited = (ms: number): string =>
	ms < 60_000 ? `${Math.max(0, Math.floor(ms / 1000))}s` : `${Math.floor(ms / 60_000)} min`;

export class HomePage implements ScenePage {
	/** The saved sessions, and how the open chat stood when they were read. */
	readonly #saved = signal<{ readonly list: readonly SessionInfo[]; readonly state: OpenJob["state"] } | undefined>(
		undefined,
	);
	readonly #others = signal<OtherWindows | undefined>(undefined);
	readonly #error = signal<string | undefined>(undefined);
	/** Moves while something waits, for how long it does. */
	readonly #now = signal(Date.now());
	/** Picked by id: the list moves under it. */
	readonly #pick = signal<string | undefined>(undefined);
	/** A request this page has no room for; it stays over the input. */
	readonly #docked = signal<UiNode | undefined>(undefined);
	readonly #trees = new Map<string, { at: number; readonly trees: ReturnType<typeof signal<Tree[] | undefined>> }>();
	readonly #rows: Accessor<readonly Row[]>;

	constructor(private readonly source: HomeSource) {
		this.#rows = computed(() => {
			const { list = [] } = this.#saved() ?? {};
			const { open, hosts = [] } = this.#others() ?? {};
			const current = source.current();
			const chats = source.chats?.() ?? [current];
			const live = new Set(chats.map(chat => chat.id));
			const rows = chats.map(chat => (chat.id === current.id ? this.#here(current, true) : this.#here(chat, false)));
			for (const session of list) if (!live.has(session.id)) rows.push(this.#saw(session, open, hosts));
			return SECTIONS.flatMap(section => rows.filter(row => row.section === section));
		});
	}

	#here(chat: OpenJob, active: boolean): Row {
		const { id, name, said, state, question } = chat;
		return {
			id,
			name,
			said,
			live: chat,
			active,
			section: state === "waiting" ? "Needs You" : state === "running" ? "Running" : "Open Chats",
			status: state === "resting" ? "done" : state,
			question,
			fact: state === "waiting" ? "needs you" : state === "running" ? "running" : "open",
			right: active ? "current chat" : "open here",
		};
	}

	#saw(session: SessionInfo, open: OtherWindows["open"], hosts: OtherWindows["hosts"]): Row {
		const host = hosts.find(({ sessionId }) => sessionId === session.id);
		const elsewhere = host !== undefined || open?.has(session.id) === true;
		const row = { id: session.id, name: sessionDisplayName(session), session, elsewhere };
		const said = session.lastReply ?? session.lastPrompt ?? "";
		if (host?.inputRequired) {
			const kind = host.inputKind;
			const what =
				kind === "ask" ? "Asks you a question" : kind === "approval" ? "Waits for your approval" : "Waits for you";
			return {
				...row,
				section: "Needs You",
				status: "waiting",
				question: kind === "ask",
				said: `${what}. It cannot be answered from here: go to its window.`,
				fact: "needs you",
				right: "another window",
			};
		}
		if (host?.busy)
			return { ...row, section: "Running", status: "running", said, fact: "running", right: "another window" };
		if (elsewhere)
			return { ...row, section: "Open Chats", status: "done", said, fact: "open", right: "another window" };
		const [status, word] = ENDS[session.status ?? ""] ?? (["done", undefined] as const);
		const right = `${word ?? "ended"} ${when(session.modified)}`;
		return { ...row, section: "History", status, said, fact: word ?? "done", right };
	}

	/** The steps of a saved job, read when they are first drawn and again after its file changed. */
	#treesOf(session: SessionInfo): readonly Tree[] | undefined {
		const at = session.modified.getTime();
		let known = this.#trees.get(session.id);
		if (!known)
			this.#trees.set(session.id, (known = { at: Number.NaN, trees: signal<Tree[] | undefined>(undefined) }));
		if (known.at !== at) {
			known.at = at;
			const { trees } = known;
			// One that cannot be read keeps its plain trees: its row still says how it ended.
			void savedTrees(session.path).then(trees.set, () => {});
		}
		return known.trees();
	}

	readonly #at = (): number =>
		Math.max(
			0,
			this.#rows().findIndex(({ id }) => id === this.#pick()),
		);

	#steps(row: Row): readonly Tree[] | undefined {
		return row.session ? this.#treesOf(row.session) : row.live?.trees;
	}

	readonly stand = {
		count: () => this.#rows().length,
		picked: this.#at,
		current: () => this.#rows().findIndex(row => row.active),
		view: (index: number): StandView & { readonly trees?: readonly Tree[] } => {
			const row = this.#rows()[index]!;
			const { name, status } = row;
			const trees = this.#steps(row);
			const fact = status === "running" && trees?.length ? `step ${trees.length}` : row.fact;
			return {
				name,
				fact,
				status,
				size: 1,
				grown: 1,
				lit: status === "waiting",
				shape: chatShape(row.id),
				...(trees?.length ? { trees } : {}),
			};
		},
		pick: (index: number) => this.#pick.set(this.#rows()[index]?.id),
	};

	/** The dock's dialog that this page draws in its job's row, so the dock leaves it out. */
	readonly holds: Accessor<UiNode | undefined> = () => {
		const { request } = this.source.current();
		return request === this.#docked() ? undefined : request;
	};

	open(): () => void {
		let closed = false;
		let ticks = 0;
		let timer: NodeJS.Timeout | undefined;
		this.#docked.set(undefined);
		this.#now.set(Date.now());
		const read = async (): Promise<void> => {
			try {
				const { state } = this.source.current();
				if (ticks++ % REREAD === 0 || this.#saved.peek()?.state !== state) {
					const list = await this.source.sessions();
					if (closed) return;
					this.#saved.set({ list, state });
				}
				const others = await this.source.others(this.#saved.peek()?.list.map(({ id }) => id) ?? []);
				if (closed) return;
				this.#others.set(others);
				this.#error.set(undefined);
			} catch (error) {
				this.#error.set(error instanceof Error ? error.message : String(error));
			}
			if (!closed) timer = setTimeout(read, TICK_MS);
		};
		void read();
		const clock = setInterval(() => {
			if (this.#rows().some(row => row.live?.waitingSince !== undefined)) this.#now.set(Date.now());
		}, 1000);
		return () => {
			closed = true;
			clearTimeout(timer);
			clearInterval(clock);
			this.#trees.clear();
		};
	}

	key: ScenePage["key"] = key => {
		if (key.id === "up" || key.id === "down") {
			const at = this.#at() + (key.id === "up" ? -1 : 1);
			this.stand.pick(Math.max(0, Math.min(this.#rows().length - 1, at)));
			return true;
		}
		if (key.id !== "enter") return false;
		this.#go(this.#rows()[this.#at()]);
		return true;
	};

	#go(row: Row | undefined): void {
		if (!row) return;
		if (row.elsewhere) this.source.refuse(row.name);
		else if (row.live && this.source.select) this.source.select(row.id);
		else this.source.open(row.session);
	}

	/** The end of a row: how long it waits, which step it is at, or when it ended. */
	#right(row: Row): string {
		const { waitingSince, helpers = 0 } = row.live ?? {};
		if (row.status === "waiting" && waitingSince !== undefined)
			return `waiting ${waited(this.#now() - waitingSince)}`;
		if (row.status !== "running") return row.right;
		const steps = this.#steps(row)?.length;
		const with_ = helpers > 0 ? `${helpers} helper${helpers > 1 ? "s" : ""}, ` : "";
		return `${with_}${steps ? `step ${steps}` : row.right}`;
	}

	body: ScenePage["body"] = ({ width, height, theme, paint }) => {
		const quiet = (text: string): string => theme.fg("muted", text);
		const strong = (text: string): string => theme.style("strong", text);
		const airy = height >= 14;
		const rows = airy ? [`${strong("Trailcam")}  ${quiet(`${this.source.version()}, by The SiC Lab`)}`, ""] : [];
		const actions: NonNullable<PageBody["actions"]>[number][] = [];
		const list = this.#rows();
		const picked = this.#at();
		const names = Math.min(
			NAME_MAX,
			Math.floor(width / 3),
			list.reduce((most, { name }) => Math.max(most, visibleWidth(name)), 0),
		);
		const lead = MARGIN + names + 2;
		const request = this.holds();
		let reveal: readonly [number, number] = [0, 0];
		/** Rows up to the end of the open request: they stay on screen while it takes the keys. */
		let fixed = 0;
		if (list[0]?.section !== "Needs You") rows.push(quiet("  Nothing needs you."));
		let section = "";
		list.forEach((row, index) => {
			if (row.section !== section) {
				if (airy && rows.length > 0 && rows.at(-1) !== "") rows.push("");
				section = row.section;
				rows.push(`  ${section === "Needs You" ? strong(theme.fg("warning", section)) : quiet(section)}`);
			}
			const from = rows.length;
			const mine = index === picked;
			const waits = row.status === "waiting";
			const right = this.#right(row);
			const mark = theme.fg(THEME_TONES[row.status], row.question ? "?" : MARKS[row.status]);
			const name = strong(truncate(row.name, names));
			const head = `${mine ? theme.fg("accent", "› ") : "  "}${mark} ${mine ? theme.fg("accent", name) : name}`;
			const room = Math.max(1, width - lead - visibleWidth(right) - 2);
			const said = plain(row.said);
			const [first = "", ...more] = waits ? wrap(mine ? strong(said) : said, room) : [truncate(said, room)];
			const line = `${padTo(head, lead)}${row.section === "History" ? quiet(first) : first}`;
			rows.push(`${padTo(line, width - visibleWidth(right))}${quiet(right)}`);
			for (const part of more) rows.push(" ".repeat(lead) + part);
			for (let at = from; at < rows.length; at++) actions.push({ row: at, col: 0, width, run: () => this.#go(row) });
			if (request && waits && row.active) {
				const inset = width >= 84 ? INSET : MARGIN;
				const card = paint(request, width - inset);
				// A page passes on no caret, and must show the request whole: else it stays over the input.
				if (card.cursor || rows.length + card.rows.length > height) queueMicrotask(() => this.#docked.set(request));
				else {
					// The dialog itself takes the clicks on its answers, with its own rules for when they count.
					for (const { row: at, col, width: cells, height: tall, node, act, value } of card.hits ?? []) {
						if (act === undefined) continue;
						const run = (): void => {
							if (this.holds() !== request) return;
							const path = pathTo([request], node);
							if (path.length > 0)
								bubbleEvent(path, { type: "action", key: keypathOf(path), act, value, mods: [] });
						};
						for (let i = 0; i < tall; i++)
							actions.push({ row: rows.length + at + i, col: inset + col, width: cells, run });
					}
					rows.push(...card.rows.map(part => " ".repeat(inset) + part));
					fixed = rows.length;
				}
			}
			if (mine) reveal = [index === 0 ? 0 : from, rows.length];
		});
		const error = this.#error();
		if (error) rows.push("", theme.fg("error", `Could not read all jobs: ${error}`));
		else if (!this.#saved()) rows.push("", quiet("  Looking for your other jobs…"));
		else if (this.#others()?.open === undefined && this.#others())
			rows.push("", quiet("  Which jobs are open in other windows is not known right now."));
		if (fixed === 0 || rows.length <= height) return { rows, actions, reveal };
		// The list under the request moves by itself, so the panel has nothing to scroll the request away with.
		const room = height - fixed;
		const skip = Math.max(0, Math.min(rows.length - height, reveal[1] - fixed - Math.max(1, room - 1)));
		const shown = [...rows.slice(0, fixed), ...rows.slice(fixed + skip, fixed + skip + room)];
		const under = rows.length - skip - height;
		if (under > 0 && room > 0) shown[height - 1] = quiet(`  ↓ ${under + 1} more rows`);
		return {
			rows: shown,
			actions: actions.flatMap(action => {
				const row = action.row < fixed ? action.row : action.row - skip;
				const seen = action.row < fixed || (row >= fixed && row < height - (under > 0 ? 1 : 0));
				return seen ? [{ ...action, row }] : [];
			}),
		};
	};
}
