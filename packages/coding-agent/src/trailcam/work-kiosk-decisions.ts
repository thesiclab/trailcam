/** Saved beside (not in) the assistant message, so a reply always targets the original decision. */
import type { AssistantMessage } from "@thesiclab/trailcam-ai";
import { lexMarkdown, type Token } from "@thesiclab/trailcam-tui/text/markdown/lexer";
import { sanitizeText } from "@thesiclab/trailcam-utils";
import { redactCredentialPatterns } from "../secrets/patterns";

export const cleanLabel = (text: string, max = 500) =>
	redactCredentialPatterns(sanitizeText(text))
		.replace(/[\s\u202a-\u202e\u2066-\u2069]+/gu, " ")
		.trim()
		.slice(0, max);
const heading =
	/^(?:still waiting on you|waiting on you|questions?(?: for you)?|decisions? needed|input needed)[:.]?$/i;
const direct =
	/^(?:which|what|where|when|who|how|would|should|can|could|do|does|is|are|will|shall|may|approve|confirm|continue|proceed|allow|choose|pick|select)\b.*\?$/i;
const request =
	/^(?:(?:please|kindly)\s+)?(?:choose|pick|select|confirm|approve|decide|provide|enter|specify|tell me|let me know|send|share|review|authorize)\b/i;
const standaloneRequest =
	/^(?:(?:please|kindly)\s+)?(?:choose|pick|select|confirm|approve|decide|specify|authorize|tell me|let me know)\b/i;
const example = /^(?:(?:for (?:example|instance)|(?:an? )?(?:examples?|sample questions?))\b|e\.g\.)/i;
const answer = /^(?:(?:the )?answer\s*:|(?:yes|no)[,.!])/i;
const pastAnswer = /^(?:i|we) (?:used|chose|picked|did|went with)\b/i;
const addressed = /\byou(?:r)?\b|\b(?:should|shall|can|may) (?:i|we)\b/i;
const statusQuestion = /^(?:is|are|has|have|did)\s+(?:the\s+)?(?:ci|checks?|tests?|builds?|pipeline|jobs?)\b.*\?$/i;
const machine =
	/^(?:(?:still\s+)?(?:waiting (?:on|for)|awaiting|watching)\s+(?:the\s+)?(?:ci|checks?|tests?|builds?|pipeline|jobs?)\b|(?:the\s+)?(?:ci|checks?|tests?|builds?|pipeline|jobs?)\b.*\b(?:pending|running|queued|finished|passed|failed|in progress|complete)\b)/i;

/** Don't split inside a quotation, or an example containing several questions would leak its later ones. */
function splitSentences(line: string): string[] {
	const parts: string[] = [];
	let start = 0;
	for (const match of line.matchAll(/“[^”]*”|"[^"]*"|‘[^’]*’|(?<!\w)'[^']*'|(?<=[.!?]["'”’]?)(?<!\be\.g\.)(\s+)/gi)) {
		if (!match[1]) continue;
		parts.push(line.slice(start, match.index));
		start = match.index + match[0].length;
	}
	parts.push(line.slice(start));
	return parts;
}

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
	let exampleDepth = 0;
	let exampleNext = false;
	const lines = (raw: string, nextParagraph?: string) => {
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
			if (exampleNext) continue;
			const sentences = splitSentences(s);
			const asks = declared ? request : standaloneRequest;
			for (const [j, part] of sentences.entries()) {
				if (example.test(part)) {
					exampleNext = part.endsWith(":");
					continue;
				}
				if (machine.test(part) || statusQuestion.test(part)) continue;
				const next = sentences[j + 1];
				const sameParagraph = next ?? parts[i + 1]?.trim();
				const following = sameParagraph ?? nextParagraph ?? "";
				if (
					part.endsWith("?") &&
					(answer.test(following) ||
						(pastAnswer.test(following) && (sameParagraph !== undefined || /\bdid (?:i|we)\b/i.test(part))))
				)
					continue;
				if (asks.test(part)) found.add(part);
				else if (direct.test(part) || /^[^?!:.]+\sor\s[^?!:.]+\?$/i.test(part)) {
					// A question followed by its answer is exposition. Keep consecutive questions
					// and explicit follow-up requests, including ones following a status sentence.
					if (next && !addressed.test(part) && !next.endsWith("?") && !asks.test(next) && !machine.test(next))
						continue;
					found.add(part);
				}
			}
		}
	};
	const visit = (b: Token, next?: Token) => {
		if (b.type === "heading") {
			if (exampleDepth && b.depth > exampleDepth) return;
			declared = heading.test(b.text.trim());
			exampleDepth = example.test(b.text.trim()) ? b.depth : 0;
			exampleNext = false;
		} else if (b.type !== "space" && !exampleDepth) {
			if (exampleNext) {
				exampleNext = false;
				return;
			}
			if (b.type === "paragraph" || b.type === "text") {
				lines(b.raw, next?.type === "paragraph" ? next.raw.trimStart() : undefined);
				if (exampleNext && !b.raw.trimEnd().endsWith(":")) exampleNext = false;
			} else if (b.type === "list") for (const it of b.items) for (const block of it.tokens) visit(block);
		}
	};
	const blocks = lexMarkdown(source).filter(block => block.type !== "space");
	for (const [i, block] of blocks.entries()) visit(block, blocks[i + 1]);
	return [...found];
}
