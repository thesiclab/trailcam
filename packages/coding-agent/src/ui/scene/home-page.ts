/**
 * Home: every job, what needs the user first. A job is a saved session. What another window does right
 * now is only known when that window shares it (`/collab`), so an open one says no more than that.
 */
import { type Accessor, computed, signal } from "@thesiclab/trailcam-tui";
import { padTo, truncate, visibleWidth, wrap } from "@thesiclab/trailcam-tui/text/width";
import { formatAge } from "@thesiclab/trailcam-utils/format";
import * as path from "node:path";
import type { CollabHostSnapshot } from "../../collab/registry";
import type { SessionInfo } from "../../session/session-listing";
import { sessionDisplayName } from "../../session/session-listing";
import { MARKS, type StepStatus, THEME_TONES } from "./horizon";
import type { PageBody, ScenePage } from "./page";

/** The chat this window has open. */
export interface OpenJob {
	readonly id: string;
	readonly name: string;
	readonly cwd: string;
	readonly state: "waiting" | "running" | "resting";
	/** What it does or did last, in words. */
	readonly said: string;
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
	readonly version: Accessor<string>;
	/** The newest saved sessions, newest first. */
	sessions(): Promise<readonly SessionInfo[]>;
	others(ids: readonly string[]): Promise<OtherWindows>;
	/** Open `session`, or show the chat when it is the open one. */
	open(session: SessionInfo | undefined): void;
	/** `session` is open in another window. */
	refuse(name: string): void;
}

interface Row {
	readonly id: string;
	readonly name: string;
	readonly section: "Needs you" | "Running" | "Open in another window" | "Resting";
	readonly status: StepStatus;
	readonly said: string;
	readonly fact: string;
	readonly project: string;
	readonly size: number;
	readonly session?: SessionInfo;
	readonly elsewhere?: boolean;
}

const SECTIONS = ["Needs you", "Running", "Open in another window", "Resting"] as const;
/** How a saved session ended, where that is worth a word. */
const ENDS: Readonly<Record<string, readonly [StepStatus, string]>> = {
	error: ["failed", "failed"],
	aborted: ["cancelled", "stopped"],
	interrupted: ["cancelled", "cut off"],
	pending: ["cancelled", "no reply"],
};
/** How often the other windows are asked, and every how many times the sessions are read again. */
const TICK_MS = 5000;
const REREAD = 6;
const NAMES = 28;

