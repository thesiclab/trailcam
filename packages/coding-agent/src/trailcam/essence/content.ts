import { withFileLock } from "@thesiclab/trailcam-utils/file-lock";
import { EssenceClient, EssenceError, fitsRequest, type Operation } from "./client";
import type { Candidate, Turn } from "./page-picker";

export const kinds = {
	portrait: "Portrait",
	stories: "Stories",
	landscape: "Landscapes",
	stroke: "Strokes",
	brush: "Brushes",
	month: "Monthly sketches",
} as const;
/** The kinds with a list of their own; cards and history go by their landscape's name. */
export type ListedKind = keyof typeof kinds;
export type Kind = ListedKind | "cards" | "history";
/** The moments a card's `Before:` line can name. */
export type Moment = "merge" | "build" | "orders";
export type ContentOperation =
	| "browse.list"
	| "browse.read"
	| "browse.edit"
	| "browse.triggers"
	| "browse.search"
	| "portrait.setName"
	| "sketch.append"
	| "memory.save"
	| "scrapbook.add"
	| "scrapbook.list"
	| "scrapbook.remove"
	| "context.select"
	| "cards.before";
/** One change of a landscape, stroke or brush (companion `memorySave` v1). */
export type PageChange = { create: string } | { replace: Replacement } | { remove: true };
export type Replacement = { old: string; new: string };
/** The whole lines that a replacement changes, as they were and as they will be. */
export type ChangedLines = { before: string; after: string };
/** What the agent reads when a replacement does not fit the page, or no longer. */
export const readAgain =
	"Nothing was saved: the old text is not on the page exactly once, or its lines changed after they were checked. Read the page with essence_read, then send the change again.";
/** A trimmed line of a landscape that says nothing by itself: blank, a heading, or a header line as Essence writes it. */
const noText = /^(?:#{1,6}(?:\s.*)?|(?:Last updated|Triggers|About):.*)?$/;
/** What the agent reads when a replacement would leave a landscape with nothing but such lines. */
const useRemove =
	"Nothing was saved: this change would leave the landscape without any text. To take the landscape away, send remove: true instead; Trailcam then asks the person.";
/** The lines that notes-guard checked, by {@link checkedKey}: the hook runs for every call of a reply before any of them saves. */
export const checkedLines = new Map<string, ChangedLines>();
export const checkedKey = (sessionId: string, toolCallId: string) => `${sessionId}\0${toolCallId}`;
/** What {@link ChangedLines} a replacement makes. Undefined when `old` is not in `page` exactly once. */
export function changedLines(page: string, { old, new: added }: Replacement): ChangedLines | undefined {
	const at = page.indexOf(old);
	if (at < 0 || page.indexOf(old, at + 1) >= 0) return undefined;
	return linesBetween(page, page.slice(0, at) + added + page.slice(at + old.length));
}
/** The whole lines from the first to the last one that differs between two texts of a page. */
export function linesBetween(old: string, next: string): ChangedLines {
	const was = old.split("\n");
	const will = next.split("\n");
	const most = Math.min(was.length, will.length);
	let start = 0;
	while (start < most && was[start] === will[start]) start++;
	let end = 0;
	while (end < most - start && was.at(-1 - end) === will.at(-1 - end)) end++;
	const changed = (lines: string[]) => lines.slice(start, lines.length - end).join("\n");
	return { before: changed(was), after: changed(will) };
}
export type LoadEvent = "start" | "resume" | "switch" | "compact" | "input";
/** One loose note of one chat (companion `scrapbook` v1). */
export type ScrapbookNote = { id: string; sessionId: string; time: string; text: string };
export type Item = { id: string; title: string; triggers?: string[] };
/** One matching line, quoted exactly (≤240 characters) with where it is. */
export type Match = {
	id: string;
	file: string;
	line: number;
	section: string | null;
	quote: string;
	truncated: boolean;
};
export type SearchPage = { items: Match[]; next: number | null; status: "matches" | "no_match" | "end" };
/** One section with the asked heading: its heading's line, one page of text, and where the whole file goes on. */
export type Section = { line: number; cursor: number; text: string; truncated: boolean };
export const budget = 16_384;
export function invalid(): never {
	throw new EssenceError("transport");
}
function obj(v: unknown): Record<string, unknown> {
	if (!v || typeof v !== "object" || Array.isArray(v)) invalid();
	return v as Record<string, unknown>;
}
export function kindOf(id: string): Kind | undefined {
	if (id === "portrait" || id === "stories") return id;
	return /^(landscape|stroke|brush|month|cards|history):[\w.-]{1,160}$/u.exec(id)?.[1] as Kind | undefined;
}
function identifier(v: unknown): string {
	return typeof v === "string" && kindOf(v) ? v : invalid();
}
function next(v: unknown, at: number) {
	return v === null || (typeof v === "number" && Number.isSafeInteger(v) && v > at) ? v : invalid();
}
function digest(v: unknown) {
	return typeof v === "string" && /^[a-f0-9]{64}$/.test(v) ? v : invalid();
}
export function display(s: string) {
	return s.replace(/\r\n/g, "\n").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, c => (c === "\n" || c === "\t" ? c : "�"));
}
const flat = (s: string) => display(s).replace(/\s/gu, " ");
/**
 * One search page as plain text for the model and the reader: exact quotes grouped by file and section.
 * Every match is listed, so notes that disagree all appear; nothing is picked or summarized.
 * `openable`: the companion opens a section by heading (`sectionRead` v1), so each group says how.
 */
