import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { isSilentAbort, rejectedReplyOf } from "../../session/transcript/messages";
import { canonicalizeMessage } from "../../session/transcript/thinking-display";
import type { Transcript, TranscriptBlock } from "../../ui/shell/transcript";

/** Blocks of corrections that took a rejected reply off the transcript. */
const corrections = new WeakSet<TranscriptBlock>();

/** Whether cutting `blocks` takes away a correction, so the reply it replaced has to be drawn again. */
export function includesCorrection(blocks: readonly TranscriptBlock[]): boolean {
	return blocks.some(block => corrections.has(block));
}

/** A finished text answer: the only reply a Stop check can reject, and the only one that corrects it. */
function isAnswer(message: AssistantMessage): boolean {
	return (
		message.stopReason === "stop" &&
		message.content.some(block => block.type === "text" && canonicalizeMessage(block.text)) &&
		!message.content.some(block => block.type === "toolCall")
	);
}

/**
 * Takes a reply a Stop check rejected off the transcript once its correction is drawn. The live view and
 * a replay feed it the same messages, so both show the same replies; the session file keeps them all.
 * A rejection names its reply, since a slow check can finish after later replies. Whenever it is unclear
 * which reply was rejected, or whether an answer corrects it, every reply stays.
 */
export class RejectedReplyTracker {
	/** Blocks of each answer drawn, by its message's timestamp; none for a timestamp two answers share. */
	readonly #answers = new Map<number, readonly TranscriptBlock[]>();
	/** Timestamp of the rejected reply whose correction is awaited. */
	#rejected: number | undefined;
	/** Something other than a rejection is waiting for the agent's next answer. */
	#asked = false;

	/** A reply ended, drawn as `blocks` (kept by reference: a usage row may join them later). */
	reply(message: AssistantMessage, blocks: readonly TranscriptBlock[], transcript: Transcript): void {
		if (!isAnswer(message)) {
			// A silently aborted attempt runs again; an interrupt ends the wait for a correction.
			if (message.stopReason === "aborted" && !isSilentAbort(message)) this.#rejected = undefined;
			return;
		}
		const hidden = this.#rejected === undefined ? undefined : this.#answers.get(this.#rejected);
		if (hidden?.length) {
			for (const block of hidden) transcript.remove(block);
			this.#answers.delete(this.#rejected!);
			corrections.add(blocks[0]!);
		}
		this.#rejected = undefined;
		this.#asked = false;
		this.#answers.set(message.timestamp, this.#answers.has(message.timestamp) ? [] : blocks);
	}

	/** Any message other than a reply or a tool result. */
	observe(message: AgentMessage): void {
		const rejected = message.role === "custom" ? rejectedReplyOf(message) : undefined;
		if (rejected !== undefined) {
			this.#rejected = this.#asked ? undefined : rejected;
		} else if (
			message.role === "user" ||
			(message.role === "developer" && message.synthetic) ||
			// A row the model never sees changes nothing about its next answer.
			(message.role === "custom" && message.display && !message.excludeFromContext)
		) {
			this.#rejected = undefined;
			this.#asked = true;
		}
	}
}
