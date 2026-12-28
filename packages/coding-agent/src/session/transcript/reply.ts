import type { AssistantMessage, MessageReplyTarget } from "@thesiclab/trailcam-ai";
import { presentNarrationAsAnswer } from "@thesiclab/trailcam-ai/utils/narration";
import { singleLine, stripControl } from "@thesiclab/trailcam-tui/text/sanitize";
import { segmentGraphemes } from "@thesiclab/trailcam-utils/graphemes";
import type { SessionEntry } from "../session-entries";
import { type SessionMessageEntryLike, textContent } from "./transcript-entry";

const MARKER_START = '<reply-to id="';
const MARKER_END = '"/>';
const ENTRY_ID = /^[\w.-]+$/;

/** The leading display marker, or an unfinished prefix to withhold while streaming. */
function splitAssistantReply(text: string, streaming: boolean): { id?: string; text: string } {
	if (!text.startsWith(MARKER_START)) {
		return { text: streaming && MARKER_START.startsWith(text) ? "" : text };
	}
	const tail = text.slice(MARKER_START.length);
	const quote = tail.indexOf('"');
	const id = quote === -1 ? tail : tail.slice(0, quote);
	if (quote !== -1 && ENTRY_ID.test(id) && tail.startsWith(MARKER_END, quote)) {
		return { id, text: tail.slice(quote + MARKER_END.length).replace(/^[ \t]*\r?\n/, "") };
	}
	const pending =
		quote === -1 ? !id || ENTRY_ID.test(id) : ENTRY_ID.test(id) && MARKER_END.startsWith(tail.slice(quote));
	return { text: streaming && pending ? "" : text };
}

/** Strip a marker from the first visible text block without mutating provider history. */
export function projectAssistantReply(
	message: AssistantMessage,
	streaming = false,
): { id?: string; message: AssistantMessage } {
	const index = message.content.findIndex(block => block.type === "text" && block.text !== "");
	const block = message.content[index];
	if (block?.type !== "text") return { message };
	const reply = splitAssistantReply(block.text, streaming);
	if (reply.text === block.text) return { message };
	const content = message.content.slice();
	content[index] = { ...block, text: reply.text };
	return { id: reply.id, message: { ...message, content } };
}

/**
 * Whether an entry may be the target of a reply. A private turn qualifies only with `includePrivate`:
 * pass it when no collab guest can see the reply (with Essence on, every solo turn is private).
 */
export function isMessageReplyTarget(
	entry: SessionMessageEntryLike,
	includePrivate: boolean,
): entry is SessionMessageEntryLike & {
	message: Extract<SessionMessageEntryLike["message"], { role: "user" | "assistant" }>;
} {
	return (
		(includePrivate || !entry.privateTurn) && (entry.message.role === "user" || entry.message.role === "assistant")
	);
}

/** Take the same first-line snapshot for selected and assistant-authored replies. */
export function messageReplyTarget(
	entry: SessionMessageEntryLike,
	includePrivate: boolean,
): MessageReplyTarget | undefined {
	if (!isMessageReplyTarget(entry, includePrivate)) return undefined;
	const { message } = entry;
	const source =
		message.role === "assistant" ? projectAssistantReply(presentNarrationAsAnswer(message)).message : message;
	const text = textContent(source.content);
	const newline = text.search(/[\r\n\u2028\u2029]/);
	const line = singleLine(stripControl(newline < 0 ? text : text.slice(0, newline))).trim();
	if (line.length <= 80) return { id: entry.id, excerpt: line, at: message.timestamp };
	let end = 0;
	for (const { index, segment } of segmentGraphemes(line)) {
		if (index + segment.length > 80) break;
		end = index + segment.length;
	}
	return { id: entry.id, excerpt: line.slice(0, end), at: message.timestamp };
}

/** Resolve the compact display of an explicit reply, including replies to a referenced call. */
export function replyQuoteTarget(entry: SessionMessageEntryLike, includePrivate: boolean): MessageReplyTarget | undefined {
	if (entry.message.role === "toolResult") {
		if (!includePrivate && entry.privateTurn) return undefined;
		return { id: entry.id, excerpt: entry.message.toolName, at: entry.message.timestamp };
	}
	return messageReplyTarget(entry, includePrivate);
}

/** Revalidate a draft's target on send, dequeue, or failed submission. */
export function findDraftReplyEntry(
	branch: readonly SessionEntry[],
	target: MessageReplyTarget,
	includePrivate: boolean,
): SessionMessageEntryLike | undefined {
	const entry = findReplyEntry(branch, target.id, includePrivate);
	if (!entry) return undefined;
	const valid =
		target.toolCall === undefined ? isMessageReplyTarget(entry, includePrivate) : entry.message.role === "toolResult";
	return valid ? entry : undefined;
}

/** Resolve only on the current side of the most recent conversation reset. */
export function findReplyEntry(
	branch: readonly SessionEntry[],
	id: string,
	includePrivate: boolean,
): SessionMessageEntryLike | undefined {
	const entry = branch.findLast(row => row.id === id || row.type === "reset_boundary");
	return entry?.id === id && entry.type === "message" && (includePrivate || !entry.privateTurn) ? entry : undefined;
}
