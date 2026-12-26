import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { syncOpenAIResponsesHistoryTexts } from "@oh-my-pi/pi-ai/utils";
import * as prompt from "@oh-my-pi/pi-utils/prompt";
import { applyReplace } from "../edit/magic-tools";
import { normalizeToLF } from "../edit/normalize";
import correctionPrompt from "../prompts/system/reply-correction.md" with { type: "text" };
import { type ReplyRejectionDetails, rejectionOf } from "./transcript/messages";
import { projectAssistantReply } from "./transcript/reply";

/** Asks the agent to replace only the wrong lines of the answer a check sent back. */
export function correctionRequest(reason: string, textOnly: boolean): string {
	return prompt.render(correctionPrompt, { reason, textOnly }).trim();
}

export function replyText(message: AssistantMessage): string {
	return message.content.flatMap(block => (block.type === "text" ? block.text : [])).join("\n\n");
}

/** `original` with every replacement in `answer`; undefined when `answer` is anything else or one does not fit. */
function replaceLines(original: string, answer: string): string | undefined {
	let text = normalizeToLF(original);
	let applied = false;
	let failed = false;
	const rest = normalizeToLF(answer).replace(
		/<old>\n?([\s\S]*?)\n?<\/old>\s*<new>\n?([\s\S]*?)\n?<\/new>/g,
		(_, old_string: string, new_string: string) => {
			const result = applyReplace(text, { old_string, new_string });
			if ("error" in result) failed = true;
			else text = result.content;
			applied = true;
			return "";
		},
	);
	// Some models put the pairs in a code fence.
	return applied && !failed && !rest.replace(/^\s*```\w*\s*```\s*$/, "").trim() ? text : undefined;
}

/** The rejection whose replacements the agent's next answer holds; undefined when none is awaited. */
export function awaitedCorrection(history: readonly AgentMessage[]): ReplyRejectionDetails | undefined {
	// A reply that already answered the request ends the wait: later ones are about something else.
	const request = history.findLast(
		entry =>
			entry.role === "user" ||
			(entry.role === "assistant" && entry.correction !== undefined) ||
			(entry.role === "custom" && rejectionOf(entry) !== undefined),
	);
	const rejection = request?.role === "custom" ? rejectionOf(request) : undefined;
	return rejection?.caughtBy ? rejection : undefined;
}

/**
 * Turns an answer that holds replacements for the one a check sent back into the full corrected answer, in place.
 * When they do not fit, the answer stays as the agent wrote it. Either way it is marked, and the model is told from the
 * mark which version counts (`correctionNote`).
 */
export function applyCorrection(message: AssistantMessage, history: readonly AgentMessage[]): void {
	if (message.stopReason !== "stop" && message.stopReason !== "length") return;
	if (message.content.some(block => block.type === "toolCall") || !replyText(message).trim()) return;
	const rejection = awaitedCorrection(history);
	if (!rejection) return;
	const original = history.findLast(
		entry => entry.role === "assistant" && entry.timestamp === rejection.rejectedReply,
	) as AssistantMessage | undefined;
	const text =
		original && message.stopReason === "stop"
			? replaceLines(replyText(original), replyText(projectAssistantReply(message).message))
			: undefined;
	const applied = !!text?.trim();
	message.correction = { rejectedReply: rejection.rejectedReply, caughtBy: rejection.caughtBy, applied };
	if (!applied) return;
	message.content = [
		...message.content.filter(block => block.type !== "text"),
		{ type: "text", text: text! },
		...original!.content.filter(block => block.type === "image"),
	];
	// This payload is sent back word for word, so without the corrected text it has to go.
	if (message.providerPayload?.type === "openaiResponsesHistory")
		message.providerPayload = syncOpenAIResponsesHistoryTexts(message.providerPayload, [text!]);
}
