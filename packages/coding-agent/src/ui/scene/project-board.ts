/** The Project Manager's queue as a page inside Kiosk: its order, holds, focus and open questions. */
import { type Accessor, createRoot, signal, structuralEffect } from "@thesiclab/trailcam-tui";
import { truncate, visibleWidth, wrap } from "@thesiclab/trailcam-tui/text/width";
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
/** Fewer columns of a title say too little: its marks then stand below it. */
const TITLE_MIN = 10;
const UNREADABLE = "Could not read the Project Manager queue.";
const BLOCKED = "This chat has an open question. Answer that one first.";
const COVERED =
	"Your answer is not saved yet. First answer the approval or question that is open in this chat, then confirm your answer.";
const next = ({ event, checkAt }: ProjectTrigger): string => `${event}${checkAt ? ` (check ${checkAt})` : ""}`;
const waiting = (request: ProjectRequest) =>
	request.status === "open" ? request.questions.filter(question => !question.answer) : [];

export class ProjectBoard {
	readonly #snapshot = signal<ProjectSnapshot | undefined>(undefined);
	readonly #pick = signal("");
	readonly #action = signal("");
	readonly #note = signal("");
	readonly #unreadable = signal(false);
	/** An answer is typed or waits for its confirmation. */
	readonly #answering = signal(false);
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

	/** Why the queue shown may be missing or old. */
	readonly problem = (): string => (this.queue() && this.#unreadable() ? UNREADABLE : "");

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
		// The message names one dialog: it goes when that dialog closes, or when the user leaves to answer it.
		const unblock = () => {
			if (this.#note.peek() === BLOCKED) this.#note.set("");
		};
		const stop = createRoot(dispose => {
			structuralEffect(() => {
				if (!this.covered()) unblock();
			});
			return dispose;
		});
		return () => {
			closed = true;
			clearTimeout(timer);
			stop();
			unblock();
		};
	}

	async #read(): Promise<void> {
		try {
			const snapshot = await this.queue()?.snapshot();
			if (snapshot?.revision !== this.#snapshot.peek()?.revision) this.#snapshot.set(snapshot);
			this.#pin();
			this.#unreadable.set(false);
		} catch {
			this.#unreadable.set(true);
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

	/** Names what the marker is on, so a queue that moves does not slide another request or action under it. */
	#pin(): void {
		const requests = this.#requests();
		if (!requests.some(request => request.id === this.#pick.peek())) {
			this.#pick.set(requests[0]?.id ?? "");
			this.#action.set("");
		}
		if (!this.#action.peek()) this.#action.set(this.#actions(requests, this.#at(requests))[0]?.key ?? "");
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

	/** -1 once the marked action is gone: pressing Enter again must not run its neighbor. */
	#chosen(actions: readonly Action[]): number {
		return actions.findIndex(action => action.key === this.#action());
	}

	#select(request: ProjectRequest | undefined): void {
		if (!request) return;
		this.#pick.set(request.id);
		this.#action.set("");
		this.#note.set("");
		this.#pin();
	}

	async #run(request: ProjectRequest, action: Action): Promise<void> {
		const queue = this.queue();
		const revision = this.#snapshot.peek()?.revision;
		if (!queue || revision === undefined) return;
		if (this.#busy) {
			this.#note.set("Your last action is not finished yet.");
			return;
		}
		this.#pick.set(request.id);
		this.#action.set(action.key);
		if (action.command.type === "answer" && this.covered()) {
			this.#note.set(BLOCKED);
			return;
		}
		this.#busy = true;
		this.#answering.set(action.command.type === "answer");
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
		this.#answering.set(false);
		this.#note.set(note);
		await this.#read();
		this.#busy = false;
	}

	/** What to tell the operator now. */
	#messages(): string[] {
		return [this.#answering() && this.covered() ? COVERED : this.#note(), this.problem()].filter(Boolean);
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
				const action = actions[chosen < 0 ? 0 : chosen + (key.id === "left" ? -1 : 1)];
				if (action) this.#action.set(action.key);
				this.#note.set("");
				return true;
			}
			case "enter":
				if (actions[chosen]) void this.#run(requests[at]!, actions[chosen]);
				else if (actions.length) this.#note.set("Pick an action with ←→ first.");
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

	readonly body: ScenePage["body"] = ({ width, height, theme }) => {
		const snapshot = this.#shown();
		const queue = this.queue();
		if (!snapshot || !queue) return { rows: [] };
		const label = (text: string) => cleanLabel(queue.redact(text), Infinity);
		const quiet = (text: string) => theme.fg("muted", text);
		const rows: string[] = [];
		const clicks: NonNullable<PageBody["actions"]>[number][] = [];
		const add = (text: string, run?: () => void) => {
			if (run) clicks.push({ row: rows.length, col: 0, width, run });
			rows.push(truncate(text, width));
		};
		const notes = this.#messages().flatMap(message => wrap(label(message), Math.max(1, width - 4)));
		const requests = this.#requests();
		if (!requests.length)
			for (const line of [...notes, "The queue is empty. Ask for work with @pm."]) add(quiet(line));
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
			const room = width - 2 - visibleWidth(tail);
			const addFacts = () => {
				const line = facts.join(" · ");
				for (const fact of visibleWidth(line) <= width - 4 ? [line] : facts) add(`    ${fact}`, select);
			};
			if (i !== at) {
				const beside = !facts.length || room >= TITLE_MIN;
				add(beside ? `  ${truncate(title, room)}${tail}` : `  ${title}`, select);
				if (!beside) addFacts();
				continue;
			}
			const lines = wrap(title, Math.max(1, width - 2));
			const beside = visibleWidth(lines.at(-1) ?? "") <= room;
			for (const [n, line] of lines.entries())
				add(
					`${n ? "  " : theme.fg("accent", "› ")}${theme.style("strong", line)}${beside && n === lines.length - 1 ? tail : ""}`,
					select,
				);
			if (!beside) addFacts();
			// What Enter did and does stays next to the title; long details scroll below.
			let shown: [from: number, to: number] = [rows.length, rows.length + notes.length];
			for (const line of notes) add(`    ${theme.fg("warning", line)}`);
			for (const [n, action] of actions.entries()) {
				const first = rows.length;
				for (const [k, line] of wrap(label(action.name), Math.max(1, width - 6)).entries())
					add(
						`    ${k ? " " : n === chosen ? theme.fg("accent", "→") : "·"} ${line}`,
						() => void this.#run(request, action),
					);
				if (n === chosen && !notes.length) shown = [first, rows.length];
			}
			const end = rows.length;
			for (const detail of this.#details(snapshot, request))
				for (const line of wrap(label(detail), Math.max(1, width - 4))) add(`    ${quiet(line)}`);
			// The pane covers its last row while more rows follow, so each range keeps one spare.
			const fitting = [rows.length, end, shown[1]].find(to => to - from < height);
			reveal = fitting === undefined ? [shown[0], shown[1] + 1] : [from, fitting + 1];
		}
		return { rows, actions: clicks, reveal: reveal && [reveal[0], Math.min(rows.length, reveal[1])] };
	};
}
