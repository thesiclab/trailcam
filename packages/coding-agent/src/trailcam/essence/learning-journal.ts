import * as fs from "node:fs";
import * as path from "node:path";
import { isRecord, untilAborted } from "@thesiclab/trailcam-utils";
import {
	SESSION_TITLE_SLOT_ENTRY_TYPE,
	sessionEntryLeafId,
	type SessionEntry,
	type SessionHeader,
} from "../../session/session-entries";
import type { ReadonlySessionManager } from "../../session/session-manager";
import { parseTitleSlotLine } from "../../session/session-title-slot";
import { type LearningQueue, MAX_LEARNING_SPAN, validLearningId, type RangeRef, type Work } from "./learning-queue";
import { eligible, visibleMessage } from "./learning-slice";
import { trustedDirectory } from "./trusted-path";

const MAX_RANGE_BYTES = 16 * 1024 * 1024;
const MAX_RECORD_BYTES = 2 * 1024 * 1024;
const forkTriggers = ["fork", "rewind", "retry", "edit", "transfer"];
const entryTypes: Record<string, true> = {
	message: true,
	model_usage: true,
	thinking_level_change: true,
	model_change: true,
	service_tier_change: true,
	sampling_change: true,
	compaction: true,
	branch_summary: true,
	custom: true,
	custom_message: true,
	label: true,
	title_change: true,
	ttsr_injection: true,
	mode_change: true,
	credential_pin: true,
	reset_boundary: true,
};

export class JournalLimitError extends Error {
	constructor(readonly code: "journal_bytes" | "record_bytes") {
		super(code);
		this.name = "JournalLimitError";
	}
}

export function learningSession(header: SessionHeader | null | undefined): boolean {
	return !!header && (!header.parentSession || forkTriggers.some(t => t === header.forkTrigger));
}
function checkSource(st: fs.BigIntStats): string {
	// The chat writer can create 0644 journals under the user's session directory.
	// Never accept writable-by-others files, aliases, devices or shared parents.
	if (!st.isFile() || st.nlink !== 1n || st.uid !== BigInt(process.getuid!()) || (st.mode & 0o022n) !== 0n)
		throw new Error("invalid_source");
	return `${st.dev}:${st.ino}`;
}

