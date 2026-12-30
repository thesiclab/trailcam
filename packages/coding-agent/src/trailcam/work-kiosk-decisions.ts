/** Saved beside (not in) the assistant message, so a reply always targets the original decision. */
import type { AssistantMessage } from "@thesiclab/trailcam-ai";
import { lexMarkdown, type Token } from "@thesiclab/trailcam-tui/text/markdown/lexer";
import { sanitizeText } from "@thesiclab/trailcam-utils";
import { redactCredentialPatterns } from "../secrets/patterns";

export const cleanLabel = (text: string) =>
	redactCredentialPatterns(sanitizeText(text))
		.replace(/[\s\u202a-\u202e\u2066-\u2069]+/gu, " ")
		.trim()
		.slice(0, 500);
const heading =
	/^(?:still waiting on you|waiting on you|questions?(?: for you)?|decisions? needed|input needed)[:.]?$/i;
const direct =
	/^(?:which|what|where|when|who|how|would|should|can|could|do|does|is|are|will|shall|may|approve|confirm|continue|proceed|allow|choose|pick|select)\b.*\?$/i;
const request =
	/^(?:(?:please|kindly)\s+)?(?:choose|pick|select|confirm|approve|decide|provide|enter|specify|tell me|let me know|send|share|review|authorize)\b/i;
const standaloneRequest =
	/^(?:(?:please|kindly)\s+)?(?:choose|pick|select|confirm|approve|decide|specify|authorize|tell me|let me know)\b/i;
const example = /^(?:(?:for (?:example|instance)|(?:an? )?(?:examples?|sample questions?))\b|e\.g\.)/i;
const answer = /^(?:(?:the )?answer\s*:|(?:i|we) (?:used|chose|picked|did|went with)\b|(?:yes|no)[,.!])/i;
const addressed = /\byou(?:r)?\b|\b(?:should|shall|can|may) (?:i|we)\b/i;
const statusQuestion = /^(?:is|are|has|have|did)\s+(?:the\s+)?(?:ci|checks?|tests?|builds?|pipeline|jobs?)\b.*\?$/i;
const machine =
	/^(?:(?:still\s+)?(?:waiting (?:on|for)|awaiting|watching)\s+(?:the\s+)?(?:ci|checks?|tests?|builds?|pipeline|jobs?)\b|(?:the\s+)?(?:ci|checks?|tests?|builds?|pipeline|jobs?)\b.*\b(?:pending|running|queued|finished|passed|failed|in progress|complete)\b)/i;

/** Read ordinary top-level requests, not quoted examples, code, or status reports. A declared
 * decision section also admits imperative requests. Paragraph/list boundaries stay intact. */
export function proseDecisions(m: AssistantMessage): string[] {
	if (m.stopReason !== "stop") return [];
	const source = m.content.flatMap(c => (c.type === "text" ? [c.text] : [])).join("\n");
	if (
		!source.includes("?") &&
		!/(?:waiting on you|questions?|decisions? needed|input needed)/i.test(source) &&
		!source.split("\n").some(line => standaloneRequest.test(line.trim()))
	)
		return [];
	const found = new Set<string>();
	let declared = false;
	let exampleSection = false;
	let exampleNext = false;
	const lines = (raw: string) => {
		const parts = raw.trim().split(/\r?\n/);
		for (const [i, line] of parts.entries()) {
			const s = cleanLabel(
				line.replace(/^(?:#{1,6}\s+|[-*•]\s+|\d+[.)]\s+)/, "").replace(/^\*\*(.+?)\*\*:?$/, "$1"),
			);
			if (heading.test(s)) {
				declared = true;
				exampleNext = false;
				continue;
			}
			if (!s) continue;
			if (example.test(s)) {
				exampleNext = s.endsWith(":");
				continue;
			}
			if (exampleNext) continue;
			const sentences = s.split(/(?<=[.!?])\s+/);
			const asks = declared ? request : standaloneRequest;
			for (const [j, part] of sentences.entries()) {
				if (machine.test(part) || statusQuestion.test(part)) continue;
				if (asks.test(part)) found.add(part);
				else if (direct.test(part) || /^[^?!:.]+\sor\s[^?!:.]+\?$/i.test(part)) {
					// A question followed by its answer is exposition. Keep consecutive questions
					// and explicit follow-up requests, including ones following a status sentence.
					const next = sentences[j + 1];
					if (answer.test(next ?? parts[i + 1]?.trim() ?? "")) continue;
					if (next && !addressed.test(part) && !next.endsWith("?") && !asks.test(next) && !machine.test(next))
						continue;
					found.add(part);
				}
			}
		}
	};
	const visit = (b: Token) => {
		if (b.type === "heading") {
			declared = heading.test(b.text.trim());
			exampleSection = example.test(b.text.trim());
			exampleNext = false;
		} else if (b.type !== "space" && !exampleSection) {
			if (exampleNext) {
				exampleNext = false;
				return;
			}
			if (b.type === "paragraph" || b.type === "text") {
				lines(b.raw);
				if (exampleNext && !b.raw.trimEnd().endsWith(":")) exampleNext = false;
			} else if (b.type === "list") for (const it of b.items) for (const block of it.tokens) visit(block);
		}
	};
	for (const block of lexMarkdown(source)) visit(block);
	return [...found];
}
