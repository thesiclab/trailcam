import * as path from "node:path";
import type { AgentMessage } from "@thesiclab/trailcam-agent-core";
import type { ToolCall, UserContentBlock } from "@thesiclab/trailcam-ai";
import { signal, type Signal } from "@thesiclab/trailcam-tui";
import { isRecord } from "@thesiclab/trailcam-utils";
import { splitUrlScheme } from "../internal-urls/url-scheme";
import { imageAttachmentSource } from "../utils/image-source";
import { customMessageEntryMessage } from "./transcript/transcript-entry";
import type { SessionEntry } from "./session-entries";
import type { SessionManager } from "./session-manager";
import {
	attachmentSource,
	callSource,
	essenceSource,
	fileSource,
	resolvedReadSource,
	type WorkingSource,
	workingMemory,
} from "./working-memory";

export type ClosureActor = "user" | "agent";
export interface ClosedSource {
	source: WorkingSource;
	actor: ClosureActor;
}
type Closed = ReadonlyMap<string, ClosedSource>;
type Reader = Pick<SessionManager, "getSessionId" | "getEntries"> & Partial<Pick<SessionManager, "getEntriesView">>;
type Writer = Reader & Pick<SessionManager, "appendCustomEntry">;
const entryType = "working-memory:source-control:v1";
export const closureLimit =
	"Mixed summaries and tool results without separable sources are omitted as a whole. Text copied into ordinary messages or user instructions cannot be removed separately.";

/** Journal records are untrusted input: only fixed display vocabulary and opaque source IDs may survive. */
function safeDescriptor(raw: unknown): WorkingSource | undefined {
	if (!isRecord(raw) || raw.closable !== true || typeof raw.id !== "string") return;
	const match = /^(file|memory|tool|attachment|summary):([a-f0-9]{24})$/.exec(raw.id);
	if (!match || (raw.group !== "Automatic" && raw.group !== "Manual" && raw.group !== "Conversation")) return;
	const { form } = raw;
	if (
		form !== "full" &&
		form !== "excerpt" &&
		form !== "reference" &&
		form !== "summary" &&
		form !== "file" &&
		form !== "tool" &&
		form !== "attachment" &&
		form !== "document"
	)
		return;
	const label =
		match[1] === "memory"
			? "Memory document"
			: match[1] === "file"
				? "File or document"
				: match[1] === "summary"
					? "Conversation summary"
					: match[1] === "tool"
						? "Tool result"
						: "Attachment";
	return { id: raw.id, label: `${label} · ${match[2]!.slice(0, 8)}`, group: raw.group, form, closable: true };
}

interface Index {
	sessionId: string;
	seen: number;
	revision?: string;
	closed: Map<string, ClosedSource>;
	reads: Map<string, { requested: string; candidates: Map<string, ClosedSource>; sectionPage?: string }>;
}
// The SessionManager replaces this append-only array on reload, rewrite, fork or rollback.
const indices = new WeakMap<readonly SessionEntry[], Index>();
const revisions = new WeakMap<Reader, Signal<string | undefined>>();
function revisionSignal(manager: Reader): Signal<string | undefined> {
	let revision = revisions.get(manager);
	if (!revision) revisions.set(manager, (revision = signal<string | undefined>(undefined)));
	return revision;
}

