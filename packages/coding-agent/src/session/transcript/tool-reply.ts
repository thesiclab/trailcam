import type { MessageReplyTarget, ToolCall, ToolResultMessage } from "@thesiclab/trailcam-ai";
import { formatFullOutputReference, type OutputMeta } from "../../tools/output-meta-format";
import type { SessionEntry } from "../session-entries";
import { textContent } from "./transcript-entry";

// Bound both sections so a large argument cannot crowd out the result of the call.
const MAX_ARGUMENTS = 2_000;
const MAX_OUTPUT = 4_000;

type ToolExchange = { id: string; call: ToolCall; result: ToolResultMessage };

/** Resolve one completed call on this branch, without crossing a reset or sharing a private turn. */
export function findToolExchange(
	branch: readonly SessionEntry[],
	target: { callId: string } | { entryId: string },
	includePrivate: boolean,
): ToolExchange | undefined {
	let exchange: Omit<ToolExchange, "call"> | undefined;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i]!;
		if (entry.type === "reset_boundary") break;
		if (entry.type !== "message") continue;
		const { message } = entry;
		if (!exchange) {
			if (message.role !== "toolResult") continue;
			if ("entryId" in target ? entry.id !== target.entryId : message.toolCallId !== target.callId) continue;
			if (!includePrivate && entry.privateTurn) return undefined;
			exchange = { id: entry.id, result: message };
		} else if (message.role === "assistant") {
			const { toolCallId } = exchange.result;
			const call = message.content.find(block => block.type === "toolCall" && block.id === toolCallId);
			if (call) return includePrivate || !entry.privateTurn ? { ...exchange, call } : undefined;
		}
	}
	return undefined;
}

function excerpt(text: string, limit: number): string {
	if (text.length <= limit) return text;
	const end = text.charCodeAt(limit - 1);
	return `${text.slice(0, end >= 0xd800 && end <= 0xdbff ? limit - 1 : limit)}…`;
}

/** Plain quotation for the existing Reply marker, or the full stored text for its history link. */
export function quoteToolExchange({ id, call, result }: ToolExchange, bounded: boolean): string {
	const args = JSON.stringify(call.arguments);
	const output = textContent(result.content, "\n");
	const title = `Tool: ${call.name}\nArguments:`;
	const label = result.isError ? "Output (error):" : "Output:";
	if (!bounded) return `${title} ${args}\n${label}\n${output}`;
	let quote = `${title} ${excerpt(args, MAX_ARGUMENTS)}\n${label}\n${excerpt(output, MAX_OUTPUT)}`;
	if (args.length > MAX_ARGUMENTS || output.length > MAX_OUTPUT) {
		quote += `\nFull recorded call and output: history://current/tool/${id}`;
		// Built-in tools often summarize or truncate before recording a result. Keep their own
		// recovery notice if this second cut hid it from the excerpt.
		if (output.length > MAX_OUTPUT) {
			const meta = (result.details as { meta?: OutputMeta } | undefined)?.meta;
			const artifact = meta?.truncation?.artifactId
				? meta.truncation
				: meta?.limits?.columnTruncated?.artifactId
					? meta.limits.columnTruncated
					: meta?.minimized;
			const artifactId = artifact?.artifactId;
			if (artifact && typeof artifactId === "string" && /^[\w.-]+$/.test(artifactId)) {
				const elided = "artifactElidedBytes" in artifact ? artifact.artifactElidedBytes : undefined;
				quote += `\n${formatFullOutputReference(artifactId, typeof elided === "number" ? elided : undefined)}`;
			}
		}
	}
	return quote;
}

export function toolCallReplyTarget(exchange: ToolExchange): MessageReplyTarget {
	return {
		id: exchange.id,
		at: exchange.result.timestamp,
		excerpt: exchange.call.name,
		toolCall: quoteToolExchange(exchange, true),
	};
}
