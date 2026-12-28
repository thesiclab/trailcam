import { lexMarkdown, type Tokens } from "@thesiclab/trailcam-tui/text/markdown/lexer";

const LINE = /^Still waiting on you$/gm;

/** Last exact heading in top-level plain prose. Return offsets into the display text, not the saved message. */
export function replyFooterMark(text: string, shown: string, streaming: boolean) {
	if (text.search(LINE) < 0) return undefined;
	// The display strips outer whitespace and can project links/atoms. Keep its offsets, but do not
	// mistake stripped indentation for prose, or the current end of a stream for a finished line.
	const start = text.length - text.trimStart().length;
	const source = text.trim() === shown ? text : text.slice(0, start) + shown + text.slice(text.trimEnd().length);
	const lines = source.matchAll(LINE);
	let line = lines.next();
	if (line.done) return undefined;

	// Match by occurrence rather than summing raw lengths: the lexer normalizes CRLF and tabs.
	let mark;
	for (const block of lexMarkdown(source)) {
		for (const match of block.raw.matchAll(LINE)) {
			const { index, 0: t } = line.value;
			if (block.type === "paragraph" && (!streaming || index + t.length < source.length)) {
				let end = 0;
				for (const inline of (block as Tokens.Paragraph).tokens) {
					end += inline.raw.length;
					if (end <= match.index) continue;
					if (inline.type === "text" && end >= match.index + t.length) {
						const from = index - start;
						mark = { from, to: from + t.length, t };
					}
					break;
				}
			}
			line = lines.next();
			if (line.done) return mark;
		}
	}
	return mark;
}
