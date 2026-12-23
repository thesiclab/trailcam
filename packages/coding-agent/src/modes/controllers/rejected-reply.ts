import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { isReplyRejection, isSilentAbort } from "../../session/transcript/messages";
import { canonicalizeMessage } from "../../session/transcript/thinking-display";
import type { Transcript, TranscriptBlock } from "../../ui/shell/transcript";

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
 * Without a correction (an interrupt, an error, only tool calls) the rejected reply stays.
 */
export class RejectedReplyTracker {
	/** Blocks of the reply a rejection arriving now is about. */
	#last: readonly TranscriptBlock[] | undefined;
	/** Blocks of the rejected reply whose correction is awaited. */
	#rejected: readonly TranscriptBlock[] | undefined;

	/** A reply ended, drawn as `blocks` (kept by reference: a usage row may join them later). */
	reply(message: AssistantMessage, blocks: readonly TranscriptBlock[], transcript: Transcript): void {
		if (isAnswer(message)) {
			for (const block of this.#rejected ?? []) transcript.remove(block);
			this.#rejected = undefined;
			this.#last = blocks;
			return;
		}
		// A silently aborted attempt runs again; an interrupt ends the wait for a correction.
		if (message.stopReason === "aborted" && !isSilentAbort(message)) this.#rejected = undefined;
		this.#last = this.#rejected;
	}

	/** Any message other than a reply or a tool result. */
	observe(message: AgentMessage): void {
		if (message.role === "custom" && isReplyRejection(message)) this.#rejected = this.#last;
		// What the agent answers after a prompt or a delivery the person sees is no correction.
		else if (message.role === "user" || (message.role === "developer" && message.synthetic))
			this.#last = this.#rejected = undefined;
		else if (message.role === "custom" && message.display) this.#rejected = undefined;
	}
}
