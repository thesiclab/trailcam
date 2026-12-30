/** In-memory, per-chat dispatch receipts. Only positively verified public literals have a preview. */
import type { Context, Message, ToolCall, UserContentBlock } from "@thesiclab/trailcam-ai";
import { type Accessor, signal } from "@thesiclab/trailcam-tui";
import type { ReadonlySessionManager } from "./session-manager";
import { splitPathAndSel } from "../tools/details/read";
import { publicDocExcerpt } from "./public-doc-excerpt";

export interface WorkingSource {
	id: string;
	label: string;
	group: "Automatic" | "Manual" | "Conversation" | "Fixed";
	form: "reference" | "full" | "excerpt" | "summary" | "file" | "document" | "tool" | "attachment" | "protected";
	closable: boolean;
	bytes?: number;
	reason?: string;
	/** Owner-only display: a verified safe literal from this source's actual outgoing content. Never journal it. */
	publicExcerpt?: string;
}
/** Source descriptors (including private references and transcript proofs) cannot grant previews. */
export function sourceMetadata(source: WorkingSource): WorkingSource {
	const { publicExcerpt: _excerpt, ...metadata } = source;
	return metadata;
}
export interface WorkingReceipt {
	sources: readonly WorkingSource[];
	partial: boolean;
	exclusion?: "present" | "unverified";
}
export interface WorkingDetail {
	readonly name: string;
	readonly text: string;
}
export type DetailSink = (source: WorkingSource, detail: WorkingDetail, uncut: string) => void;
const inspected = new WeakMap<WorkingSource, () => WorkingDetail | undefined>();
/** No lookup by ID, no disk access, and no detail on a stale, copied or shared row. */
export function workingDetail(source: WorkingSource): WorkingDetail | undefined {
	return inspected.get(source)?.();
}
const essenceReadProof = Symbol("owner Essence read");
const reads = new WeakMap<object, { id: string; chat: string; detail: WorkingDetail }>();
export function attestEssenceRead(details: object, id: string, name: string, text: string, chat: string): void {
	const token = {};
	reads.set(token, { id, chat, detail: { name, text } });
	Object.assign(details, { [essenceReadProof]: token });
}
interface WorkingState {
	last: Accessor<WorkingReceipt | undefined>;
	publish(
		receipt: WorkingReceipt,
		details?: ReadonlyMap<WorkingSource, WorkingDetail>,
		allowed?: (detail: WorkingDetail) => boolean,
	): void;
}
const sessions = new WeakMap<object, { id: string; state: WorkingState }>();
export function workingMemory(session: Pick<ReadonlySessionManager, "getSessionId">): WorkingState {
	const id = session.getSessionId();
	const prior = sessions.get(session);
	if (prior?.id === id) return prior.state;
	const last = signal<WorkingReceipt | undefined>(undefined);
	const state: WorkingState = {
		last,
		publish(receipt, details, allowed) {
			for (const source of last.peek()?.sources ?? []) inspected.delete(source);
			if (allowed && details && sessions.get(session)?.state === state && session.getSessionId() === id) {
				const fixedIds = new Set(
					receipt.sources.filter(s => s.group === "Fixed" || s.form === "protected" || !s.closable).map(s => s.id),
				);
				for (const source of receipt.sources) {
					const detail = details.get(source);
					if (detail && !fixedIds.has(source.id))
						inspected.set(source, () =>
							sessions.get(session)?.state === state &&
							session.getSessionId() === id &&
							last.peek() === receipt &&
							allowed(detail)
								? detail
								: undefined,
						);
				}
			}
			last.set(receipt);
		},
	};
	sessions.set(session, { id, state });
	return state;
}
function source(
	namespace: string,
	key: string,
	label: string,
	group: WorkingSource["group"],
	form: WorkingSource["form"],
): WorkingSource {
	const hash = new Bun.CryptoHasher("sha256").update(`${namespace}\0${key}`).digest("hex").slice(0, 24);
	return { id: `${namespace}:${hash}`, label: `${label} · ${hash.slice(0, 8)}`, group, form, closable: true };
}
const fixed = (id: string, label: string): WorkingSource => ({
	id,
	label,
	group: "Fixed",
	form: "protected",
	closable: false,
});
export function essenceSource(id: string, group: "Manual" | "Automatic", partial = false): WorkingSource {
	if (id === "portrait") return fixed("identity", "Identity");
	const labels: Record<string, string> = {
		landscape: "Landscape",
		cards: "Cards",
		month: "Sketchbook",
		stroke: "Stroke",
		brush: "Brush",
		history: "Memory history",
		stories: "Stories",
		index: "Landscape list",
	};
	return source(
		"memory",
		id,
		labels[id.split(":", 1)[0]!] ?? "Memory document",
		group,
		partial ? "excerpt" : "reference",
	);
}
export function fileSource(path: string): WorkingSource {
	const key = splitPathAndSel(path).path.replace(/^\.\//, "");
	return source("file", key, "File or document", "Manual", "file");
}
/** Prefer the path the read tool actually resolved over an abbreviation or relative alias. */
export function resolvedReadSource(details: unknown): WorkingSource | undefined {
	const meta = obj(obj(details).meta);
	const target = obj(meta.source);
	if (typeof target.value !== "string") return;
	const result = fileSource(target.value);
	if (obj(details).summary) result.form = "summary";
	else if (meta.truncation || obj(obj(details).truncation).truncated) result.form = "excerpt";
	else if (target.type === "url" || target.type === "internal") result.form = "document";
	return result;
}
export function callSource(call: Pick<ToolCall, "name" | "arguments" | "id">): WorkingSource {
	const args = call.arguments;
	if (call.name === "ask" || call.name === "working_memory")
		return fixed("user-controls", "User instructions and source controls");
	if (call.name === "essence_read" && typeof args.id === "string")
		return essenceSource(args.id, "Manual", Boolean(args.section || args.cursor || args.query));
	if (call.name === "read" && typeof args.path === "string")
		return { ...fileSource(args.path), form: /:\d/.test(args.path) ? "excerpt" : "file" };
	return source("tool", call.id, "Tool result", "Manual", "tool");
}
export const summarySource = (timestamp: number) =>
	source("summary", String(timestamp), "Conversation summary", "Conversation", "summary");
export const attachmentSource = (timestamp: number, index: number) =>
	source("attachment", `${timestamp}:${index}`, "Attachment", "Manual", "attachment");

/** The symbol survives ordinary immutable message copies, but never serializes. */
const provenance = Symbol("working-memory-source");
type Proof = {
	source: WorkingSource;
	summary?: string;
	text?: string;
	native?: string;
	media?: Exclude<UserContentBlock, { type: "text" }>;
};
export function withWorkingProof<T extends Message>(message: T, proof: Proof[]): T {
	return Object.assign({ ...message }, { [provenance]: proof });
}
const obj = (v: unknown): Record<string, unknown> =>
	v !== null && typeof v === "object" ? (v as Record<string, unknown>) : {};
const list = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : []);