function tag(key: string, ref: RangeRef, ordinal: number, entry: SessionEntry): string {
	// Bind exactly the projection that could be sent, and its position. Never persist even oversized text.
	return new Bun.CryptoHasher("sha256", key)
		.update(
			JSON.stringify([
				ref.revision,
				ref.storeId,
				ref.profileId,
				ref.sessionId,
				ref.branchId,
				ref.locator,
				ref.sourceId,
				ordinal,
				entry.id,
				entry.parentId,
				visibleMessage(entry) ?? null,
			]),
		)
		.digest("hex");
}
export class SessionFloor {
	#count: number;
	#tail?: string;
	#generation?: number;
	constructor(manager: ReadonlySessionManager, generation?: number) {
		const entries = manager.getEntries();
		this.#count = entries.length;
		this.#tail = entries.at(-1)?.id;
		this.#generation = generation;
	}
	capture(
		manager: ReadonlySessionManager,
		queue: LearningQueue,
		storeId: string,
		profileId: string,
		revision: string,
		key: string,
	): void {
		const locator = manager.getSessionFile();
		if (!locator || !learningSession(manager.getHeader())) return;
		const entries = manager.getEntries();
		const from = this.#count;
		const generation = queue.captureGeneration(revision);
		if (
			generation !== undefined &&
			generation === this.#generation &&
			(!from || entries[from - 1]?.id === this.#tail) &&
			entries.length > from
		) {
			if (entries.some(e => e.type === "session_init")) return;
			const fresh = new Set<string>();
			for (let i = from; i < entries.length; i++) fresh.add(entries[i].id);
			const branch = manager.getBranch();
			for (const ref of learningRanges(
				{ locator, sessionId: manager.getSessionId(), entries, branch },
				(_, entry) => fresh.has(entry.id),
				{ storeId, profileId, revision, key },
			))
				queue.enqueue(ref, n => branch[n].id, generation);
		}
		this.#count = entries.length;
		this.#tail = entries.at(-1)?.id;
		this.#generation = generation;
	}
}

export interface JournalBranch {
	locator: string;
	sessionId: string;
	/** Every entry of the journal, in file order. */
	entries: readonly SessionEntry[];
	/** The active branch, root first; positions are learning ordinals. */
	branch: readonly SessionEntry[];
}

/** Each run of admitted active-branch entries that holds learnable text, at most MAX_LEARNING_SPAN long, with its proofs. */
export function learningRanges(
	journal: JournalBranch,
	admit: (ordinal: number, entry: SessionEntry) => boolean,
	grant: { storeId: string; profileId: string; revision: string; key: string },
): RangeRef[] {
	const { locator, entries, branch } = journal;
	if (!trustedDirectory(path.dirname(locator))) throw new Error("invalid_source");
	const sourceId = checkSource(fs.lstatSync(locator, { bigint: true }));
	const firstChild = new Map<string | null, string>();
	for (const { id, parentId } of entries) if (!firstChild.has(parentId)) firstChild.set(parentId, id);
	const branchId = branch.findLast(e => firstChild.get(e.parentId) !== e.id)?.id ?? "main";
	const ranges: RangeRef[] = [];
	for (let i = 0; i < branch.length;) {
		if (!admit(i, branch[i])) {
			i++;
			continue;
		}
		const through = i + MAX_LEARNING_SPAN;
		let start = i,
			end = -1;
		while (i < through && i < branch.length && admit(i, branch[i])) {
			if (eligible(branch[i])) {
				if (end < 0) start = i;
				end = i;
			}
			i++;
		}
		if (end < 0) continue;
		const ref = {
			locator,
			sourceId,
			storeId: grant.storeId,
			profileId: grant.profileId,
			sessionId: journal.sessionId,
			branchId,
			revision: grant.revision,
			start,
			end,
			firstId: branch[start].id,
			lastId: branch[end].id,
			proof: "",
		};
		for (let n = start; n <= end; n++) ref.proof += tag(grant.key, ref, n, branch[n]);
		ranges.push(ref);
	}
	return ranges;
}

function validateMessage(value: unknown): void {
	if (!isRecord(value) || typeof value.role !== "string" || !validLearningId(value.role))
		throw new Error("invalid_source");
	if (value.role !== "user" && value.role !== "assistant") return;
	const { content, richText, typed, attribution, synthetic, stopReason } = value;
	if (value.role === "assistant" && (!Array.isArray(content) || typeof stopReason !== "string"))
		throw new Error("invalid_source");
	if (
		value.role === "user" &&
		((attribution !== undefined && typeof attribution !== "string") ||
			(synthetic !== undefined && typeof synthetic !== "boolean") ||
			(typed !== undefined && typeof typed !== "string"))
	)
		throw new Error("invalid_source");
	if (
		typeof content !== "string" &&
		(!Array.isArray(content) ||
			content.length > 1024 ||
			content.some(
				p =>
					!isRecord(p) ||
					!validLearningId(p.type) ||
					(p.type === "text" &&
						(typeof p.text !== "string" ||
							(p.textSignature !== undefined && typeof p.textSignature !== "string"))),
			))
	)
		throw new Error("invalid_source");
	if (
		richText !== undefined &&
		(!Array.isArray(richText) ||
			richText.length > 1024 ||
			richText.some(
				p =>
					typeof p !== "string" &&
					(!isRecord(p) || !validLearningId(p.type) || (p.type === "md" && typeof p.data !== "string")),
			))
	)
		throw new Error("invalid_source");
}

/** Prepare only from an identity-checked descriptor, never by reopening a checked path. No journal is modified. */
export async function readLearningRange(w: Work, key: string, signal: AbortSignal): Promise<SessionEntry[]> {
	return untilAborted(signal, () => readRange(w, key, signal));
}

interface JournalNode {
	parent: string | null;
	depth: number;
	branch: string;
	offset: number;
	length: number;
}

/** The validated graph of one append-only journal up to `offset`, so each read scans only new records. */
interface JournalIndex {
	sessionId: string;
	/** With the source id (device and inode), tells a reused inode from the journal that was indexed. */
	born: bigint;
	/** Bytes validated so far; always the end of a complete record. */
	offset: number;
	lines: number;
	header: boolean;
	leaf: string | null;
	nodes: Map<string, JournalNode>;
	firstChild: Set<string | null>;
	/** The last validated record, re-read before reuse: a rewritten or truncated journal is scanned again. */
	last: { offset: number; length: number; hash: string } | undefined;
}
/** By source identity. A read takes its index out and puts it back only after a complete, verified scan. */
const journalIndexes = new Map<string, JournalIndex>();
const MAX_INDEXES = 8;

async function readAt(fd: fs.promises.FileHandle, buffer: Buffer, length: number, offset: number): Promise<Buffer> {
	let read = 0;
	while (read < length) {
		const { bytesRead } = await fd.read(buffer, read, length - read, offset + read);
		if (!bytesRead) throw new Error("invalid_source");
		read += bytesRead;
	}
	return buffer.subarray(0, length);
}
/** Take the cached index (no other read can share it) when this journal only grew since it was built. */
async function reusableIndex(fd: fs.promises.FileHandle, w: Work, st: fs.BigIntStats, buffer: Buffer) {
	const index = journalIndexes.get(w.sourceId);
	journalIndexes.delete(w.sourceId);
	if (!index || index.sessionId !== w.sessionId || index.born !== st.birthtimeNs || st.size < index.offset) return;
	const last = index.last && (await readAt(fd, buffer, index.last.length, index.last.offset));
	if (last && new Bun.CryptoHasher("sha256").update(last).digest("hex") !== index.last?.hash) return;
	return index;
}

/** Keep genuine entries and their ordinals, but do not retain tool results' out-of-slice payloads. */
function retainedRecordBytes(entry: SessionEntry, lineLength: number): number {
	if (entry.type !== "message" || entry.message.role !== "toolResult") return lineLength;
	entry.message.content = [];
	delete entry.message.details;
	delete entry.message.providerMetadata;
	return Buffer.byteLength(JSON.stringify(entry));
}

async function readRange(w: Work, key: string, signal: AbortSignal): Promise<SessionEntry[]> {
	const check = () => signal.throwIfAborted();
	if (!trustedDirectory(path.dirname(w.locator))) throw new Error("invalid_source");
	check();
	const fd = await fs.promises.open(
		w.locator,
		fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
	);
	const entries: SessionEntry[] = [];
	try {
		check();
		const before = await fd.stat({ bigint: true });
		if (checkSource(before) !== w.sourceId) throw new Error("invalid_source");
		const size = Number(before.size);
		const buffer = Buffer.allocUnsafe(Math.min(size, MAX_RECORD_BYTES + 1));
		const decoder = new TextDecoder("utf-8", { fatal: true });
		const index: JournalIndex = (await reusableIndex(fd, w, before, buffer)) ?? {
			sessionId: w.sessionId,
			born: before.birthtimeNs,
			offset: 0,
			lines: 0,
			header: false,
			leaf: null,
			nodes: new Map(),
			firstChild: new Set(),
			last: undefined,
		};
		const { nodes: parents, firstChild } = index;
		let { header, leaf, lines, offset } = index,
			length = 0,
			last = index.last;
		while (offset < size) {
			check();
			const { bytesRead } = await fd.read(
				buffer,
				length,
				Math.min(64 * 1024, buffer.length - length, size - offset),
				offset,
			);
			if (!bytesRead) throw new Error("invalid_source");
			let search = length;
			length += bytesRead;
			offset += bytesRead;
			const data = buffer.subarray(0, length);
			let start = 0;
			for (let end = data.indexOf(10, search); end >= 0; end = data.indexOf(10, search)) {
				check();
				if (end - start > MAX_RECORD_BYTES) throw new JournalLimitError("record_bytes");
				const lineOffset = offset - length + start;
				const lineLength = end - start;
				const line = decoder.decode(data.subarray(start, end));
				last = { offset: lineOffset, length: lineLength + 1, hash: "" };
				start = search = end + 1;
				const e: unknown = JSON.parse(line);
				if (!isRecord(e)) throw new Error("invalid_source");
				if (++lines === 1 && e.type === SESSION_TITLE_SLOT_ENTRY_TYPE && parseTitleSlotLine(line)) continue;
				if (!header) {
					if (
						e.type !== "session" ||
						e.id !== w.sessionId ||
						typeof e.cwd !== "string" ||
						!validLearningId(e.timestamp) ||
						(e.version !== undefined && ![1, 2, 3].includes(Number(e.version))) ||
						(e.version !== undefined && typeof e.version !== "number") ||
						(e.parentSession !== undefined &&
							(!validLearningId(e.parentSession) || !forkTriggers.some(t => t === e.forkTrigger)))
					)
						throw new Error("invalid_source");
					header = true;
					continue;
				}
				if (
					typeof e.type !== "string" ||
					!Object.hasOwn(entryTypes, e.type) ||
					!validLearningId(e.id) ||
					!validLearningId(e.timestamp) ||
					parents.has(e.id) ||
					(e.parentId !== null && (!validLearningId(e.parentId) || !parents.has(e.parentId))) ||
					(e.activeLeafId !== undefined &&
						e.activeLeafId !== null &&
						(!validLearningId(e.activeLeafId) || (e.activeLeafId !== e.id && !parents.has(e.activeLeafId))))
				)
					throw new Error("invalid_source");
				if (e.type === "message") validateMessage(e.message);
				const entry = e as unknown as SessionEntry;
				const parent = entry.parentId === null ? undefined : parents.get(entry.parentId);
				const depth = (parent?.depth ?? -1) + 1;
				const branch = firstChild.has(entry.parentId) ? entry.id : (parent?.branch ?? "main");
				firstChild.add(entry.parentId);
				parents.set(entry.id, { parent: entry.parentId, depth, branch, offset: lineOffset, length: lineLength });
				leaf = sessionEntryLeafId(entry);
			}
			if (start) buffer.copyWithin(0, start, length);
			length -= start;
			if (length > MAX_RECORD_BYTES) throw new JournalLimitError("record_bytes");
		}
		if (length !== 0 || !header) throw new Error("invalid_source");
		if (last && !last.hash)
			last.hash = new Bun.CryptoHasher("sha256")
				.update(await readAt(fd, buffer, last.length, last.offset))
				.digest("hex");
		const active = leaf === null ? undefined : parents.get(leaf);
		if (!active || active.branch !== w.branchId || active.depth < w.end) throw new Error("invalid_source");

		// Old ranges still need the current leaf, but only active ancestors in their own interval
		// need to be materialized. Other entries (including sibling branches) are graph metadata only.
		let retainedBytes = 0;
		for (let cursor: string | null = leaf; cursor !== null;) {
			check();
			const node: JournalNode = parents.get(cursor)!;
			if (node.depth <= w.end) {
				if ((node.depth === w.end && cursor !== w.lastId) || (node.depth === w.start && cursor !== w.firstId))
					throw new Error("invalid_source");
				const entry: SessionEntry = JSON.parse(decoder.decode(await readAt(fd, buffer, node.length, node.offset)));
				check();
				if (
					entry.id !== cursor ||
					tag(key, w, node.depth, entry) !==
						w.proof.slice((node.depth - w.start) * 64, (node.depth - w.start + 1) * 64)
				)
					throw new Error("invalid_source");
				retainedBytes += retainedRecordBytes(entry, node.length);
				if (retainedBytes > MAX_RANGE_BYTES) throw new JournalLimitError("journal_bytes");
				entries[node.depth] = entry;
			}
			if (node.depth === w.start) break;
			cursor = node.parent;
		}
		if (!entries[w.start] || !entries[w.end]) throw new Error("invalid_source");

		const after = await fd.stat({ bigint: true });
		const named = await fs.promises.lstat(w.locator, { bigint: true });
		if (
			checkSource(named) !== w.sourceId ||
			checkSource(after) !== w.sourceId ||
			before.size !== after.size ||
			before.ctimeNs !== after.ctimeNs ||
			after.size !== named.size ||
			after.ctimeNs !== named.ctimeNs
		)
			throw new Error("invalid_source");
		Object.assign(index, { offset, lines, header, leaf, last });
		if (journalIndexes.size >= MAX_INDEXES) journalIndexes.delete(journalIndexes.keys().next().value!);
		journalIndexes.set(w.sourceId, index);
	} finally {
		await fd.close();
	}
	check();
	return entries;
}
