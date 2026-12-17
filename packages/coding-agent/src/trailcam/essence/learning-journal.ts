import * as fs from "node:fs";
import * as path from "node:path";
import { isRecord, untilAborted } from "@oh-my-pi/pi-utils";
import {
	SESSION_TITLE_SLOT_ENTRY_TYPE,
	sessionEntryLeafId,
	type SessionEntry,
	type SessionHeader,
} from "../../session/session-entries";
import type { ReadonlySessionManager } from "../../session/session-manager";
import { parseTitleSlotLine } from "../../session/session-title-slot";
import {
	type LearningQueue,
	MAX_JOURNAL_ENTRIES,
	MAX_LEARNING_SPAN,
	validLearningId,
	type RangeRef,
	type Work,
} from "./learning-queue";
import { eligible, visibleMessage } from "./learning-slice";
import { trustedDirectory } from "./trusted-path";

// Bound the snapshot scan independently of the amount of data retained for a single range.
const MAX_SCAN_BYTES = 128 * 1024 * 1024;
const MAX_RANGE_BYTES = 16 * 1024 * 1024;
const MAX_RECORD_BYTES = 2 * 1024 * 1024;
const JOURNAL_MS = 1500;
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
	constructor(readonly code: "journal_bytes" | "record_bytes" | "journal_entries" | "journal_timeout") {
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

function checkJournalSize(st: fs.BigIntStats): void {
	if (st.size > BigInt(MAX_SCAN_BYTES)) throw new JournalLimitError("journal_bytes");
}

function checkDeadline(deadline: number): void {
	if (performance.now() >= deadline) throw new JournalLimitError("journal_timeout");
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
			const deadline = performance.now() + JOURNAL_MS;
			if (entries.length > MAX_JOURNAL_ENTRIES) throw new JournalLimitError("journal_entries");
			if (entries.some(e => e.type === "session_init")) return;
			if (!trustedDirectory(path.dirname(locator))) throw new Error("invalid_source");
			const source = fs.lstatSync(locator, { bigint: true });
			const sourceId = checkSource(source);
			// Don't admit work that the bounded reader cannot scan, or let one huge source dominate capture.
			checkJournalSize(source);
			const branch = manager.getBranch();
			if (branch.length > MAX_JOURNAL_ENTRIES) throw new JournalLimitError("journal_entries");
			const firstChild = new Map<string | null, string>();
			const fresh = new Set<string>();
			for (let i = 0; i < entries.length; i++) {
				checkDeadline(deadline);
				const { id, parentId } = entries[i];
				if (!firstChild.has(parentId)) firstChild.set(parentId, id);
				if (i >= from) fresh.add(id);
			}
			const branchId = branch.findLast(e => firstChild.get(e.parentId) !== e.id)?.id ?? "main";
			const sessionId = manager.getSessionId();
			for (let i = 0; i < branch.length;) {
				checkDeadline(deadline);
				if (!fresh.has(branch[i].id)) {
					i++;
					continue;
				}
				const through = i + MAX_LEARNING_SPAN;
				let start = i,
					end = -1;
				while (i < through && i < branch.length && fresh.has(branch[i].id)) {
					checkDeadline(deadline);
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
					storeId,
					profileId,
					sessionId,
					branchId,
					revision,
					start,
					end,
					firstId: branch[start].id,
					lastId: branch[end].id,
					proof: "",
				};
				for (let n = start; n <= end; n++) {
					checkDeadline(deadline);
					ref.proof += tag(key, ref, n, branch[n]);
				}
				checkDeadline(deadline);
				queue.enqueue(ref, n => branch[n].id, generation);
			}
		}
		this.#count = entries.length;
		this.#tail = entries.at(-1)?.id;
		this.#generation = generation;
	}
}

function validateMessage(value: unknown): void {
	if (!isRecord(value) || typeof value.role !== "string" || !validLearningId(value.role))
		throw new Error("invalid_source");
	if (value.role !== "user" && value.role !== "assistant") return;
	const { content, richText, attribution, synthetic, stopReason } = value;
	if (value.role === "assistant" && (!Array.isArray(content) || typeof stopReason !== "string"))
		throw new Error("invalid_source");
	if (
		value.role === "user" &&
		((attribution !== undefined && typeof attribution !== "string") ||
			(synthetic !== undefined && typeof synthetic !== "boolean"))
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
	const deadline = performance.now() + JOURNAL_MS;
	const timeout = AbortSignal.timeout(JOURNAL_MS);
	const bounded = AbortSignal.any([signal, timeout]);
	try {
		return await untilAborted(bounded, () => readRange(w, key, bounded, deadline));
	} catch (err) {
		if (timeout.aborted && !signal.aborted) throw new JournalLimitError("journal_timeout");
		throw err;
	}
}

interface JournalNode {
	parent: string | null;
	depth: number;
	branch: string;
	/** Byte offset and length are needed only at the requested ordinals. */
	offset: number;
	length: number;
}

/** Keep genuine entries and their ordinals, but do not retain tool results' out-of-slice payloads. */
function retainedRecordBytes(entry: SessionEntry, lineLength: number): number {
	if (entry.type !== "message" || entry.message.role !== "toolResult") return lineLength;
	entry.message.content = [];
	delete entry.message.details;
	delete entry.message.providerMetadata;
	return Buffer.byteLength(JSON.stringify(entry));
}

async function readRange(w: Work, key: string, signal: AbortSignal, deadline: number): Promise<SessionEntry[]> {
	const check = () => {
		signal.throwIfAborted();
		checkDeadline(deadline);
	};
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
		checkJournalSize(before);
		const size = Number(before.size);
		const buffer = Buffer.allocUnsafe(Math.min(size, MAX_RECORD_BYTES + 1));
		const decoder = new TextDecoder("utf-8", { fatal: true });
		const parents = new Map<string, JournalNode>();
		const firstChild = new Set<string | null>();
		let header = false,
			leaf: string | null = null,
			lines = 0,
			length = 0,
			offset = 0;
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
				if (parents.size >= MAX_JOURNAL_ENTRIES) throw new JournalLimitError("journal_entries");
				const entry = e as unknown as SessionEntry;
				const parent = entry.parentId === null ? undefined : parents.get(entry.parentId);
				const depth = (parent?.depth ?? -1) + 1;
				const branch = firstChild.has(entry.parentId) ? entry.id : (parent?.branch ?? "main");
				firstChild.add(entry.parentId);
				parents.set(entry.id, {
					parent: entry.parentId,
					depth,
					branch,
					offset: depth >= w.start && depth <= w.end ? lineOffset : -1,
					length: lineLength,
				});
				leaf = sessionEntryLeafId(entry);
			}
			if (start) buffer.copyWithin(0, start, length);
			length -= start;
			if (length > MAX_RECORD_BYTES) throw new JournalLimitError("record_bytes");
		}
		if (length !== 0 || !header) throw new Error("invalid_source");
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
				let read = 0;
				while (read < node.length) {
					check();
					const { bytesRead } = await fd.read(buffer, read, node.length - read, node.offset + read);
					if (!bytesRead) throw new Error("invalid_source");
					read += bytesRead;
				}
				check();
				const entry: SessionEntry = JSON.parse(decoder.decode(buffer.subarray(0, node.length)));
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
	} finally {
		await fd.close();
	}
	check();
	return entries;
}