/** The todo result mixes private task names with a host-formatted progress line. Only counts are public. */
function todoProgress(details: unknown, original: string, sent: string): string | undefined {
	const phases = obj(details).phases;
	if (!Array.isArray(phases) || !sent.trim() || !original.includes(sent)) return;
	let total = 0;
	let closed = 0;
	for (const phase of phases) {
		const tasks = obj(phase).tasks;
		if (!Array.isArray(tasks)) return;
		for (const task of tasks) {
			switch (obj(task).status) {
				case "completed":
				case "abandoned":
					closed++;
					break;
				case "pending":
				case "in_progress":
					break;
				default:
					return;
			}
			total++;
		}
	}
	if (!total) return ["Todo list is empty.", "Todo list cleared."].find(line => original === line && sent === line);
	const progress = `Overall: ${closed}/${total} done, ${total - closed} open.`;
	if (!original.split("\n").includes(progress)) return;
	if (sent.split("\n").includes(progress)) return progress;
	// A transport may clip inside the line. Don't mistake an identical fragment
	// elsewhere (for example in a task title) for the retained progress line.
	const start = original.indexOf(sent);
	const progressAt = original.indexOf(progress);
	if (
		start >= progressAt &&
		start + sent.length <= progressAt + progress.length &&
		original.lastIndexOf(sent) === start
	)
		return sent;
}

