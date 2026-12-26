import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { replyText } from "../../session/reply-correction";
import {
	CORRECTION_ENDED_MESSAGE_TYPE,
	isSilentAbort,
	type ReplyRejectionDetails,
	rejectionOf,
} from "../../session/transcript/messages";
import { canonicalizeMessage } from "../../session/transcript/thinking-display";
import type { TranscriptBlock } from "../../ui/shell/transcript";
import type { ReplayTarget } from "../utils/ui-helpers";

/** Blocks of corrections that took a rejected reply off the transcript. */
const corrections = new WeakSet<TranscriptBlock>();

/** Whether cutting `blocks` takes away a correction, so the reply it replaced has to be drawn again. */
export function includesCorrection(blocks: readonly TranscriptBlock[]): boolean {
	return blocks.some(block => corrections.has(block));
}

type CardTarget = Pick<ReplayTarget, "presentToolCall" | "splitToolDetails" | "viewSession"> & {
	readonly shell: Pick<ReplayTarget["shell"], "transcript">;
};

/** Show the caught version in the tool details, as the card of a call. */
function keepCaught(
	ctx: CardTarget,
	text: string,
	{ rejectedReply, caughtBy }: ReplyRejectionDetails,
	before: TranscriptBlock,
): void {
	const id = `caught:${rejectedReply}`;
	const card = ctx.presentToolCall(
		{
			name: "caught answer",
			// `i` is the row's summary in the chat.
			args: { i: `by ${caughtBy}`, by: caughtBy },
			tool: undefined,
			id,
			cwd: ctx.viewSession.sessionManager.getCwd(),
			timestamp: rejectedReply,
			unsaved: true,
		},
		{ before },
	);
	card.updateResult({ content: [{ type: "text", text }] }, false, id, rejectedReply);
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
 * Takes a reply a Stop check rejected off the transcript once its correction is drawn, and keeps the caught
 * version in the tool details. The live view and
 * a replay feed it the same messages, so both show the same replies; the session file keeps them all.
 * A rejection names its reply, since a slow check can finish after later replies. Whenever it is unclear
 * which reply was rejected, or whether an answer corrects it, every reply stays.
 */
export class RejectedReplyTracker {
	/** Blocks of each answer drawn, by its message's timestamp; none for a timestamp two answers share. */
	readonly #answers = new Map<number, { text: string; blocks: readonly TranscriptBlock[] }>();
	/** The rejection whose correction is awaited. */
	#rejected: ReplyRejectionDetails | undefined;
	/** Something other than a rejection is waiting for the agent's next answer. */
	#asked = false;

	/** The next answer holds replacements of single lines: only the finished answer is worth drawing. */
	get correcting(): boolean {
		return this.#rejected?.caughtBy !== undefined;
	}

	/** A reply ended, drawn as `blocks` (kept by reference: a usage row may join them later). */
	reply(message: AssistantMessage, blocks: readonly TranscriptBlock[], ctx: CardTarget): void {
		if (!isAnswer(message)) {
			// A silently aborted attempt runs again; an interrupt ends the wait for a correction.
			if (message.stopReason === "aborted" && !isSilentAbort(message)) this.#rejected = undefined;
			return;
		}
		// Replacements that did not fit leave the original where it is, with the agent's text below it.
		const applied = message.correction?.outcome === "applied" ? message.correction : undefined;
		const corrected = applied ?? (this.correcting ? undefined : this.#rejected);
		const hidden = corrected && this.#answers.get(corrected.rejectedReply);
		if (hidden?.blocks.length) {
			for (const block of hidden.blocks) ctx.shell.transcript.remove(block);
			this.#answers.delete(corrected!.rejectedReply);
			corrections.add(blocks[0]!);
			if (corrected!.caughtBy && ctx.splitToolDetails) keepCaught(ctx, hidden.text, corrected!, blocks[0]!);
		}
		this.#rejected = undefined;
		this.#asked = false;
		const shared = this.#answers.has(message.timestamp);
		this.#answers.set(message.timestamp, { text: replyText(message), blocks: shared ? [] : blocks });
	}

	/** Any message other than a reply or a tool result. */
	observe(message: AgentMessage): void {
		const rejected = message.role === "custom" ? rejectionOf(message) : undefined;
		if (rejected !== undefined) {
			this.#rejected = this.#asked ? undefined : rejected;
		} else if (message.role === "custom" && message.customType === CORRECTION_ENDED_MESSAGE_TYPE) {
			this.#rejected = undefined;
		} else if (
			message.role === "user" ||
			// Replacements say themselves which reply they correct.
			(!this.correcting &&
				((message.role === "developer" && message.synthetic) ||
					// A row the model never sees changes nothing about its next answer.
					(message.role === "custom" && message.display && !message.excludeFromContext)))
		) {
			this.#rejected = undefined;
			this.#asked = true;
		}
	}
}