function apply(index: Index, entry: SessionEntry): void {
	if (entry.type === "custom" && entry.customType === entryType) {
		const data = entry.data;
		if (!isRecord(data) || data.sessionId !== index.sessionId || typeof data.id !== "string") return;
		if (data.actor !== "user" && data.actor !== "agent") return;
		if (index.closed.get(data.id)?.actor === "user" && data.actor !== "user") return;
		if (data.action === "open") {
			if (index.closed.delete(data.id)) index.revision = entry.id;
		} else if (data.action === "close") {
			const source = safeDescriptor(data.source);
			if (source && source.id === data.id) {
				index.closed.set(data.id, { source, actor: data.actor });
				index.revision = entry.id;
			}
		}
		return;
	}
	if (entry.type !== "message" || (!index.closed.size && !index.reads.size)) return;
	const m = entry.message;
	if (m.role === "assistant") {
		for (const block of m.content) {
			if (block.type !== "toolCall" || (block.name !== "read" && block.name !== "essence_read")) continue;
			const requested = callSource(block).id;
			// File resolution may reveal the canonical identity only when the read returns.
			const candidates = new Map(
				[...index.closed].filter(
					([id, item]) =>
						item.actor === "agent" && (id === requested || (block.name === "read" && id.startsWith("file:"))),
				),
			);
			if (candidates.size) {
				const sectionPage =
					block.name === "essence_read" && block.arguments.section && typeof block.arguments.id === "string"
						? block.arguments.id
						: undefined;
				index.reads.set(block.id, { requested, candidates, sectionPage });
			}
		}
	} else if (m.role === "toolResult") {
		const read = index.reads.get(m.toolCallId);
		index.reads.delete(m.toolCallId);
		// Result must resolve a read started after this very closure (not an old in-flight call).
		if (!read || m.isError) return;
		// Older journals recorded the missing-section diagnostic as a successful text result.
		const first = m.content[0];
		if (
			read.sectionPage &&
			m.toolName === "essence_read" &&
			m.content.length === 1 &&
			first?.type === "text" &&
			first.text.startsWith(`[${read.sectionPage}] No section “`) &&
			first.text.endsWith("”.")
		)
			return;
		const resolved = m.toolName === "read" ? resolvedReadSource(m.details)?.id : undefined;
		for (const id of [read.requested, resolved]) {
			if (!id || !read.candidates.has(id) || index.closed.get(id) !== read.candidates.get(id)) continue;
			index.closed.delete(id);
			index.revision = entry.id;
		}
	}
}

function closureIndex(manager: Reader): Index {
	const entries = manager.getEntriesView?.() ?? manager.getEntries();
	const sessionId = manager.getSessionId();
	let index = indices.get(entries);
	if (!index || index.sessionId !== sessionId) {
		index = { sessionId, closed: new Map(), reads: new Map(), seen: 0 };
		indices.set(entries, index);
	}
	for (; index.seen < entries.length; index.seen++) apply(index, entries[index.seen]!);
	revisionSignal(manager).set(index.revision);
	return index;
}

/** A new request gets a stable snapshot. An old request never observes later control changes. */
export function closedSources(manager: Reader): Closed {
	const index = closureIndex(manager);
	revisionSignal(manager)(); // An open Memory page updates even when a tool changes the selection.
	return new Map(index.closed);
}

/** Persisted control epoch; ordinary history appends do not invalidate a provider continuation. */
export function closureRevision(manager: Reader): string | undefined {
	return closureIndex(manager).revision;
}

/** A pending request must still belong to the chat and policy it projected. Never abort an admitted stream. */
export function sourceProjectionGuard(manager: Reader): () => void {
	const session = manager.getSessionId();
	const revision = closureRevision(manager);
	return () => {
		if (manager.getSessionId() !== session || closureRevision(manager) !== revision)
			throw new Error("Working memory changed before dispatch. Retry to use the current selection.");
	};
}

export function changeSource(
	manager: Writer,
	id: string,
	action: "close" | "open",
	actor: ClosureActor,
): { ok: boolean; message: string } {
	const current = closedSources(manager).get(id);
	if (current?.actor === "user" && actor === "agent")
		return { ok: false, message: "Closed by the person. Only they can reopen it." };
	if (action === "open") {
		if (!current) return { ok: false, message: "That source is not closed in this chat." };
	} else {
		const copies =
			workingMemory(manager)
				.last()
				?.sources.filter(item => item.id === id) ?? [];
		if (copies.some(item => !item.closable || item.group === "Fixed" || item.form === "protected"))
			return { ok: false, message: "This source also supplies protected instructions and cannot be closed." };
		// A receipt may have an owner-only preview. Always build a fresh descriptor at
		// the journal boundary, including when a person takes over an agent closure.
		const source = safeDescriptor(current?.source ?? copies[0]);
		if (!source || source.id !== id)
			return { ok: false, message: "Not a separable optional source from this chat's last request." };
		if (current?.actor === actor) return { ok: true, message: "Already closed in this chat." };
		revisionSignal(manager).set(
			manager.appendCustomEntry(entryType, { sessionId: manager.getSessionId(), id, action, actor, source }),
		);
		return { ok: true, message: `Closed for future requests in this chat. ${closureLimit}` };
	}
	revisionSignal(manager).set(
		manager.appendCustomEntry(entryType, { sessionId: manager.getSessionId(), id, action, actor }),
	);
	return { ok: true, message: "Reopened in this chat: eligible for future requests, not necessarily sent." };
}