export function searchText(query: string, page: SearchPage, openable = false): string {
	const q = flat(query);
	if (page.status === "no_match") return `No memory matches “${q}”.`;
	if (page.status === "end") return `No more matches for “${q}”.`;
	const groups = new Map<string, Match[]>();
	for (const m of page.items) {
		const where = m.section === null ? flat(m.file) : `${flat(m.file)} § ${flat(m.section)}`;
		const group = groups.get(where);
		if (group) group.push(m);
		else groups.set(where, [m]);
	}
	const lines = [`Exact quotes for “${q}”, by file and section:`];
	for (const [where, matches] of groups) {
		lines.push("", where);
		const { id, section } = matches[0]!;
		if (openable)
			lines.push(`  open: essence_read id ${id}${section === null ? "" : `, section “${flat(section)}”`}`);
		for (const m of matches) lines.push(`  line ${m.line}: ${flat(m.quote)}${m.truncated ? " [shortened]" : ""}`);
	}
	if (groups.size > 1)
		lines.push("", `Found in ${groups.size} places. They may disagree: give each one, do not pick.`);
	if (page.next !== null) lines.push("", `(more: cursor ${page.next})`);
	return lines.join("\n");
}
/** The first line of an Identity's text, with its value. `portrait.setName` changes only the value (`userName` v1). */
export const nameLine = /^\*\*The user's name:\*\* (.*)/;
/** How the companion picks the landscape for a message (companion `landscapeShortlist` v1). */
export interface Ranking {
	/** Also return the pages worth asking a model about. */
	shortlist?: boolean;
	conversation?: readonly Turn[];
	/** The counted pages an earlier reply returned, so the companion need not count them again. */
	counts?: string;
	/** Return this page instead of the companion's own pick. */
	landscape?: string;
}
/** Owner-inspectable portions are named by their actual native id, never a file path or inferred title. */
export function inspectablePortion(
	id: string,
	text: string,
	rules: string | undefined,
	mask: (value: string) => string,
) {
	if (
		!["landscape", "cards", "stroke", "month"].includes(kindOf(id) ?? "") ||
		id.replace(/^cards:/, "landscape:") === rules ||
		!text.trim() ||
		display(text) !== text ||
		/\$\$SEC\d+\$\$/i.test(text) ||
		mask(id) !== id ||
		mask(text) !== text
	)
		return;
	return { name: id, text };
}

export function isEditablePage(id: string): boolean {
	const kind = kindOf(id);
	return kind === "landscape" || kind === "stroke" || kind === "month";
}

