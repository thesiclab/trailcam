/** The Project Manager's queue as a page inside Kiosk: its order, holds, focus and open questions. */
import { type Accessor, signal } from "@thesiclab/trailcam-tui";
import { truncate, wrap } from "@thesiclab/trailcam-tui/text/width";
import type { ProjectBoardCommand, ProjectQueueView } from "../../trailcam/project-manager";
import {
	heldReason,
	type ProjectRequest,
	type ProjectSnapshot,
	type ProjectTrigger,
	stepAuthority,
} from "../../trailcam/project-manager/domain";
import { cleanLabel } from "../../trailcam/work-kiosk";
import type { PageBody, ScenePage } from "./page";

interface Action {
	/** Stays the same when the queue moves, so the marker does too. */
	readonly key: string;
	readonly name: string;
	readonly command: ProjectBoardCommand;
}

const REFRESH_MS = 3000;
const UNREADABLE = "Could not read the Project Manager queue.";
const next = ({ event, checkAt }: ProjectTrigger): string => `${event}${checkAt ? ` (check ${checkAt})` : ""}`;
const waiting = (request: ProjectRequest) =>
	request.status === "open" ? request.questions.filter(question => !question.answer) : [];

export class ProjectBoard {
	readonly #snapshot = signal<ProjectSnapshot | undefined>(undefined);
	readonly #pick = signal("");
	readonly #action = signal("");
	readonly #note = signal("");
	#busy = false;

	constructor(
		/** Undefined while the Project Manager is off or the chat is shared. */
		private readonly queue: Accessor<ProjectQueueView | undefined>,
		/** This chat already shows a dialog, which would cover the one for an answer. */
		private readonly covered: Accessor<boolean>,
	) {}

	/** The queue to show; undefined hides the board and its link. */
	readonly #shown = (): ProjectSnapshot | undefined => (this.queue() ? this.#snapshot() : undefined);
	readonly available = (): boolean => this.#shown() !== undefined;

	/** What the link in Kiosk says about the queue. */
	readonly summary = (): string => {
		const requests = this.#shown()?.requests ?? [];
		const open = requests.filter(request => request.status === "open").length;
		const asks = requests.flatMap(waiting).length;
		return `${open} open${asks ? `, ${asks} need${asks === 1 ? "s" : ""} you` : ""}`;
	};

	/** Follows the queue while Kiosk is on screen. */
	open(): () => void {
		let timer: ReturnType<typeof setTimeout> | undefined;
		let closed = false;
		const follow = async () => {
			await this.#read();
			if (!closed) timer = setTimeout(follow, REFRESH_MS);
		};
		void follow();
		return () => {
			closed = true;
			clearTimeout(timer);
		};
	}

	async #read(): Promise<void> {
		try {
			const snapshot = await this.queue()?.snapshot();
			if (snapshot?.revision !== this.#snapshot.peek()?.revision) this.#snapshot.set(snapshot);
			if (this.#note.peek() === UNREADABLE) this.#note.set("");
		} catch {
			this.#note.set(UNREADABLE);
		}
	}

	/** Open requests in the order they are worked on, then the closed ones. */
	#requests(): ProjectRequest[] {
		const all = this.#shown()?.requests ?? [];
		return [...all.filter(request => request.status === "open"), ...all.filter(request => request.status !== "open")];
	}

	#at(requests: readonly ProjectRequest[]): number {
		return Math.max(
			0,
			requests.findIndex(request => request.id === this.#pick()),
		);
	}