/** Native media can reappear as @file, a read result, an attachment or a hidden locator. */
function mediaKey(b: Exclude<UserContentBlock, { type: "text" }>): string {
	return b.type === "video" ? b.videoId : b.data;
}
interface SourceProjection {
	closed: Closed;
	calls: ReadonlySet<string>;
	media: ReadonlySet<string>;
	nativeVideos: ReadonlySet<string>;
}
function projection(messages: readonly AgentMessage[], policy: Closed): SourceProjection {
	const closed = new Map(policy);
	const requested = new Map<string, string>();
	for (const m of messages) {
		if (m.role === "assistant") {
			for (const b of m.content)
				if (b.type === "toolCall" && b.name === "read") requested.set(b.id, callSource(b).id);
		} else if (m.role === "toolResult" && m.toolName === "read") {
			const a = requested.get(m.toolCallId),
				b = resolvedReadSource(m.details)?.id;
			if (!a || !b) continue;
			const match = closed.get(a) ?? closed.get(b);
			if (match) {
				closed.set(a, match);
				closed.set(b, match);
			}
		}
	}
	const media = new Set<string>();
	const notices = new Map<string, string[]>();
	const closedVideos = new Set<string>();
	for (const m of messages) {
		if (m.role !== "custom" || !isRecord(m.details) || typeof m.details.index !== "number") continue;
		const kind =
			m.customType === "audio-attachment"
				? "audio"
				: m.customType === "video-attachment" || m.customType === "image-attachment"
					? "visual"
					: undefined;
		if (kind)
			notices.set(
				`${m.timestamp}:${kind}:${m.details.index}`,
				[m.details.path, m.details.keptPath].filter((s): s is string => typeof s === "string"),
			);
	}
	for (const m of messages) {
		if (m.role === "fileMention") {
			for (const f of m.files)
				if (closed.has(fileSource(f.path).id)) {
					for (const b of [f.image, f.video, f.audio]) if (b) media.add(mediaKey(b));
					if (f.video) closedVideos.add(f.video.videoId);
				}
		} else if (m.role === "user" && Array.isArray(m.content)) {
			let visual = 0,
				audio = 0;
			m.content.forEach((b, i) => {
				if (b.type === "text") return;
				const kind = b.type === "audio" ? `audio:${++audio}` : `visual:${++visual}`;
				const paths = [...(notices.get(`${m.timestamp}:${kind}`) ?? [])];
				if (b.type === "image") {
					const src = imageAttachmentSource(b);
					if (src) paths.push(src.path, src.keptPath ?? src.path);
				} else if (b.sourcePath) paths.push(b.sourcePath);
				const ids = [attachmentSource(m.timestamp, i).id, ...paths.map(p => fileSource(p).id)];
				const match = ids.map(id => closed.get(id)).find(Boolean);
				if (!match) return;
				const videoId =
					b.type === "video" ? b.videoId : b.type === "image" ? imageAttachmentSource(b)?.videoId : undefined;
				if (videoId) closedVideos.add(videoId);
				for (const id of ids) closed.set(id, match);
				media.add(mediaKey(b));
			});
		}
	}
	for (const m of messages) {
		// An ordinary read can introduce a native video under a kept URL rather than the
		// file's path. Bind its typed reference to the read tool's recorded source.
		if (m.role === "toolResult" && m.toolName === "read") {
			const source = resolvedReadSource(m.details);
			if (source && closed.has(source.id))
				for (const block of m.content) {
					if (block.type === "video") closedVideos.add(block.videoId);
				}
		} else if (
			m.role === "custom" &&
			m.customType === "video-attachment" &&
			isRecord(m.details) &&
			typeof m.details.videoId === "string" &&
			[m.details.path, m.details.keptPath].some(p => typeof p === "string" && closed.has(fileSource(p).id))
		)
			closedVideos.add(m.details.videoId);
	}
	const ids = new Set<string>();
	const nativeVideos = new Set<string>();
	const hasDocument = [...closed.keys()].some(id => id.startsWith("memory:"));
	const hasFile = [...closed.keys()].some(id => id.startsWith("file:"));
	for (const m of messages) {
		if (m.role === "assistant") {
			for (const block of m.content) {
				if (block.type !== "toolCall" || block.name === "ask" || block.name === "working_memory") continue;
				const native = block.providerMetadata;
				if (block.name === "video_read" && (native?.type === "video_read" || native?.type === "video_metadata")) {
					const videoId = native.videoId ?? native.fileId ?? block.arguments.video_id;
					if (typeof videoId === "string" && closedVideos.has(videoId)) ids.add(block.id);
					else if (typeof videoId === "string" && native.execution === "client") nativeVideos.add(block.id);
				}
				if (
					closed.has(callSource(block).id) ||
					(hasDocument &&
						(block.name === "essence_search" ||
							(block.name === "essence_read" && typeof block.arguments.id !== "string"))) ||
					mixedRead(block, closed)
				)
					ids.add(block.id);
			}
		} else if (
			m.role === "toolResult" &&
			m.toolName !== "ask" &&
			(closed.has(callSource({ name: m.toolName, id: m.toolCallId, arguments: {} }).id) ||
				m.content.some(b => b.type !== "text" && media.has(mediaKey(b))) ||
				(m.toolName === "video_read" &&
					isRecord(m.details) &&
					typeof m.details.videoId === "string" &&
					closedVideos.has(m.details.videoId)))
		) {
			ids.add(m.toolCallId);
		} else if (m.role === "toolResult" && m.toolName === "grep" && hasFile) {
			const details = isRecord(m.details) ? m.details : undefined;
			const files = details?.files;
			const cwd = details?.cwd;
			if (
				!Array.isArray(files) ||
				files.some(
					p =>
						typeof p === "string" &&
						(closed.has(fileSource(p).id) ||
							(typeof cwd === "string" &&
								path.isAbsolute(cwd) &&
								!splitUrlScheme(p) &&
								closed.has(fileSource(path.resolve(cwd, p)).id))),
				)
			)
				ids.add(m.toolCallId);
		} else if (m.role === "toolResult" && m.toolName === "read" && isRecord(m.details)) {
			// The read tool records resolved parts, including delimited lists and suffix resolution.
			const resolved = resolvedReadSource(m.details);
			const targets = m.details.displayReadTargets;
			const links = m.details.displayReadTargetLinks;
			const to = isRecord(m.details.suffixResolution) && m.details.suffixResolution.to;
			if (
				(resolved && closed.has(resolved.id)) ||
				(Array.isArray(links) && links.some(p => typeof p === "string" && closed.has(fileSource(p).id))) ||
				(Array.isArray(targets) && targets.some(p => typeof p === "string" && closed.has(fileSource(p).id))) ||
				(typeof to === "string" && closed.has(fileSource(to).id))
			)
				ids.add(m.toolCallId);
		}
	}
	return { closed, calls: ids, media, nativeVideos };
}

