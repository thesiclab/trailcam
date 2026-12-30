/** Private, read-only work summaries for the terminal. Never sent to the activity publisher. */
import { realpath } from "node:fs/promises";
import { dirname } from "node:path";
import { isEnoent, isRecord } from "@thesiclab/trailcam-utils";
import type { SessionEntry } from "../session/session-entries";
import { sessionEntryLeafId } from "../session/session-entries";
import { visitEntriesFromFile } from "../session/session-loader";
import { listStatedSessionFiles, movesConversation } from "../session/session-listing";
import { canonicalTodoPhases } from "../tools/todo";
import { isTaskToolDetails } from "../task/task-details";
import type { TodoPhase } from "../tools/details/todo";
import type { HelperView } from "../ui/dock/work-shelf";
import { recoverAskHtml } from "../tools/ask";
import { parseHtmlForm } from "../tools/html-form/parse";
import { cardQuestion, fieldQuestions } from "../tools/html-form/data";
import { isReachableField } from "../ui/forms/html-form/layout";
import { PROCESS_EXIT_TOOL_RESULT } from "../session/exit-diagnostics";
import { publishedHelperRun } from "./kiosk";
import { cleanLabel, proseDecisions } from "./work-kiosk-decisions";
export { cleanLabel } from "./work-kiosk-decisions";
export interface WorkFact {
	id: string;
	title: string;
	state: string;
	finished: boolean;
	/** An observed execution, not a plan or ticket marked in progress. */
	executing?: boolean;
	/** Same observation in the optional activity feed; never matched by title or ticket. */
	feedId?: string;
	/** Opaque publisher identity on an observation read from the wall feed. */
	publisher?: string;
	refs?: string[];
}
export interface Question {
	id: string;
	text: string;
	entry?: string;
	dialog?: boolean;
	callId?: string;
	/** Index in the original form's fields (or its deck's cards), including unnamed controls. */
	control?: number;
	/** Serialized form answer key for a yes/no card; its label alone need not be unique. */
	cardName?: string;
}
export interface KioskChat {
	id: string;
	name: string;
	path?: string;
	/** Private workspace correlation, not written to the wall feed. */
	publisher?: string;
	questions?: readonly Question[];
	work?: readonly WorkFact[];
}
export type KioskJump = { page: "kiosk" } | { page: "chat"; from: string; question?: Question; helper?: string };