export class Content {
	constructor(
		private client: EssenceClient,
		private path: string,
		private lockFile: string | undefined,
		private check: (write: boolean) => void,
	) {}
	/** `first` runs under the same lock as the write. */
	private async call(
		op: Operation,
		args: Record<string, unknown>,
		write = false,
		first?: () => Promise<void>,
		signal?: AbortSignal,
	) {
		const invoke = async () => {
			await first?.();
			this.check(write);
			// A dispatched atomic write must finish. Closing the tab cancels only undispatched attempts.
			const value = await this.client.request(
				op,
				{ ...args, path: this.path },
				write ? undefined : signal,
				write && signal ? { signal, check: () => this.check(true) } : undefined,
			);
			this.check(false);
			return obj(value);
		};
		return write && this.lockFile ? withFileLock(this.lockFile, invoke) : invoke();
	}
	/** Inspect only the still-authorized store, including when a capability check just yielded. */
	async inspect() {
		this.check(false);
		const info = await this.client.inspect(this.path);
		this.check(false);
		return info;
	}
	async list(kind: ListedKind, cursor: number) {
		const res = await this.call("browse.list", { kind, cursor });
		if (!Array.isArray(res.items)) invalid();
		const items: Item[] = res.items.map(v => {
			const { id, title, triggers } = obj(v);
			if (
				kindOf(identifier(id)) !== kind ||
				typeof title !== "string" ||
				(triggers !== undefined && !(Array.isArray(triggers) && triggers.every(t => typeof t === "string")))
			)
				invalid();
			return {
				id: identifier(id),
				title,
				triggers: triggers as string[] | undefined,
			};
		});
		const activeMonth = res.activeMonth;
		if (
			activeMonth !== undefined &&
			activeMonth !== null &&
			(typeof activeMonth !== "string" || kindOf(activeMonth) !== "month")
		)
			invalid();
		return { items, next: next(res.nextCursor, cursor), ...(activeMonth !== undefined && { activeMonth }) };
	}
	/** Whole-word, case-insensitive search of the store's notes (companion `localSearch` v1). */
	async search(query: string, cursor: number): Promise<SearchPage> {
		const res = await this.call("browse.search", { query, ...(cursor && { cursor }) });
		const status = res.status;
		if (
			!Array.isArray(res.items) ||
			res.items.length > 12 ||
			(status !== "matches" && status !== "no_match" && status !== "end")
		)
			invalid();
		const items = res.items.map((v): Match => {
			const { id, file, line, section, quote, truncated } = obj(v);
			if (
				typeof file !== "string" ||
				typeof line !== "number" ||
				!Number.isSafeInteger(line) ||
				line < 1 ||
				(section !== null && typeof section !== "string") ||
				typeof quote !== "string" ||
				typeof truncated !== "boolean"
			)
				invalid();
			return { id: identifier(id), file, line, section, quote, truncated };
		});
		if ((status === "matches") !== items.length > 0) invalid();
		return { items, next: next(res.nextCursor, cursor), status };
	}
	/** Every section of `id` whose heading reads `heading`, as search reports it (companion `sectionRead` v1). */
	async section(id: string, heading: string, ages = false): Promise<Section[]> {
		const res = await this.call("browse.read", { id, section: heading, ...(ages && { ages }) });
		if (res.id !== id || !Array.isArray(res.sections)) invalid();
		return res.sections.map((v): Section => {
			const { line, cursor, text, truncated } = obj(v);
			if (
				typeof line !== "number" ||
				!Number.isSafeInteger(line) ||
				line < 1 ||
				typeof cursor !== "number" ||
				!Number.isSafeInteger(cursor) ||
				cursor < 0 ||
				typeof text !== "string" ||
				typeof truncated !== "boolean"
			)
				invalid();
			return { line, cursor, text: display(text), truncated };
		});
	}
	/** `ages`: each dated line of a landscape or card also says how long ago it was written (companion `cards` v1). */
	async read(id: string, cursor: number, query?: string, ages = false) {
		const res = await this.call("browse.read", {
			id,
			cursor,
			...(query && { query }),
			...(ages && { ages }),
		});
		if (res.id !== id || typeof res.text !== "string") invalid();
		const links = res.links ?? [];
		if (!Array.isArray(links)) invalid();
		const triggers = res.triggers;
		if (triggers !== undefined && !(Array.isArray(triggers) && triggers.every(t => typeof t === "string"))) invalid();
		return {
			text: display(res.text),
			hash: digest(res.baseHash),
			next: next(res.nextCursor, cursor),
			links: links.map(identifier),
			triggers: triggers as string[] | undefined,
		};
	}
	async triggers(id: string, baseHash: string, triggers: string[]) {
		const res = await this.call("browse.triggers", { id, baseHash, triggers }, true);
		if (res.id !== id) invalid();
		digest(res.baseHash);
	}
	async append(text: string) {
		const res = await this.call("sketch.append", { text }, true);
		const id = identifier(res.id);
		return kindOf(id) === "month" ? id : invalid();
	}
	/** Put a loose note in the scrapbook (companion `scrapbook` v1). */
	async addScrapbookNote(sessionId: string, text: string) {
		const res = await this.call("scrapbook.add", { sessionId, text }, true);
		if (typeof res.id !== "string") invalid();
	}
	/** Every scrapbook note, oldest first. */
	async scrapbookNotes(): Promise<ScrapbookNote[]> {
		const notes: ScrapbookNote[] = [];
		let cursor: number | null = 0;
		while (cursor !== null) {
			const res = await this.call("scrapbook.list", { cursor });
			if (!Array.isArray(res.items)) invalid();
			for (const v of res.items) {
				const { id, sessionId, time, text } = obj(v);
				if (
					typeof id !== "string" ||
					typeof sessionId !== "string" ||
					typeof time !== "string" ||
					typeof text !== "string"
				)
					invalid();
				notes.push({ id, sessionId, time, text });
			}
			cursor = next(res.nextCursor, cursor);
		}
		return notes;
	}
	/** Delete these notes for good: there is no undo. */
	async removeScrapbookNotes(ids: readonly string[]) {
		await this.call("scrapbook.remove", { ids }, true);
	}
	/** The text of the cards to show before an action, if any. A shell command is told apart by the companion. */
	async before(action: { before: Moment } | { command: string }) {
		const res = await this.call("cards.before", action);
		if (!Array.isArray(res.cards)) invalid();
		return res.cards.map(v => {
			const { id, text } = obj(v);
			if (typeof text !== "string") invalid();
			return `[${identifier(id)}]\n${display(text).trim()}`;
		});
	}
	/**
	 * `sketchBytes` reserves part of `bytes` for the newest sketchbook lines (companion `recentSketches` v1).
	 * `cards`: on input, the one best landscape and the best few cards (companion `cards` v1).
	 * `listBytes` reserves part of `bytes` for the list of all landscapes (companion `landscapeList` v1).
	 */
	async select(
		event: LoadEvent,
		bytes: number,
		actionLandscape?: string,
		query?: string,
		sketchBytes = 0,
		cards = false,
		listBytes = 0,
		{ signal, ...ranking }: Ranking & { signal?: AbortSignal } = {},
	) {
		const args = {
			event,
			budgetBytes: bytes,
			...(actionLandscape && { actionLandscape }),
			...(query && { query }),
			...(sketchBytes && { sketchBytes }),
			...(cards && { cards }),
			...(listBytes && { listBytes }),
			...ranking,
		};
		const res = await this.call("context.select", args, false, undefined, signal);
		if (!Array.isArray(res.items) || !Array.isArray(res.omittedIds)) invalid();
		const list = listBytes ? res.landscapeList : "";
		if (typeof list !== "string" || Buffer.byteLength(list) > listBytes) invalid();
		bytes -= Buffer.byteLength(list);
		const omitted = new Set(res.omittedIds.map(identifier));
		const documents = new Map<string, string>();
		let sketch = false;
		for (const v of res.items) {
			const { id: key, text, omitted: partial } = obj(v);
			const id = identifier(key);
			const month = event !== "input" && kindOf(id) === "month";
			if (
				typeof text !== "string" ||
				typeof partial !== "boolean" ||
				documents.has(id) ||
				(month
					? sketch || Buffer.byteLength(text) > sketchBytes
					: event === "input"
						? kindOf(id) !== "landscape" && !(cards && kindOf(id) === "cards")
						: id !== "portrait" && id !== actionLandscape)
			)
				invalid();
			sketch ||= month;
			bytes -= Buffer.byteLength(text);
			if (bytes < 0) invalid();
			documents.set(id, text);
			// Older sketch lines are left out by design, not a truncation to report.
			if (partial && !month) omitted.add(id);
		}
		const shortlist: Candidate[] = [];
		if (ranking?.shortlist) {
			if (!Array.isArray(res.shortlist) || res.shortlist.length > 6) invalid();
			for (const v of res.shortlist) {
				const { id, about } = obj(v);
				if (kindOf(identifier(id)) !== "landscape" || typeof about !== "string") invalid();
				shortlist.push({ id: identifier(id), about: display(about) });
			}
		}
		if (res.counts !== undefined && typeof res.counts !== "string") invalid();
		return { documents, omitted, list, shortlist, counts: res.counts };
	}
	/**
	 * Record one append to a landscape through the learned-changes journal, so review and undo cover it.
	 * `approve` applies it at once, like automatic synthesis; otherwise it waits in Changes.
	 */
	async propose(
		source: Record<string, string | number>,
		model: { provider: string; id: string },
		landscape: string,
		heading: string | undefined,
		append: string,
		reason: string,
		approve: boolean,
		/** Companion `cards` v1: the change is dated, and with `card` it is a card. */
		cards = false,
		card?: { title: string; words: string[]; replaces?: string },
	) {
		const targets = [{ documentId: landscape }];
		const grammar = { schemaVersion: 2, ...(cards && { cards }) };
		const prepared = await this.call("proposal.prepare", {
			source,
			model,
			targets,
			messages: [{ role: "assistant", text: `${append}\n\nReason: ${reason}` }],
			...grammar,
			includeTargetText: false,
		});
		if (typeof prepared.snapshotId !== "string" || typeof prepared.prompt !== "string") invalid();
		let prompt: Record<string, unknown>;
		try {
			prompt = obj(JSON.parse(prepared.prompt));
		} catch {
			invalid();
		}
		const target = Array.isArray(prompt.targets)
			? prompt.targets.map(obj).find(t => t.documentId === landscape)
			: undefined;
		if (typeof prompt.requestHash !== "string" || typeof target?.baseHash !== "string") invalid();
		const output = JSON.stringify({
			schemaVersion: 2,
			requestHash: prompt.requestHash,
			edits: [
				{
					documentId: landscape,
					baseHash: target.baseHash,
					reason,
					...(card
						? {
								card: {
									title: card.title,
									words: card.words,
									text: append,
									...(card.replaces === undefined ? { kind: "new" } : { kind: "replace", old: card.replaces }),
								},
							}
						: { append, ...(heading !== undefined && { heading }) }),
				},
			],
		});
		const recorded = await this.call(
			"proposal.record",
			{ source, model, targets, snapshotId: prepared.snapshotId, output, ...grammar },
			true,
		);
		if (typeof recorded.proposalId !== "string" || typeof recorded.status !== "string") invalid();
		// The one edit was left out, so there is nothing to approve.
		if (Array.isArray(recorded.skipped) && recorded.skipped.length)
			throw new Error(`Nothing was saved: ${display(String(obj(recorded.skipped[0]).reason))}.`);
		if (!approve || recorded.status !== "pending") return recorded.status;
		const approved = await this.call("proposal.approve", { proposalId: recorded.proposalId }, true);
		return typeof approved.status === "string" ? approved.status : invalid();
	}
	/**
	 * Create, change or remove one page. The host must have the person's yes for `remove` and for each of `allowHosts`.
	 * With `checked`, a replacement is saved only while it changes exactly those lines. One that would leave a landscape
	 * without text is refused.
	 */
	async save(id: string, reason: string, change: PageChange, checked?: ChangedLines, allowHosts?: readonly string[]) {
		const args = { id, reason, ...change, ...(allowHosts && { allowHosts }) };
		const res = await this.call("memory.save", args, true, async () => {
			if (!("replace" in change) || !(checked || id.startsWith("landscape:"))) return;
			const now = await this.changedLines(id, change.replace);
			if (!checked) return;
			if (now.before !== checked.before || now.after !== checked.after) throw new Error(readAgain);
		});
		if (res.id !== id || typeof res.transactionId !== "string") invalid();
	}
	/** The whole lines that `replace` changes on the page as it is now. Throws when it would leave a landscape without text. */
	async changedLines(id: string, replace: Replacement): Promise<ChangedLines> {
		const { raw } = await this.readWhole(id);
		const lines = changedLines(raw, replace);
		if (!lines) throw new Error(readAgain);
		const left = raw.replace(replace.old, () => replace.new).split("\n");
		if (id.startsWith("landscape:") && left.every(line => noText.test(line.trim()))) throw new Error(useRemove);
		return lines;
	}
	/** Read a single exact revision of a document, even when the companion paginates it. */
	async readWhole(id: string, human = false) {
		let raw = "",
			hash: string | undefined,
			cursor = 0;
		for (;;) {
			const page = await this.call("browse.read", { id, cursor, ...(human && { human }) });
			if (page.id !== id || typeof page.text !== "string") invalid();
			const pageHash = digest(page.baseHash);
			if (hash !== undefined && pageHash !== hash) throw new EssenceError("conflict");
			hash = pageHash;
			raw += page.text;
			const following = next(page.nextCursor, cursor);
			if (following === null) break;
			cursor = following;
		}
		if (
			human &&
			(!raw.trim() || !fitsRequest("browse.edit", { id, human: true, baseHash: hash, text: raw, path: this.path }))
		)
			throw new Error(
				"This page cannot be edited here: its original text must be nonblank and fit in one Undo request.",
			);
		return { raw, hash: hash! };
	}
	/** A person's direct edit. Only the just-published revision authorizes changing it back. */
	async editPage(id: string, baseHash: string, text: string, signal: AbortSignal) {
		if (!isEditablePage(id)) invalid();
		const res = await this.call("browse.edit", { id, baseHash, text, human: true }, true, undefined, signal);
		if (res.id !== id) invalid();
		return digest(res.baseHash);
	}
	async editPortrait(baseHash: string, text: string) {
		const res = await this.call("browse.edit", { id: "portrait", baseHash, text }, true);
		if (res.id !== "portrait") invalid();
		digest(res.baseHash);
	}
	/** Put the person's name in the name line; every other byte stays. Returns the transaction that undoes it. */
	async setName(name: string) {
		const res = await this.call("portrait.setName", { name }, true);
		return typeof res.transactionId === "string" ? res.transactionId : invalid();
	}
	/** The portrait lines that undoing this transaction puts back. */
	async undoRestores(transactionId: string) {
		const res = await this.call("history.previewUndo", { transactionId });
		const text = Array.isArray(res.changes) ? obj(res.changes[0]).after : undefined;
		return typeof text === "string" ? text : invalid();
	}
	async undo(transactionId: string) {
		const res = await this.call("history.undo", { transactionId }, true);
		if (res.undoOf !== transactionId) invalid();
	}
	/** Open an Identity edit before asking the user, never rebase a confirmed draft over newer text. */
	async identityEdit() {
		const { raw, hash } = await this.readWhole("portrait");
		const heading = /^### 1\. [^\r\n]*(\r?\n|$)/m.exec(raw);
		if (!heading) throw new Error("The portrait has no Identity heading.");
		const nl = heading[1] || "\n";
		const start = heading.index + heading[0].length;
		// Like the companion: the Identity ends at the second section's heading, or with the file.
		const length = raw.slice(start).search(/^### 2\. /m);
		const end = length < 0 ? raw.length : start + length;
		const [before, after] = [raw.slice(0, start), raw.slice(end)];
		return {
			body: raw.slice(start, end).trim().replaceAll("\r\n", "\n"),
			save: (identity: string) => {
				const body = identity.trim().replace(/\r?\n/g, nl);
				const text = `${before}${before.endsWith("\n") ? "" : nl}${nl}${body}${nl}${after && nl}${after}`;
				return this.editPortrait(hash, text);
			},
		};
	}
}
