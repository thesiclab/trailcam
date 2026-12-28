import { logger, prompt, untilAborted } from "@oh-my-pi/pi-utils";
import type { ExtensionContext } from "../../extensibility/extensions/types";
import type { SessionEntry } from "../../session/session-entries";
import { askModel, clip, ownSmallModel, recentTurns } from "./page-picker";
import questionPrompt from "./remember-question.md" with { type: "text" };
import systemPrompt from "./remember.md" with { type: "text" };

/** The most a message waits for the answer. */
const limitMs = 3_000;

/** The words around the first "remember" of a message, up to a line break or an attachment's tag. */
export function rememberWords(text: string): string | undefined {
	const at = text.search(/\bremember\b/i);
	if (at < 0) return;
	const before = text
		.slice(0, at)
		.split(/[<>\n]/)
		.at(-1)!;
	return (before + text.slice(at).split(/[<>\n]/, 1)[0]!).trim();
}

/**
 * Whether the person wants something from this message remembered, as a small model of the chat model's own company
 * reads it with the last reply, both masked before they are cut. No usable answer in time counts as no.
 */
export async function wantsRemembered(
	ctx: Pick<ExtensionContext, "model" | "modelRegistry" | "sessionManager">,
	message: string,
	branch: readonly SessionEntry[],
	mask: (text: string) => string,
): Promise<boolean> {
	const deadline = AbortSignal.timeout(limitMs);
	try {
		const model = ownSmallModel(ctx);
		if (!model) return false;
		const reply = recentTurns(branch, mask).findLast(turn => turn.role === "assistant")?.text ?? "";
		const question = prompt.render(questionPrompt, { reply: clip(reply, 900), message: clip(mask(message), 2_500) });
		const answer = await untilAborted(deadline, () =>
			askModel(ctx, model, "essence-remember", systemPrompt, question, deadline),
		);
		return /^\W*yes\b/i.test(answer ?? "");
	} catch (e) {
		logger.debug("Essence remember question failed; no note", { error: String(e) });
		return false;
	}
}
