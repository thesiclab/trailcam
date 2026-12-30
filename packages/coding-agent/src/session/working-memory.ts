/** Host-only receipts. Never persist prompts, names, paths, tool output, credentials or reasoning. */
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
	/** Owner-only display: exact outgoing text with a proof from an approved public document read. */
	publicExcerpt?: string;
}
export interface WorkingReceipt {
	sources: readonly WorkingSource[];
	partial: boolean;
	exclusion?: "present" | "unverified";
}
interface WorkingState {
	last: Accessor<WorkingReceipt | undefined>;
	publish(receipt: WorkingReceipt): void;
}
const sessions = new WeakMap<object, { id: string; state: WorkingState }>();
export function workingMemory(session: Pick<ReadonlySessionManager, "getSessionId">): WorkingState {
	const id = session.getSessionId();
	const prior = sessions.get(session);
	if (prior?.id === id) return prior.state;
	const last = signal<WorkingReceipt | undefined>(undefined);
	const state = { last, publish: (receipt: WorkingReceipt) => last.set(receipt) };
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

/** Count only recognized outgoing content. Do not walk opaque payloads, tool arguments or schemas. */
export function requestReceipt(context: Context, payload: unknown): WorkingReceipt {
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
					  typeof only.text === "string"
					? only.text
					: undefined;
		results.set(id, { bytes: read(content, false), text: mixed ? undefined : text, error });
	}
	function read(content: unknown, collect = true): number {
		let bytes = 0;
		for (const part of typeof content === "string" ? [content] : list(content)) {
			const b = obj(part);
			if ("reasoningContent" in b) {
				add(fixed("opaque", "Protected provider context"));
				partial = true;
				continue;
			}
			const text = typeof part === "string" ? part : b.text;
			if (
				typeof text === "string" &&
				(!b.type || b.type === "text" || b.type === "input_text" || b.type === "output_text")
			) {
				if (collect) texts.push(text);
				else bytes += Buffer.byteLength(text);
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
			} else if (b.type === "tool_result") {
				recordResult(b.tool_use_id, b.content, b.is_error === true);
			} else if (b.functionResponse) {
				const response = obj(b.functionResponse);
				const value = obj(response.response);
				const error = "error" in value;
				const output = error ? value.error : value.output;
				const mixed = list(response.parts).length > 0;
				if (mixed || typeof output !== "string") partial = true;
				if (typeof output === "string") recordResult(response.id, output, error, mixed);
			} else if (b.toolResult) {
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
			read(row.content ?? row.parts, row.role !== "assistant" && row.role !== "model");
		} else if (row.type !== "function_call" && row.type !== "custom_tool_call") {
			add(fixed("opaque", "Protected provider context"));
			partial = true;
		}
	}
	// Live steering is converted separately. The original request's proofs cannot attest to this delta.
	const messages = body.type === "response.steer" ? [] : context.messages;
	const toolResults = new Map(messages.flatMap(m => (m.role === "toolResult" ? [[m.toolCallId, m] as const] : [])));
	for (const message of messages) {
		if (message.role === "assistant") {
			for (const block of message.content)
				if (block.type === "toolCall") {
					const id = results.has(block.id) ? block.id : block.id.split("|", 1)[0]!;
					const sent = results.get(id);
					if (sent !== undefined) {
						const result = toolResults.get(block.id);
						// Provider encoders can repair a missing result with a diagnostic.
						// A matching call ID is not evidence the requested source was read.
						const diagnostic = !result || result.isError || sent.error;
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
							block.name === "read" &&
							result?.toolName === "read" &&
							!diagnostic &&
							!ambiguous.has(id) &&
							typeof block.arguments.path === "string" &&
							result.content.length === 1 &&
							result.content[0]?.type === "text"
						) {
							const meta = obj(obj(obj(result.details).meta).source);
							const preview =
								meta.type === "internal"
									? publicDocExcerpt.portion(
											result.details,
											splitPathAndSel(block.arguments.path).path,
											meta.value,
											result.content[0].text,
											sent.text,
										)
									: undefined;
							if (preview !== undefined) src = { ...src, publicExcerpt: preview };
						}
						add({ ...src, bytes: sent.bytes, reason: "Tool read or result" });
						results.delete(id);
					}
				}
			continue;
		}
		const proof = (message as Message & { [provenance]?: Proof[] })[provenance] ?? [];
		for (const p of proof) {
			if (p.native && summaries.delete(p.native)) add({ ...p.source, bytes: Buffer.byteLength(p.native) });
			else if (p.text && texts.some(t => t.includes(p.text!)))
				add({ ...p.source, bytes: p.source.bytes ?? Buffer.byteLength(p.text) });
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
					candidates.push(p.source);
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
