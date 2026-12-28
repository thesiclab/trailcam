import type { AgentMessage } from "@thesiclab/trailcam-agent-core";
import type { AssistantMessage } from "@thesiclab/trailcam-ai";
import { syncOpenAIResponsesHistoryTexts } from "@thesiclab/trailcam-ai/utils";
import * as prompt from "@thesiclab/trailcam-utils/prompt";
import { applyReplace } from "../edit/magic-tools";
import { normalizeToLF } from "../edit/normalize";
import correctionPrompt from "../prompts/system/reply-correction.md" with { type: "text" };
import { awaitedCorrection } from "./transcript/messages";
import { projectAssistantReply } from "./transcript/reply";

/** Asks the agent to replace only the wrong lines of the answer a check sent back. */
export function correctionRequest(reason: string, textOnly: boolean): string {
	return prompt.render(correctionPrompt, { reason, textOnly }).trim();
}

export function replyText(message: AssistantMessage): string {
	return message.content.flatMap(block => (block.type === "text" ? block.text : [])).join("\n\n");
}

/** Takes out the line break a deletion at `at` left behind, if it emptied a whole line. */
function closeGap(text: string, at: number): string {
	if (at > 0 && text[at - 1] !== "\n") return text;
	if (text[at] === "\n") return text.slice(0, at) + text.slice(at + 1);
	return at === text.length ? text.slice(0, -1) : text;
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
			else
				text = new_string || /^\n|\n$/.test(old_string) ? result.content : closeGap(result.content, result.step.at);
			applied = true;
			return "";
		},
	);
	// Some models put the pairs in a code fence.
	return applied && !failed && !rest.replace(/^\s*```\w*\s*```\s*$/, "").trim() ? text : undefined;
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
	const finished = message.stopReason === "stop";
	const answer = replyText(projectAssistantReply(message).message);
	const text = original && finished ? replaceLines(replyText(original), answer) : undefined;
	const applied = !!text?.trim();
	// Replacements that failed are no correction by themselves; any other finished answer is one.
	const outcome = applied ? "applied" : finished && !/<(?:old|new)>/.test(answer) ? "rewritten" : "unchanged";
	message.correction = { rejectedReply: rejection.rejectedReply, caughtBy: rejection.caughtBy, outcome };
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
