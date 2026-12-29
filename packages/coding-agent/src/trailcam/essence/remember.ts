import { prompt } from "@thesiclab/trailcam-utils";
import type { Settings } from "../../config/settings";
import type { ExtensionContext } from "../../extensibility/extensions/types";
import type { SessionEntry } from "../../session/session-entries";
import { clip } from "../small-model";
import { askYesNo, recentTurns } from "./page-picker";
import questionPrompt from "./remember-question.md" with { type: "text" };
import systemPrompt from "./remember.md" with { type: "text" };

/** The most a message waits for the answer. */
const limitMs = 3_000;

/** The whole word, in any case. */
export const rememberWord = /\bremember\b/i;
/** The most characters of a message that are sent, and the most places in it that are kept. */
const messageChars = 2_500;
const places = 10;

/** One line of the message; of a longer one, the text around each "remember". */
function clipMessage(text: string): string {
	const line = text.trim().replace(/\s+/g, " ");
	const found = [...line.matchAll(new RegExp(rememberWord, "gi"))].slice(0, places);
	if (line.length <= messageChars || !found.length) return clip(line, messageChars);
	const room = Math.floor(messageChars / found.length / 2);
	let cut = "";
	let end = 0;
	for (const { index } of found) {
		const from = Math.max(index - room, end);
		if (from > end) cut += " [...] ";
		end = Math.min(index + room, line.length);
		cut += line.slice(from, end);
	}
	return `${cut}${end < line.length ? " [...]" : ""}`.trim().toWellFormed();
}

/**
 * Whether the person wants something from this typed message remembered, as a small model of the chat model's own company
 * reads it with the last reply, both masked before they are cut. Undefined without a usable answer in time.
 */
export async function wantsRemembered(
	ctx: Pick<ExtensionContext, "model" | "modelRegistry" | "sessionManager">,
	settings: Settings | undefined,
	message: string,
	branch: readonly SessionEntry[],
	mask: (text: string) => string,
): Promise<boolean | undefined> {
	return askYesNo(
		ctx,
		settings,
		"essence-remember",
		systemPrompt,
		() => {
			const reply = recentTurns(branch, mask).findLast(turn => turn.role === "assistant")?.text ?? "";
			return prompt.render(questionPrompt, { reply: clip(reply, 900), message: clipMessage(mask(message)) });
		},
		limitMs,
	);
}