/** Intersect the retained literal block with its provably unique source body. Never piece together disjoint spans. */
function retainedPart(original: string, sent: string, body: string): string | undefined {
	if (!body || !sent) return;
	const start = original.indexOf(body),
		at = original.indexOf(sent);
	if (start < 0 || at < 0 || original.lastIndexOf(body) !== start || original.lastIndexOf(sent) !== at) return;
	const lo = Math.max(at, start),
		hi = Math.min(at + sent.length, start + body.length);
	if (hi > lo) return original.slice(lo, hi);
}
/** Count only recognized outgoing content. Do not walk opaque payloads, tool arguments or schemas. */
export function requestReceipt(
	context: Context,
	payload: unknown,
	owner?: { chat: string; capture: DetailSink },
): WorkingReceipt {
	const capture = owner?.capture;
	const body = obj(payload);
	const items = body.messages ?? body.input ?? body.contents;
	const sources = new Map<string, WorkingSource>();
	// Controls use the stable source ID. Inspection identifies each distinct, attested public slice.
	const add = (s: WorkingSource) => sources.set(`${s.group}:${s.id}:${s.publicExcerpt ?? ""}`, s);
	let partial =
		!Array.isArray(items) ||
		!!(body.previous_response_id || body.thread_id || body.cachedContent || body.cached_content);
	if (body.instructions || body.system || body.systemInstruction)
		add(fixed("instructions", "Instructions and safeguards"));
	if (list(body.tools).length || list(obj(body.toolConfig).tools).length) add(fixed("tools", "Tool definitions"));
	const texts: string[] = [];
	const userTexts: string[] = [];
	const media = new Map<string, number>();
	const mediaCandidates = new Map<string, WorkingSource[]>();
	const summaries = new Set<string>();
	const results = new Map<string, { bytes: number; text?: string; error: boolean }>();
	const ambiguous = new Set<string>();
	function recordResult(id: unknown, content: unknown, error = false, mixed = false) {
		// Some Gemini routes omit call IDs. A name or the position among
		// parallel reads is not proof that a particular file was returned.
		if (typeof id !== "string" || !id) {
			partial = true;
			return;
		}
		if (results.has(id)) ambiguous.add(id);
		const only = Array.isArray(content) && content.length === 1 ? obj(content[0]) : {};
		const text =
			typeof content === "string"
				? content
				: (!only.type || only.type === "text" || only.type === "input_text" || only.type === "output_text") &&
					  !only.thought &&
					  !("reasoningContent" in only) &&
					  typeof only.text === "string"
					? only.text
					: undefined;
		results.set(id, { bytes: read(content, false), text: mixed ? undefined : text, error });
	}
	function read(content: unknown, collect = true, allowResults = false): number {
		let bytes = 0;
		for (const part of typeof content === "string" ? [content] : list(content)) {
			const b = obj(part);
			if ("reasoningContent" in b || b.thought === true) {
				add(fixed("opaque", "Protected provider context"));
				partial = true;
				continue;
			}
			const text = typeof part === "string" ? part : b.text;
			if (
				typeof text === "string" &&
				(!b.type || b.type === "text" || b.type === "input_text" || b.type === "output_text")
			) {
				if (collect) {
					texts.push(text);
					if (allowResults && capture) userTexts.push(text);
				} else bytes += Buffer.byteLength(text);
			} else if (
				!collect &&
				(b.source ||
					b.image ||
					b.image_url ||
					b.fileData ||
					b.inlineData ||
					b.input_audio ||
					b.video ||
					b.document ||
					(typeof b.type === "string" && /image|media|audio|video|file/.test(b.type)))
			) {
				// Media within a tool output or assistant message isn't a user attachment.
				partial = true;
			} else if (allowResults && b.type === "tool_result") {
				recordResult(b.tool_use_id, b.content, b.is_error === true);
			} else if (allowResults && b.functionResponse) {
				const response = obj(b.functionResponse);
				const value = obj(response.response);
				const error = "error" in value;
				const output = error ? value.error : value.output;
				const mixed = list(response.parts).length > 0;
				if (mixed || typeof output !== "string") partial = true;
				if (typeof output === "string") recordResult(response.id, output, error, mixed);
			} else if (allowResults && b.toolResult) {
				const result = obj(b.toolResult);
				recordResult(result.toolUseId, result.content, result.status === "error");
				if (!Array.isArray(result.content) || result.content.some(p => typeof obj(p).text !== "string"))
					partial = true;
			} else if (b.type === "compaction" && typeof b.content === "string") {
				summaries.add(b.content);
			} else if (b.type === "compaction" || b.type === "thinking" || b.type === "redacted_thinking") {
				add(fixed("opaque", "Protected provider context"));
				partial = true;
			} else if (collect) {
				const inline = obj(b.inlineData);
				const ref =
					obj(b.source).data ??
					obj(b.source).file_id ??
					obj(b.source).url ??
					b.file_id ??
					obj(b.image_url).url ??
					b.image_url ??
					obj(b.input_audio).data ??
					b.video_id ??
					inline.data ??
					obj(b.fileData).fileUri;
				if (typeof ref === "string" && ref) {
					const key = ref.startsWith("data:") ? ref.slice(ref.indexOf(",") + 1) : ref;
					media.set(key, (media.get(key) ?? 0) + 1);
				} else partial = true;
			}
		}
		return bytes;
	}
	for (const item of list(items)) {
		const row = obj(item);
		if (row.type === "function_call_output" || row.type === "custom_tool_call_output" || row.role === "tool") {
			const id = row.call_id ?? row.tool_call_id;
			recordResult(id, row.output ?? row.content);
		} else if (
			row.role === "user" ||
			row.role === "developer" ||
			row.role === "system" ||
			row.role === "assistant" ||
			row.role === "model"
		) {
			if (row.role === "system" || row.role === "developer")
				add(fixed("instructions", "Instructions and safeguards"));
			else add({ ...fixed("conversation", "Conversation messages"), group: "Conversation" });
			read(row.content ?? row.parts, row.role !== "assistant" && row.role !== "model", row.role === "user");
		} else if (row.type !== "function_call" && row.type !== "custom_tool_call") {
			add(fixed("opaque", "Protected provider context"));
			partial = true;
		}
	}
	// Live steering is converted separately. The original request's proofs cannot attest to this delta.
	const messages = body.type === "response.steer" ? [] : context.messages;
	const wireId = (id: string) => (results.has(id) ? id : id.split("|", 1)[0]!);
	const calls = new Set<string>();
	const toolResults = new Map<string, Extract<Message, { role: "toolResult" }>>();
	for (const m of messages) {
		if (m.role === "toolResult") {
			const id = wireId(m.toolCallId);
			if (!results.has(id)) continue;
			if (toolResults.has(m.toolCallId)) ambiguous.add(id);
			toolResults.set(m.toolCallId, m);
		} else if (m.role === "assistant") {
			for (const block of m.content) {
				if (block.type !== "toolCall") continue;
				const id = wireId(block.id);
				if (!results.has(id)) continue;
				if (calls.has(id)) ambiguous.add(id);
				calls.add(id);
			}
		}
	}
	for (const message of messages) {
		if (message.role === "assistant") {
			for (const block of message.content)
				if (block.type === "toolCall") {
					const id = wireId(block.id);
					const sent = results.get(id);
					if (sent !== undefined) {
						const result = toolResults.get(block.id);
						// Provider encoders can repair a missing result with a diagnostic.
						// A matching call ID is not evidence the requested source was read.
						const diagnostic = !result || result.isError || sent.error;
						let detail: { value: WorkingDetail; uncut: string } | undefined;
						let src = diagnostic ? fixed("tool-diagnostic", "Tool diagnostic") : callSource(block);
						if (block.name === "read" && !diagnostic) {
							const resolved = resolvedReadSource(result.details);
							if (resolved)
								src =
									src.form === "excerpt" && resolved.form !== "summary"
										? { ...resolved, form: "excerpt" }
										: resolved;
						}
						// Only the result paired with THIS call can grant a preview. Unrelated
						// message text, markup, private references, and mixed result blocks cannot.
						if (
							result?.toolName === block.name &&
							!diagnostic &&
							!ambiguous.has(id) &&
							sent.text !== undefined &&
							result.content.length === 1 &&
							result.content[0]?.type === "text"
						) {
							const original = result.content[0].text;
							if (block.name === "read" && typeof block.arguments.path === "string") {
								const meta = obj(obj(obj(result.details).meta).source);
								const requested = splitPathAndSel(block.arguments.path).path;
								const preview =
									meta.type === "internal" &&
									publicDocExcerpt.portion(result.details, requested, meta.value, original, sent.text);
								if (preview)
									src = {
										...src,
										label: requested,
										form: src.form === "summary" || sent.text === original ? src.form : "excerpt",
										publicExcerpt: preview,
									};
							} else if (capture && block.name === "essence_read" && src.closable) {
								const token = (result.details as { [essenceReadProof]?: object } | undefined)?.[
									essenceReadProof
								];
								const proof = token && reads.get(token);
								if (proof && proof.chat === owner?.chat && proof.id === block.arguments.id) {
									const kept = retainedPart(original, sent.text, proof.detail.text);
									if (kept) {
										detail = { value: { name: proof.detail.name, text: kept }, uncut: original };
										src = {
											...src,
											form: kept !== proof.detail.text || src.form === "excerpt" ? "excerpt" : "document",
										};
									}
								}
							} else if (block.name === "todo") {
								const progress = todoProgress(result.details, original, sent.text);
								if (progress)
									src = { ...src, label: "Task progress", form: "summary", publicExcerpt: progress };
							}
						}
						const row = { ...src, bytes: sent.bytes, reason: "Tool read or result" };
						if (detail) {
							sources.set(`manual:${id}`, row);
							capture?.(row, detail.value, detail.uncut);
						} else add(row);
						results.delete(id);
					}
				}
			continue;
		}
		const proof = (message as Message & { [provenance]?: Proof[] })[provenance] ?? [];
		for (const p of proof) {
			const metadata = sourceMetadata(p.source);
			if (p.native && summaries.delete(p.native)) add({ ...metadata, bytes: Buffer.byteLength(p.native) });
			else if (
				capture &&
				p.summary &&
				p.text &&
				message.role === "user" &&
				!message.providerPayload &&
				message.historyRewriteAt !== undefined &&
				metadata.id === summarySource(message.timestamp).id
			) {
				const frame = p.text,
					summary = p.summary;
				const at = frame.indexOf(summary),
					before = frame.slice(0, at),
					after = frame.slice(at + summary.length);
				// Exact user-frame match, including a provider retaining the host frame around a clipped body.
				const matches = userTexts.flatMap(sent => {
					if (sent === frame) return [{ sent, kept: summary }];
					if (at <= 0 || !sent.startsWith(before)) return [];
					const kept = after && sent.endsWith(after) ? sent.slice(at, -after.length) : sent.slice(at);
					return kept.trim() && summary.includes(kept) ? [{ sent, kept }] : [];
				});
				if (matches.length === 1) {
					const { sent, kept } = matches[0]!;
					const row = { ...metadata, bytes: Buffer.byteLength(sent) };
					add(row);
					const duplicate = messages.some(
						m =>
							m !== message &&
							(m.role === "user" || m.role === "developer") &&
							(typeof m.content === "string"
								? m.content.includes(sent)
								: m.content.some(b => b.type === "text" && b.text.includes(sent))),
					);
					if (!duplicate) capture(row, { name: "Conversation summary", text: kept }, summary);
				} else if (texts.some(t => t.includes(frame))) add({ ...metadata, bytes: Buffer.byteLength(frame) });
			} else if (p.text && texts.some(t => t.includes(p.text!)))
				add({ ...metadata, bytes: metadata.bytes ?? Buffer.byteLength(p.text) });
			else if (p.media) {
				const b = p.media;
				const keys =
					b.type === "video"
						? [b.videoId, b.preview?.data]
						: b.type === "audio"
							? [b.data]
							: [b.data, b.url, b.providerFile?.id, b.providerFile?.uri];
				const matches = [...new Set(keys.filter((key): key is string => !!key && media.has(key)))];
				if (matches.length !== 1) {
					partial = true;
					// An ambiguous alias is not evidence for any of the candidates sharing it.
					for (const key of matches) media.set(key, -1);
				} else {
					const key = matches[0]!;
					const candidates = mediaCandidates.get(key) ?? [];
					candidates.push(metadata);
					mediaCandidates.set(key, candidates);
				}
			}
		}
	}
	for (const [key, count] of media) {
		const candidates = mediaCandidates.get(key) ?? [];
		if (count !== candidates.length) partial = true;
		// One occurrence of identical bytes cannot tell us which of two source IDs survived clipping.
		if (count === candidates.length) for (const candidate of candidates) add(candidate);
	}
	if (summaries.size) add({ ...fixed("native-summary", "Provider summary"), form: "summary" });
	return {
		sources: [...sources.values()],
		partial: partial || results.size > 0 || summaries.size > 0 || ambiguous.size > 0,
	};
}