/** One line of a reply, without its Markdown marks. */
const plain = (text: string): string => text.replace(/\*\*|`/g, "").replace(/\s+/g, " ");

export class HomePage implements ScenePage {
	readonly #sessions = signal<readonly SessionInfo[] | undefined>(undefined);
	readonly #others = signal<OtherWindows | undefined>(undefined);
	readonly #error = signal<string | undefined>(undefined);
	/** Picked by id: the list moves under it. */
	readonly #pick = signal<string | undefined>(undefined);
	readonly #rows: Accessor<readonly Row[]>;

	constructor(private readonly source: HomeSource) {
		this.#rows = computed(() => {
			const current = source.current();
			const { open, hosts = [] } = this.#others() ?? {};
			const rows: Row[] = [
				{
					id: current.id,
					name: current.name,
					section: current.state === "waiting" ? "Needs you" : current.state === "running" ? "Running" : "Resting",
					status: current.state === "resting" ? "done" : current.state,
					said: current.said,
					fact: current.state === "waiting" ? "needs you" : "this window",
					project: path.basename(current.cwd),
					size: 1,
				},
			];
			for (const session of this.#sessions() ?? []) {
				if (session.id === current.id) continue;
				const host = hosts.find(({ sessionId }) => sessionId === session.id);
				const elsewhere = host !== undefined || open?.has(session.id) === true;
				const end = elsewhere ? undefined : ENDS[session.status ?? ""];
				const waits = host?.inputRequired === true;
				const runs = host?.busy === true;
				const age = formatAge((Date.now() - session.modified.getTime()) / 1000);
				rows.push({
					id: session.id,
					name: sessionDisplayName(session),
					section: waits ? "Needs you" : runs ? "Running" : elsewhere ? "Open in another window" : "Resting",
					status: waits ? "waiting" : runs ? "running" : (end?.[0] ?? "done"),
					said: session.lastReply ?? session.lastPrompt ?? "",
					fact: waits ? "needs you" : runs ? "running" : elsewhere ? "open" : end ? `${end[1]} ${age}` : age,
					project: path.basename(session.cwd),
					size: Math.min(1, Math.log10(Math.max(1000, session.size) / 1000) / 4),
					session,
					elsewhere,
				});
			}
			return SECTIONS.flatMap(section => rows.filter(row => row.section === section));
		});
	}

	readonly #at = (): number =>
		Math.max(
			0,
			this.#rows().findIndex(({ id }) => id === this.#pick()),
		);

	readonly stand = {
		count: () => this.#rows().length,
		picked: this.#at,
		current: () => this.#rows().findIndex(({ session }) => !session),
		view: (index: number) => {
			const { name, fact, status, size } = this.#rows()[index]!;
			return { name, fact, status, size, grown: 1, lit: status === "waiting", shape: "pines" as const };
		},
		pick: (index: number) => this.#pick.set(this.#rows()[index]?.id),
	};

	open(): () => void {
		let closed = false;
		let ticks = 0;
		let timer: NodeJS.Timeout | undefined;
		const read = async (): Promise<void> => {
			try {
				if (ticks++ % REREAD === 0) this.#sessions.set(await this.source.sessions());
				const others = await this.source.others(this.#sessions.peek()?.map(({ id }) => id) ?? []);
				if (closed) return;
				this.#others.set(others);
				this.#error.set(undefined);
			} catch (error) {
				this.#error.set(error instanceof Error ? error.message : String(error));
			}
			if (!closed) timer = setTimeout(read, TICK_MS);
		};
		void read();
		return () => {
			closed = true;
			clearTimeout(timer);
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
		else this.source.open(row.session);
	}

	body: ScenePage["body"] = ({ width, theme }) => {
		const quiet = (text: string): string => theme.fg("muted", text);
		const strong = (text: string): string => theme.style("strong", text);
		const rows = [`${strong("Trailcam")}  ${quiet(`${this.source.version()}, by The SiC Lab`)}`, ""];
		const actions: NonNullable<PageBody["actions"]>[number][] = [];
		const list = this.#rows();
		const picked = this.#at();
		const wide = width >= 84;
		let reveal: readonly [number, number] = [0, 0];
		if (!list.some(({ section }) => section === "Needs you")) rows.push(quiet("  Nothing needs you."));
		let section = "";
		list.forEach((row, index) => {
			if (row.section !== section) {
				if (rows.at(-1) !== "") rows.push("");
				section = row.section;
				rows.push(`  ${section === "Needs you" ? theme.fg("warning", section) : quiet(section)}`);
			}
			const mine = index === picked;
			const right = [row.project, row.fact].filter(Boolean).join("  ");
			const names = wide ? NAMES : Math.max(8, width - visibleWidth(right) - 6);
			const name = strong(truncate(row.name, names));
			let line = `${mine ? theme.fg("accent", "› ") : "  "}${theme.fg(THEME_TONES[row.status], MARKS[row.status])} ${padTo(mine ? theme.fg("accent", name) : name, names)}  `;
			if (wide) line += truncate(plain(row.said), Math.max(0, width - visibleWidth(line + right) - 2));
			if (mine) reveal = [index === 0 ? 0 : rows.length, rows.length + 1];
			actions.push({ row: rows.length, col: 0, width, run: () => this.#go(row) });
			rows.push(`${padTo(line, width - visibleWidth(right))}${quiet(right)}`);
		});
		const error = this.#error();
		if (error) rows.push("", theme.fg("error", `Could not read all jobs: ${error}`));
		else if (!this.#sessions()) rows.push("", quiet("  Looking for your other jobs…"));
		else if (this.#others()?.open === undefined && this.#others())
			rows.push("", quiet("  Which jobs are open in other windows is not known right now."));
		rows.push(
			"",
			...wrap(
				quiet(
					"↑↓ choose · Enter open · type to start a new job · F2 next tab · F4 back to the chat · /resume finds older jobs",
				),
				width,
			),
		);
		return { rows, actions, reveal };
	};
}