	#actions(requests: readonly ProjectRequest[], at: number): Action[] {
		const request = requests[at];
		if (request?.status !== "open") return [];
		const requestId = request.id;
		const above = requests[at - 1];
		const below = requests[at + 1];
		const focus = this.#shown()?.focus;
		const actions: Action[] = waiting(request).map(question => ({
			key: `answer:${question.id}`,
			name: `Answer: ${question.prompt}`,
			command: { type: "answer", requestId, questionId: question.id },
		}));
		if (above)
			actions.push({ key: "up", name: "Move up", command: { type: "prioritize", requestId, before: above.id } });
		if (below?.status === "open")
			actions.push({
				key: "down",
				name: "Move down",
				command: { type: "prioritize", requestId: below.id, before: requestId },
			});
		actions.push(
			request.hold === undefined
				? { key: "hold", name: "Hold", command: { type: "hold", requestId, reason: "Held by operator" } }
				: { key: "hold", name: "Resume", command: { type: "hold", requestId } },
		);
		if (focus?.length !== 1 || focus[0] !== requestId)
			actions.push({ key: "only", name: "Only this request", command: { type: "focus", requestIds: [requestId] } });
		if (focus) actions.push({ key: "all", name: "All requests", command: { type: "focus" } });
		return actions;
	}

	#chosen(actions: readonly Action[]): number {
		return Math.max(
			0,
			actions.findIndex(action => action.key === this.#action()),
		);
	}

	#select(request: ProjectRequest | undefined): void {
		if (!request) return;
		this.#pick.set(request.id);
		this.#action.set("");
		this.#note.set("");
	}

	async #run(request: ProjectRequest, action: Action): Promise<void> {
		const queue = this.queue();
		const revision = this.#snapshot.peek()?.revision;
		if (this.#busy || !queue || revision === undefined) return;
		this.#pick.set(request.id);
		this.#action.set(action.key);
		if (action.command.type === "answer" && this.covered()) {
			this.#note.set("This chat has an open question. Answer that one first.");
			return;
		}
		this.#busy = true;
		this.#note.set("");
		let note = "";
		try {
			const outcome = await queue.control(action.command, revision);
			if (outcome === "declined") note = "Nothing changed.";
			else if (outcome === "changed")
				note = "The queue changed, so nothing was saved. This is the latest; try again.";
		} catch (error) {
			note = error instanceof Error ? error.message : "Could not change the queue.";
		}
		await this.#read();
		if (note) this.#note.set(note);
		this.#busy = false;
	}

	readonly stamp = (): { left: string[]; right: string[] } => ({
		left: [`Project Manager  ${this.summary()}`, "Project Manager"],
		right: ["↑↓ requests · ←→ actions · Enter run · Esc back", "Enter run · Esc back", "Esc back"],
	});

	readonly key: NonNullable<ScenePage["key"]> = key => {
		const requests = this.#requests();
		const at = this.#at(requests);
		const actions = this.#actions(requests, at);
		const chosen = this.#chosen(actions);
		switch (key.id) {
			case "up":
			case "down":
				this.#select(requests[at + (key.id === "up" ? -1 : 1)]);
				return true;
			case "left":
			case "right": {
				const action = actions[chosen + (key.id === "left" ? -1 : 1)];
				if (action) this.#action.set(action.key);
				return true;
			}
			case "enter":
				if (actions[chosen]) void this.#run(requests[at]!, actions[chosen]);
				return true;
			default:
				return false;
		}
	};

	#details(snapshot: ProjectSnapshot, request: ProjectRequest): string[] {
		const lines: string[] = [];
		if (request.reason) lines.push(request.reason);
		if (request.status === "open") {
			const held = heldReason(snapshot, request);
			if (held) lines.push(`On hold: ${held}`);
			lines.push(`Owner: ${request.owner} · Next: ${next(request.trigger)}`);
			for (const step of request.steps)
				if (!step.supersededBy)
					lines.push(
						`Step ${step.id} (${step.kind}, ${stepAuthority(request, step)}): ${step.owner} · ${step.state === "failed" ? step.failure : next(step.trigger)}`,
					);
			for (const question of request.questions)
				if (question.answer && !question.received)
					lines.push(`Answer recorded; ${question.owner} has not confirmed it yet: ${question.prompt}`);
		}
		for (const { description, evidence } of request.criteria)
			lines.push(evidence ? `✓ ${description} · ${evidence.reference}` : `○ ${description}`);
		if (request.lastVerified)
			lines.push(`Last verified: ${request.lastVerified.summary} (${request.lastVerified.reference})`);
		return lines;
	}

	readonly body: ScenePage["body"] = ({ width, theme }) => {
		const snapshot = this.#shown();
		const queue = this.queue();
		if (!snapshot || !queue) return { rows: [] };
		const label = (text: string) => cleanLabel(queue.redact(text));
		const quiet = (text: string) => theme.fg("muted", text);
		const rows: string[] = [];
		const clicks: NonNullable<PageBody["actions"]>[number][] = [];
		const add = (text: string, run?: () => void) => {
			if (run) clicks.push({ row: rows.length, col: 0, width, run });
			rows.push(truncate(text, width));
		};
		const note = this.#note();
		if (note) {
			for (const line of wrap(label(note), width)) add(theme.fg("warning", line));
			add("");
		}
		const requests = this.#requests();
		if (!requests.length) add(quiet("The queue is empty. Ask for work with @pm."));
		const at = this.#at(requests);
		const actions = this.#actions(requests, at);
		const chosen = this.#chosen(actions);
		let reveal: PageBody["reveal"];
		for (const [i, request] of requests.entries()) {
			if (request.status !== "open" && requests[i - 1]?.status !== request.status) {
				if (i) add("");
				add(theme.style("strong", theme.fg("accent", request.status === "completed" ? "Completed" : "Canceled")));
			}
			const from = rows.length;
			const select = () => this.#select(request);
			const asks = waiting(request).length;
			const held = request.status === "open" && heldReason(snapshot, request) !== undefined;
			const facts = [asks ? theme.fg("warning", "needs you") : "", held ? quiet("on hold") : ""].filter(Boolean);
			const title = `${request.status === "open" ? `${i + 1}. ` : ""}${label(request.title)}`;
			const tail = facts.length ? ` · ${facts.join(" · ")}` : "";
			if (i !== at) {
				add(`  ${title}${tail}`, select);
				continue;
			}
			const lines = wrap(title, Math.max(1, width - 2));
			for (const [n, line] of lines.entries())
				add(
					`${n ? "  " : theme.fg("accent", "› ")}${theme.style("strong", line)}${n === lines.length - 1 ? tail : ""}`,
					select,
				);
			for (const detail of this.#details(snapshot, request))
				for (const line of wrap(label(detail), Math.max(1, width - 4))) add(`    ${quiet(line)}`, select);
			for (const [n, action] of actions.entries())
				for (const [k, line] of wrap(label(action.name), Math.max(1, width - 6)).entries())
					add(
						`    ${k ? " " : n === chosen ? theme.fg("accent", "→") : "·"} ${line}`,
						() => void this.#run(request, action),
					);
			reveal = [from, rows.length];
		}
		return { rows, actions: clicks, reveal };
	};
}
