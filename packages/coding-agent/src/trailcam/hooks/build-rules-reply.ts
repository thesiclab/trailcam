/** Something a reply hands to the person, and the paragraph it is in. */
export interface HandedOver {
	what: string;
	near: string;
}

const fence = /^[ \t]*(```|~~~)([^\n]*)\n([\s\S]*?)^[ \t]*\1[ \t]*$/gm;
const shell = /^(?:sh|bash|shell|zsh|console)?$/i;

const script = /(?:\b(?:sudo|bash|sh|zsh|source|python3?)\s|(?:^|\s)\.\/)[^\n;|&]*?([\w+-]+\.(?:sh|py))\b/;
const shipping = /install|setup|deploy|update|upgrade|bootstrap|release|migrat/i;
const goingBack = /^(?:undo|uninstall|rollback|restore)/i;
const installs = [
	/\b(?:curl|wget)\b[^\n]*\|\s*(?:sudo\s+)?(?:ba|z)?sh\b/,
	/\b(?:npm|pnpm|bun|yarn)\b[^\n;|&]*\s(?:-g|--global|global)\b/,
	/\b(?:pip3?|pipx|uv tool|cargo|brew|gem|apt|apt-get|dnf|snap)\s+(?:-\S+\s+)*(?:install|upgrade)\s+\S/,
	/\bdpkg\s+-i\b/,
	/\bmake\s+(?:install|deploy)\b/,
];

const onlyReads = /(?<!not )\b(?:only reads|reads only|read-only)\b/i;
/** Tells the person to run it ... */
const told = /(?<!\w)(?:re-?)?(?:run|paste|execute)\b(?!-)|\binstall\b[^.?!]*\b(?:with|using|by)\b/i;
/** ... and these do not. */
const notTold =
	/\b(?:I|we|they|it|jobs?|agents?|hooks?|tests?|the|a|an|this|that|every|each|last|first|next|dry|don't|not|never)(?:'ll|'d| will| can| would| could| did not| didn't| do not| don't)? (?:re-?)?(?:run|paste|execute|install)\b/gi;
/** A block that shows what already happened, or what something else does. */
const reported =
	/\b(?:(?:I|we)(?:'ve| have)?(?: just| already| only)?|it|that|CI|the \w+|which)\s+(?:ran|used|tried|tested|runs|uses|calls|did|does)\b/i;

const verbs = "ship|release|deploy|publish|install|merge|go live";
/** What follows the verb: nothing, the build itself, or a few words that name one. */
const build =
	"(?=\\s*(?:[?.,;:)]|$)|\\s+(?:now|today)\\b|\\s+(?:it|this|that|them|both|all)(?:\\s*(?:[?.,;:)]|$)|\\s+(?:now|today|to|on|as|and|for)\\b)|\\s+(?:[^\\s?.]+\\s+){0,4}?(?:PRs?|pull requests?|branch|build|release|version|update|fix|installer|package|hook|#\\d+)\\b)";
const message = "(?!\\s+(?:the|my|a|that|this)\\s+(?:proposed\\s+)?(?:reply|answer|message|note|comment|post)\\b)";
const question = new RegExp(
	`\\b(?:ok(?:ay)? to|can i|may i|should i|shall i|(?:do you )?want me to|ready to|good to|go ahead and)(?: now)? (?:${verbs})\\b${message}${build}`,
	"i",
);
const request = new RegExp(
	`\\byour (?:ok(?:ay)?|go-ahead|approval|yes|permission) (?:to|before I) (?:${verbs})\\b${message}${build}`,
	"i",
);

/** The install command in `code`, if it holds one that takes something into use. */
function installLine(code: string): string | undefined {
	for (const line of code.split("\n")) {
		const text = line.trim().replace(/^\$\s+/, "");
		if (!text || text.startsWith("#")) continue;
		const name = script.exec(text)?.[1];
		if (name && !goingBack.test(name) && (shipping.test(name) || /\bsudo\b/.test(text))) return text;
		if (installs.some(pattern => pattern.test(text))) return text;
	}
	return undefined;
}

/** The install lines and requests to ship in a reply. Talk about installing or shipping is neither. */
export function handedOver(reply: string): HandedOver[] {
	const found: HandedOver[] = [];
	const add = (code: string, near: string) => {
		const line = onlyReads.test(near) ? undefined : installLine(code);
		if (line) found.push({ what: `hands over \`${line.slice(0, 120)}\``, near: `${near}\n${line}` });
	};
	for (const block of reply.matchAll(fence)) {
		if (!shell.test(block[2].trim())) continue;
		const lead =
			reply
				.slice(0, block.index)
				.trimEnd()
				.split(/\n\s*\n/)
				.at(-1) ?? "";
		if (!reported.test(lead.split(/(?<=[.?!])\s+/).at(-1) ?? "")) add(block[3], lead);
	}
	const prose = reply.replace(fence, "\n\n").replace(/^[ \t]*>.*$/gm, "");
	for (const item of prose.split(/\n\s*\n|\n(?=[ \t]*(?:[-*]|\d+\.)\s)/)) {
		for (const code of item.matchAll(/`([^`\n]+)`/g)) {
			const before =
				item
					.slice(0, code.index)
					.split(/(?<=[.?!])\s+/)
					.at(-1) ?? "";
			const after = item.slice(code.index + code[0].length).split(/(?<=[.?!])\s+/)[0];
			const words = `${before} ${after}`;
			// A line of its own, such as "Install: `...`", is an instruction too.
			if (told.test(words.replace(notTold, "")) || (words.match(/\w+/g)?.length ?? 0) < 3) add(code[1], item);
		}
		for (const sentence of item.replace(/`[^`\n]+`/g, "`").split(/(?<=[.?!])\s+/)) {
			const ask = (sentence.includes("?") && question.exec(sentence)) || request.exec(sentence);
			if (!ask) continue;
			found.push({ what: `asks "${ask[0].trim()}"`, near: item });
			break;
		}
	}
	return found;
}