interface IndexedQuestion extends Question {
	unreachable?: boolean;
}
interface Decision {
	asks?: IndexedQuestion[];
	reparsedProse?: boolean;
	answer?: { id: string; excerpt: string; decisionId?: string };
	settledCall?: string;
	answeredCardsOnTimeout?: Set<string>;
	reset?: boolean;
}
function decision(entry: SessionEntry): Decision | undefined {
	if (entry.type === "reset_boundary") return { reset: true };
	if (entry.type !== "message") return;
	const m = entry.message;
	if (m.role === "user" && !m.synthetic && !m.parentIrc && m.attribution !== "agent" && m.typed !== "" && m.replyTo)
		return { answer: m.replyTo };
	if (m.role === "toolResult" && m.toolName === "ask") {
		// Exit recovery pairs a dangling tool call with a diagnostic, not an answer. Graceful
		// process shutdown can also interrupt the ask. Neither revives the tool or any grant.
		const text = m.content.length === 1 && m.content[0]?.type === "text" ? m.content[0].text : undefined;
		if (
			m.isError &&
			(text === PROCESS_EXIT_TOOL_RESULT ||
				text === "Ask input was cancelled" ||
				(isRecord(m.details) && m.details.__interrupted === true && m.details.execution === "started"))
		)
			return;
		if (isRecord(m.details) && m.details.timedOut === true && Array.isArray(m.details.answers)) {
			if (!m.details.answers.length) return;
			return {
				settledCall: m.toolCallId,
				answeredCardsOnTimeout: new Set(
					m.details.answers.flatMap(row =>
						isRecord(row) && typeof row.name === "string" && typeof row.answer === "string" && row.answer !== ""
							? [row.name]
							: [],
					),
				),
			};
		}
		return { settledCall: m.toolCallId };
	}
	if (m.role !== "assistant") return;
	const asks: IndexedQuestion[] = (entry.kioskDecisions ?? proseDecisions(m)).map((text, i) => ({
		id: `${entry.id}:${i}`,
		entry: entry.id,
		text: cleanLabel(text),
	}));
	if (m.stopReason === "toolUse")
		for (const call of m.content) {
			if (call.type !== "toolCall" || call.name !== "ask") continue;
			const html = recoverAskHtml(call.arguments);
			if (!html) continue;
			const form = parseHtmlForm(html);
			const fields = fieldQuestions(form);
			let ordinal = 0;
			const question = (control: number, label: string): Question => ({
				id: `${entry.id}:ask:${call.id}:${ordinal++}`,
				entry: entry.id,
				callId: call.id,
				control,
				text: cleanLabel(label),
			});
			for (const [control, field] of form.fields.entries()) {
				if (!field.name) continue;
				// Unreachable fields still count for saved IDs and ambiguous legacy quotations.
				const q = question(control, fields.get(field) ?? field.name);
				asks.push(isReachableField(field) ? q : { ...q, unreachable: true });
			}
			for (const [control, card] of form.cards.entries())
				if (card.name) asks.push({ ...question(control, cardQuestion(card)), cardName: card.name });
		}
	return asks.length ? { asks, reparsedProse: m.stopReason === "stop" && !entry.kioskDecisions } : undefined;
}
function unanswered(events: Iterable<Decision | undefined>): Question[] {
	const pending = new Map<string, Question>();
	// Legacy replies stored only the excerpt: two identical fields on one form were never unambiguous.
	const quoted = new Map<string, { ids: Map<string, string | null>; reparsed?: boolean }>();
	for (const event of events) {
		if (!event) continue;
		if (event.reset) {
			pending.clear();
			quoted.clear();
		}
		for (const q of event.asks ?? []) {
			if (!q.unreachable) pending.set(q.id, q);
			if (!q.entry) continue;
			let text = quoted.get(q.entry);
			if (!text) quoted.set(q.entry, (text = { ids: new Map(), reparsed: event.reparsedProse }));
			text.ids.set(q.text, text.ids.has(q.text) ? null : q.id);
		}

		if (event.settledCall)
			for (const q of pending.values()) {
				if (q.callId !== event.settledCall) continue;
				if (q.cardName && event.answeredCardsOnTimeout && !event.answeredCardsOnTimeout.has(q.cardName)) continue;
				pending.delete(q.id);
			}
		const reply = event.answer;
		if (!reply) continue;
		const source = quoted.get(reply.id);
		const exact = source?.ids.get(reply.excerpt);
		let id = reply.decisionId;
		// A reparsed prose index may have shifted. Prefer the original exact quotation to a different sibling.
		if (
			id === undefined ||
			(exact && source?.reparsed && id.startsWith(`${reply.id}:`) && /^\d+$/.test(id.slice(reply.id.length + 1)))
		)
			id = exact ?? undefined;
		if (id && pending.get(id)?.entry === reply.id) pending.delete(id);
	}
	return [...pending.values()];
}
// Entries are immutable after append. A long chat should not re-lex old Markdown on every new reply.
const knownDecision = new WeakMap<SessionEntry, Decision | undefined>();
export function pendingQuestions(branch: readonly SessionEntry[], includePrivate: boolean): Question[] {
	return unanswered(
		branch.map(entry => {
			if (!includePrivate && entry.privateTurn) return;
			if (!knownDecision.has(entry)) knownDecision.set(entry, decision(entry));
			return knownDecision.get(entry);
		}),
	);
}

