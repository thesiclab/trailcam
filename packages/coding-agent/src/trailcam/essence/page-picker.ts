import { completeSimple, type Model } from "@oh-my-pi/pi-ai";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { prompt } from "@oh-my-pi/pi-utils";
import type { ExtensionContext } from "../../extensibility/extensions/types";
import { journalCompletion } from "../../session/model-usage-journal";
import type { SessionEntry } from "../../session/session-entries";
import questionPrompt from "./page-question.md" with { type: "text" };
import systemPrompt from "./page-picker.md" with { type: "text" };
import { visibleText } from "./transcript";

export const PICKER_MODEL = "claude-haiku-5-5";
/** The heading a reply puts above its open questions. */
const OPEN_QUESTIONS = "Still waiting on you";
/** An older message no longer adds to the companion's ranking. */
const EARLIER_MESSAGES = 10;
const TURN_CHARS = 8_000;

export interface Turn {
	role: "user" | "assistant";
	text: string;
}
/** One page worth asking about: its landscape ID and one line on what it is about. */
export interface Candidate {
	id: string;
	about: string;
}

/** The person's last messages and the last reply before each, oldest first, masked before they are cut. */
export function recentTurns(branch: readonly SessionEntry[], mask: (text: string) => string): Turn[] {
	const turns: Turn[] = [];
	let messages = 0;
	for (let i = branch.length - 1; i >= 0 && messages < EARLIER_MESSAGES; i--) {
		const entry = branch[i]!;
		if (entry.type !== "message") continue;
		const { message } = entry;
		if (message.role === "user") {
			if (message.attribution !== "user" || message.synthetic || message.parentIrc) continue;
		} else if (message.role !== "assistant" || turns.at(-1)?.role === "assistant") continue;
		const text = mask(
			typeof message.content === "string"
				? message.content
				: visibleText(message.content)
						.map(part => part.text)
						.join("\n"),
		)
			.slice(0, TURN_CHARS)
			.replaceAll("\0", " ")
			.toWellFormed();
		if (!text.trim()) continue;
		turns.push({ role: message.role, text });
		if (message.role === "user") messages++;
	}
	return turns.reverse();
}

/** One line of at most about `size` characters: the start and the end of a longer text. */
function clip(text: string, size: number) {
	const line = text.trim().replace(/\s+/g, " ");
	return line.length <= size
		? line
		: `${line.slice(0, Math.floor((size * 2) / 3))} [...] ${line.slice(-Math.ceil(size / 3))}`.toWellFormed();
}

/** The page of a high answer, null for none or a lower grade, undefined for an answer that cannot be read. */
export function readChoice(answer: string, pages: readonly Candidate[]): string | null | undefined {
	const line = answer
		.trim()
		.split("\n", 1)[0]!
		.replace(/[`*".]/g, "")
		.trim()
		.toLowerCase();
	if (line === "none") return null;
	const match = /^(.+?)\s*\/\s*(high|medium|low)$/.exec(line);
	if (!match) return;
	if (match[1] === "none") return null;
	const ids = match[1]!.split(",").map(name => pages.find(page => pageName(page).toLowerCase() === name.trim())?.id);
	if (ids.includes(undefined)) return;
	return match[2] === "high" ? ids[0] : null;
}

function pageName(page: Candidate) {
	return page.id.slice("landscape:".length);
}

/** Ask the picker model which page the message is about; the texts are masked already. Reads like {@link readChoice}. */
export async function choosePage(
	ctx: Pick<ExtensionContext, "modelRegistry" | "sessionManager">,
	model: Model,
	pages: readonly Candidate[],
	message: string,
	turns: readonly Turn[],
	signal: AbortSignal,
): Promise<string | null | undefined> {
	const last = turns.findLast(turn => turn.role === "assistant")?.text ?? "";
	const at = last.indexOf(OPEN_QUESTIONS);
	const journal = journalCompletion(ctx.sessionManager, { purpose: "essence-page", usageOnly: true });
	const response = await completeSimple(
		model,
		{
			systemPrompt: [
				prompt
					.render(systemPrompt, {
						pages: pages
							.map(page => ({ name: pageName(page), about: page.about }))
							.sort((a, b) => (a.name < b.name ? -1 : 1)),
					})
					.trim(),
			],
			messages: [
				{
					role: "user",
					content: prompt
						.render(questionPrompt, {
							earlier: turns
								.filter(turn => turn.role === "user")
								.slice(-4)
								.map(turn => clip(turn.text, 300)),
							reply: clip(at < 0 ? last : last.slice(0, at), 900),
							questions: at < 0 ? "" : clip(last.slice(at), 700),
							message: clip(message, 2_500),
						})
						.trim(),
					timestamp: Date.now(),
				},
			],
		},
		{
			apiKey: ctx.modelRegistry.resolver(model, ctx.sessionManager.getSessionId()),
			reasoning: Effort.Medium,
			maxTokens: 256,
			cacheRetention: "none",
			signal,
		},
	);
	journal?.(response);
	if (response.stopReason !== "stop") return;
	return readChoice(
		visibleText(response.content)
			.map(part => part.text)
			.join(""),
		pages,
	);
}