function mixedRead(call: ToolCall, closed: Closed): boolean {
	if (call.name !== "read") return false;
	const paths = call.arguments.paths;
	if (Array.isArray(paths) && paths.some(p => typeof p === "string" && closed.has(fileSource(p).id))) return true;
	const path = call.arguments.path;
	return (
		typeof path === "string" && path.includes(";") && path.split(";").some(p => closed.has(fileSource(p.trim()).id))
	);
}

function project(m: AgentMessage, { closed, calls, media, nativeVideos }: SourceProjection): AgentMessage | undefined {
	switch (m.role) {
		case "fileMention": {
			const files = m.files.filter(
				f =>
					!closed.has(fileSource(f.path).id) &&
					![f.image, f.video, f.audio].some(b => b && media.has(mediaKey(b))),
			);
			return files.length === m.files.length ? m : files.length ? { ...m, files } : undefined;
		}
		case "branchSummary":
		case "compactionSummary": {
			// Even a newer composite may carry an already-closed summary; old journals don't record lineage.
			// Prompts the person wrote are NOT part of the closable summary.
			if (m.role === "compactionSummary" && m.retainedPrompts?.length)
				return { role: "user", content: m.retainedPrompts, timestamp: m.timestamp, attribution: "user" };
			return undefined;
		}
		case "custom":
		case "hookMessage":
			if (m.customType === "essence-reread" && typeof m.content === "string") {
				const lines = m.content.split("\n");
				const keep = lines.filter(line => {
					const id = /^\[Reread(?: missed)?: (landscape:[\w.-]+)\]/.exec(line)?.[1];
					return !id || !closed.has(essenceSource(id, "Automatic").id);
				});
				if (keep.length < lines.length) {
					const content = keep.join("\n").trim();
					return content ? { ...m, content } : undefined;
				}
			}
			if (
				(m.customType === "audio-attachment" ||
					m.customType === "video-attachment" ||
					m.customType === "image-attachment") &&
				isRecord(m.details) &&
				[m.details.path, m.details.keptPath].some(p => typeof p === "string" && closed.has(fileSource(p).id))
			)
				return undefined;
			return m;
		case "toolResult":
			if (calls.has(m.toolCallId)) return undefined;
			if (
				nativeVideos.has(m.toolCallId) &&
				(m.providerMetadata?.type === "video_read" || m.providerMetadata?.type === "video_metadata") &&
				m.providerMetadata.execution === "client"
			)
				return m;
			return m.providerMetadata ? { ...m, providerMetadata: undefined } : m;
		case "assistant": {
			// Opaque native history, signatures and response IDs can replay the unfiltered request.
			const content = m.content.flatMap((b): typeof m.content => {
				if (b.type === "toolCall")
					return calls.has(b.id)
						? []
						: [
								{
									...b,
									providerMetadata: nativeVideos.has(b.id) ? b.providerMetadata : undefined,
									thoughtSignature: undefined,
								},
							];
				if (b.type === "text") return [{ type: "text", text: b.text }];
				return b.type === "image" ? [b] : [];
			});
			return content.length
				? {
						...m,
						content,
						providerPayload: undefined,
						responseId: undefined,
						requestControls: undefined,
						responsesToolControls: undefined,
						stopReason:
							m.stopReason === "toolUse" && !content.some(b => b.type === "toolCall") ? "stop" : m.stopReason,
					}
				: undefined;
		}
		case "user":
		case "developer": {
			let content = m.content;
			if (Array.isArray(m.content)) {
				for (const [i, b] of m.content.entries()) {
					if (b.type === "text" || (!closed.has(attachmentSource(m.timestamp, i).id) && !media.has(mediaKey(b))))
						continue;
					if (content === m.content) content = m.content.slice();
					(content as UserContentBlock[])[i] = { type: "text", text: "[Attachment closed in this chat.]" };
				}
			}
			// Reply previews can be literal tool results. Keep the user’s text, target and any consent/reaction semantics.
			if (m.role === "user" && m.replyTo)
				return {
					...m,
					content,
					replyTo: { ...m.replyTo, excerpt: "[Quote omitted while sources are closed.]", toolCall: undefined },
					providerPayload: undefined,
				};
			return content === m.content && !m.providerPayload ? m : { ...m, content, providerPayload: undefined };
		}
		default:
			return m;
	}
}