/** Keep only parent pointers and candidate questions while streaming large journals. Ignore abandoned branches. */
interface Saved extends KioskChat {
	continuationOf?: string;
	latestTurn?: string;
	turns: Set<string>;
}
export async function savedKioskChat(path: string): Promise<Saved | undefined> {
	let chat: Saved | undefined;
	const nodes = new Map<
		string,
		{ parent: string | null; event: Decision | undefined; plan?: WorkFact[]; results?: WorkFact[] }
	>();
	let leaf: string | null = null;
	await visitEntriesFromFile(path, e => {
		if (e.type === "session") {
			if (e.origin) return false;
			chat = {
				id: e.id,
				name: cleanLabel(e.title || `Chat ${e.id.slice(-5)}`),
				path,
				continuationOf: e.continuationOf,
				turns: new Set(),
			};
		} else if (chat) {
			leaf = sessionEntryLeafId(e);
			// Resume matches copies against the whole journal, even across /clear or a change of branch.
			if (movesConversation(e)) {
				chat.latestTurn = e.id;
				if (chat.continuationOf) chat.turns.add(e.id);
			}
			const phases = canonicalTodoPhases(e);
			const m = e.type === "message" ? e.message : undefined;
			const results =
				m?.role === "toolResult" && m.toolName === "task" && isTaskToolDetails(m.details)
					? m.details.results.flatMap(r =>
							r && typeof r.id === "string" && typeof r.exitCode === "number"
								? [
										{
											id: `result:${e.id}:${r.id}`,
											title: cleanLabel(r.description || r.id),
											state: r.aborted
												? "cancelled"
												: r.exitCode === 0
													? "completed"
													: `failed · exit ${r.exitCode}`,
											finished: true,
										},
									]
								: [],
						)
					: undefined;
			nodes.set(e.id, {
				parent: e.parentId,
				event: decision(e),
				plan: phases && localWork(phases, []),
				results,
			});
		}
	});
	const events: (Decision | undefined)[] = [];
	let plan: WorkFact[] | undefined;
	const results: WorkFact[] = [];
	for (let at: string | null = leaf as string | null; at !== null;) {
		const n = nodes.get(at);
		if (!n) break;
		nodes.delete(at);
		events.push(n.event);
		if (n.event?.reset) break;
		plan ??= n.plan;
		if (n.results) results.push(...n.results);
		at = n.parent;
	}
	return chat && { ...chat, questions: unanswered(events.reverse()), work: [...(plan ?? []), ...results] };
}

export function localWork(phases: readonly TodoPhase[], helpers: readonly HelperView[], chat?: string): WorkFact[] {
	return [
		...phases.flatMap((phase, i) =>
			phase.tasks.map((task, j) => ({
				id: `todo:${i}:${j}`,
				title: cleanLabel(task.content),
				state: task.status.replaceAll("_", " "),
				finished: task.status === "completed" || task.status === "abandoned",
			})),
		),
		...helpers.map(h => ({
			id: `helper:${h.id}`,
			title: cleanLabel(h.description || h.id),
			state: h.status,
			executing: h.status === "running",
			feedId: h.status === "running" && chat ? publishedHelperRun(chat, h.id) : undefined,
			finished: h.status !== "running",
		})),
	];
}

/** Stat-only refresh of known journals; reread contents only when their version changes. */
export class KioskHistory {
	readonly #cache = new Map<string, { stamp: string; chat: Awaited<ReturnType<typeof savedKioskChat>> }>();
	async read(
		sessionDir: string,
		current: string | undefined,
		signal: AbortSignal,
		publish: (chats: KioskChat[]) => void,
	): Promise<KioskChat[]> {
		const found = new Set<string>();
		const chats: Saved[] = [];
		const visible = () => {
			const byId = new Map(chats.map(c => [c.id, c]));
			const hidden = new Set<string>();
			for (const c of chats) {
				const parent = c.continuationOf && byId.get(c.continuationOf);
				if (parent && parent.latestTurn && c.turns.has(parent.latestTurn)) hidden.add(parent.id);
			}
			return chats.filter(c => !hidden.has(c.id) && c.path !== current && (c.questions?.length || c.work?.length));
		};
		if (!sessionDir) return [];
		const dir = await realpath(sessionDir).catch(e => {
			if (!isEnoent(e)) throw e;
			return undefined;
		});
		if (!dir) return [];
		let nextPaint = 0;
		let failed = false;
		for (const { file, stat } of await listStatedSessionFiles({ sessionDir: dir })) {
			if (signal.aborted) return [];
			// A link in this bucket must not grant access to another project's journal.
			const physical = await realpath(file).catch(() => undefined);
			if (!physical || dirname(physical) !== dir) continue;
			if (found.has(physical)) continue;
			found.add(physical);
			const stamp = `${stat.mtimeMs}:${stat.size}`;
			let cached = this.#cache.get(physical);
			if (cached?.stamp !== stamp) {
				try {
					const chat = await savedKioskChat(physical);
					cached = { stamp, chat };
					this.#cache.set(physical, cached);
				} catch (e) {
					if (!isEnoent(e)) failed = true;
					continue;
				}
			}
			if (cached.chat) chats.push(cached.chat);
			if (performance.now() >= nextPaint && chats.length) {
				publish(visible());
				nextPaint = performance.now() + 500;
			}
		}
		for (const file of this.#cache.keys()) if (!found.has(file)) this.#cache.delete(file);
		const result = visible();
		if (failed) {
			publish(result);
			throw Error("Some saved chats could not be read.");
		}
		return result;
	}
}
