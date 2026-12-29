import { parseTextSignature } from "@thesiclab/trailcam-ai/providers/openai-shared";
import type { UserMessage } from "@thesiclab/trailcam-ai";
import type { SessionEntry } from "../../session/session-entries";

/** E4 contract v1 limits apply to compact UTF-8 JSON, not JS code units or tokens. */
const MAX_MESSAGES = 128;
const MAX_MESSAGES_BYTES = 24_576;
const MAX_TEXT_BYTES = 16_384;
const TOOL_LINE_CHARS = 160;
/** Secret shapes masked in tool lines and page questions before they leave the machine (same families as the companion's scan). */
const SECRET_SHAPES =
	/-----BEGIN [A-Z ]*PRIVATE KEY-----|\bAKIA[0-9A-Z]{16}\b|\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_\w{20,}|\bsk-[\w-]{20,}|\bxox[abprs]-[\w-]{10,}|\bAIza[\w-]{30,}|\bglpat-[\w-]{20,}|\bops_[\w-]{40,}|\b\d{8,10}:AA[\w-]{30,}|\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]*|\b(?:password|passwd|secret|token|api[_-]?key|private[_-]?key|authorization)\b\s*[:=]\s*\S+|\bbearer\s+\S+/gi;

export interface LearningMessage {
	role: "user" | "assistant";
	text: string;
}

export interface LearningInterval {
	start: number;
	end: number;
	firstId: string;
	lastId: string;
}

/** `text` without the secret shapes above. */
export function maskSecretShapes(text: string): string {
	return text.replace(SECRET_SHAPES, "[redacted]");
}

/** One short line per tool call: the tool and its main argument. Results never enter a learning slice. */
export function toolLine(name: string, args: unknown): string {
	const a = typeof args === "object" && args !== null ? (args as Record<string, unknown>) : {};
	const main = ["command", "path", "file_path", "pattern", "query", "url", "prompt"]
		.map(k => a[k])
		.find(v => typeof v === "string" && v.trim());
	const body = typeof main === "string" ? main : JSON.stringify(a);
	const flat = maskSecretShapes(`[tool] ${name}: ${body}`).replace(/\s+/g, " ").trim();
	if (flat.length <= TOOL_LINE_CHARS) return flat;
	const end = (flat.codePointAt(TOOL_LINE_CHARS - 1) ?? 0) > 0xffff ? TOOL_LINE_CHARS - 1 : TOOL_LINE_CHARS;
	return `${flat.slice(0, end)}...`;
}

/** Determine range endpoints at shutdown without assembling the slice or opening attachments. */
export function eligible(entry: SessionEntry): boolean {
	if (entry.type !== "message") return false;
	const m = entry.message;
	if (m.role === "assistant" && m.content.some(p => p.type === "toolCall")) return true;
	if (m.role === "user") return typedText(m) !== undefined;
	return (
		m.role === "assistant" &&
		m.stopReason === "stop" &&
		m.content.some(p => {
			if (p.type !== "text" || !/\S/.test(p.text)) return false;
			const phase = parseTextSignature(p.textSignature)?.phase;
			return !phase || phase === "final_answer";
		})
	);
}

/** What the person typed in a message, without pastes, files or secret chips; undefined when someone else sent or wrote it. */
export function typedText(m: UserMessage): string | undefined {
	if (m.attribution !== "user" || m.synthetic || m.parentIrc) return;
	if (m.typed !== undefined) return m.typed.trim() ? m.typed : undefined;
	// A message without a document can still be typed: older versions stored none.
	// In a structured prompt, content can be the model projection of a paste, file, or secret chip.
	const text = m.richText
		? m.richText.map(p => (typeof p === "string" ? p : p.type === "md" ? p.data : " ")).join("")
		: typeof m.content === "string"
			? m.content
			: m.content
					.filter(p => p.type === "text")
					.map(p => p.text)
					.join("\n");
	return text.trim() ? text : undefined;
}

/** Read the local journal's display fields; never reuse prompt expansion or provider replay. */
export function visibleMessage(entry: SessionEntry): LearningMessage | undefined {
	if (entry.type !== "message") return;
	const m = entry.message;
	if (m.role === "user") {
		const text = typedText(m);
		if (text) return { role: "user", text };
	} else if (m.role === "assistant") {
		const parts: string[] = [];
		for (const p of m.content) {
			if (p.type === "toolCall") {
				parts.push(toolLine(p.name, p.arguments));
				continue;
			}
			if (p.type !== "text" || m.stopReason !== "stop") continue;
			const phase = parseTextSignature(p.textSignature)?.phase;
			if (!phase || phase === "final_answer") parts.push(p.text);
		}
		const text = parts.join("\n");
		if (text.trim()) return { role: "assistant", text };
	}
}

export type LearningSlice = LearningInterval & ({ messages: LearningMessage[] } | { reason: "message_too_large" });

/** Split an already-authorized inclusive branch interval at whole-message boundaries. An oversized entry is
 * reported by itself so it cannot make later entries disappear, or be transmitted under a different range ID. */
export function* learningSlices(
	branch: readonly SessionEntry[],
	from: number,
	through: number,
	userDays?: Map<LearningMessage, number>,
): Generator<LearningSlice> {
	let messages: LearningMessage[] = [];
	let size = 2; // []
	let start = 0;
	let end = 0;
	function interval(start: number, end: number): LearningInterval {
		return { start, end, firstId: branch[start].id, lastId: branch[end].id };
	}
	for (let i = from; i <= through; i++) {
		const message = visibleMessage(branch[i]);
		if (!message) continue;
		const oversize = Buffer.byteLength(message.text) > MAX_TEXT_BYTES;
		const bytes = oversize ? 0 : Buffer.byteLength(JSON.stringify(message));
		if (messages.length && (oversize || messages.length === MAX_MESSAGES || size + 1 + bytes > MAX_MESSAGES_BYTES)) {
			yield { ...interval(start, end), messages };
			messages = [];
			size = 2;
		}
		if (oversize || bytes + 2 > MAX_MESSAGES_BYTES) {
			yield { ...interval(i, i), reason: "message_too_large" };
			continue;
		}
		if (message.role === "user" && userDays)
			userDays.set(message, Math.floor(Date.parse(branch[i].timestamp) / 86_400_000));
		if (!messages.length) start = i;
		end = i;
		const last = messages.at(-1);
		const merged = last?.role === "assistant" && message.role === "assistant" && last.text + "\n" + message.text;
		if (merged && Buffer.byteLength(merged) <= MAX_TEXT_BYTES) {
			// Tool lines and the reply after them stay one assistant turn.
			size += Buffer.byteLength(JSON.stringify(merged)) - Buffer.byteLength(JSON.stringify(last.text));
			last.text = merged;
			continue;
		}
		size += bytes + (messages.length ? 1 : 0);
		messages.push(message);
	}
	if (messages.length) yield { ...interval(start, end), messages };
}