/** Project a fresh outbound copy; never rewrite the transcript or the branch used to restore it. */
export function filterClosedMessages(messages: AgentMessage[], closed: Closed): AgentMessage[] {
	if (!closed.size) return messages;
	const state = projection(messages, closed);
	return messages.flatMap(m => project(m, state) ?? []);
}

/** A payload-free tree node, never a model message. Parent links and retained-tail boundaries still resolve. */
function omittedAnchor(e: SessionEntry): SessionEntry {
	return {
		type: "custom",
		customType: "working-memory:omitted",
		id: e.id,
		parentId: e.parentId,
		timestamp: e.timestamp,
		activeLeafId: e.activeLeafId,
	};
}

/** Same policy before compaction turns source-bearing entries into unattributed prose/images/native history. */
export function filterClosureEntries(entries: SessionEntry[], closed: Closed): SessionEntry[] {
	if (!closed.size) return entries;
	const state = projection(
		entries.flatMap(e =>
			e.type === "message" ? [e.message] : e.type === "custom_message" ? (customMessageEntryMessage(e) ?? []) : [],
		),
		closed,
	);
	// An omitted entry can be a parent or a compaction's firstKeptEntryId. Preserve those anchors without its body.
	return entries.map((e): SessionEntry => {
		if (e.type === "message") {
			const message = project(e.message, state);
			return !message ? omittedAnchor(e) : message === e.message ? e : { ...e, message };
		}
		if (e.type === "custom_message") {
			const m = customMessageEntryMessage(e);
			if (m) {
				const kept = project(m, state);
				if (!kept) return omittedAnchor(e);
				if (kept.role === "custom" && kept !== m) return { ...e, content: kept.content };
			}
		}
		if (e.type === "branch_summary") return { ...e, summary: "[Summary closed in this chat.]", details: undefined };
		if (e.type === "compaction") {
			// Dropping the entry makes preparation replay its ORIGINALS; keep the cut, not the opaque body.
			return {
				...e,
				summary: "[Summary closed in this chat.]",
				shortSummary: undefined,
				details: undefined,
				preserveData: undefined,
				providerReplayThroughEntryId: undefined,
			};
		}
		return e;
	});
}
