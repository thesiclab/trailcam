import type { ExtensionAPI } from "../../extensibility/extensions/types";
import { spoken } from "../essence/builtin-checks";
import { finalText } from "../essence/transcript";
import { shippedHookOn } from "./shipped";
import { recordFired } from "./state";

const name = "restart-claim-guard";

const claim =
	/\b(?:i'?m back|i am back|i(?:'ve| have)? (?:just )?restarted(?= *(?:[.,;:!]|$| and\b| so\b))|(?:after|since) (?:my|this|a|the) restart\b(?! of)|(?:session|trailcam) (?:was |has |just )?restarted)\b/gim;
/** The words before a claim that is only described, as in "it catches me saying …" or "when a reply says …". */
const describes =
	/\b(?:if|when|whenever|(?:catch|block|flag|refus|reject|fire|trip|trigger|detect|ignor|look|send|stop)\w*|caught|sent)\b[^.!?\n,;:]*\b(?:say|says|saying|claims?|claiming|writes?|writing|mentions?|mentioning|announces?|announcing)(?: (?:that|of|about|the|a|my))*\s*$/i;

/** The words of `reply` that claim a restart, leaving out quotes, code, tables, italics and talk about this check. */
export function restartClaim(reply: string): string | undefined {
	const said = spoken(reply)
		.replaceAll("’", "'")
		.replace(/^[^\S\n]*\|.*$/gm, " ")
		.replace(/\*[^*\n]{0,300}\*/g, " ");
	for (const { 0: words, index } of said.matchAll(claim)) if (!describes.test(said.slice(0, index))) return words;
	return undefined;
}

/** Sends a reply back once when it says a restart happened and this process ran since the previous reply. */
export function restartClaimGuard(pi: ExtensionAPI, agentDir: string, started = performance.timeOrigin): void {
	pi.on("session_stop", event => {
		const reply = event.last_assistant_message;
		if (event.stop_hook_active || reply?.role !== "assistant" || reply.stopReason !== "stop") return;
		if (!shippedHookOn(agentDir, name)) return;
		const words = restartClaim(finalText(reply));
		if (!words) return;
		const asked = event.messages.findLastIndex(
			message => message.role === "user" && message.attribution === "user" && !message.synthetic,
		);
		const before = event.messages.slice(0, Math.max(asked, 0)).findLast(message => message.role === "assistant");
		if (!before || started > before.timestamp) return;
		recordFired(agentDir, name);
		return {
			continue: true,
			textOnly: true,
			additionalContext: `Revise the preceding answer once. Do not take external actions. Do not mention this check unless the person asks about it. You said a restart happened (${JSON.stringify(words)}), but this process did not restart since your last reply. Missing context is not a restart. Drop the claim.`,
		};
	});
}
