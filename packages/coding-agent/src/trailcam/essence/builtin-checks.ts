import * as prompt from "@thesiclab/trailcam-utils/prompt";
import checkReasonPrompt from "./builtin-check-reasons.md" with { type: "text" };

const sourceLink =
	/https?:\/\/\S*(?:docs|developers?|help|support|learn)\S*|^\s*\**sources?\**:|\bper (?:the |their |\w+'s )?docs\b|\bfrom the code\b|\bchecked (?:in|against|with)\b|\baccording to (?:the |their |\w+'s )?docs\b/im;
const unchecked =
	/\b(?:unchecked|unconfirmed|unverified|not (?:yet )?(?:checked|confirmed|verified)|haven'?t (?:checked|confirmed|verified)|don'?t create (?:it|them|these|anything) yet|wait for)\b/i;
const levels = String.raw`(?:read[- ]only|read and write|read\/write|read|write|admin|full access|no access)`;
const levelLabel = new RegExp(
	String.raw`(?:^|[|*\-]\s*|^\s*\d+\.\s*)\**${levels.replace(/[a-z]/g, c => `[${c}${c.toUpperCase()}]`)}\**\s*:\s*\**[A-Z][\w .]*(?:,\s*[A-Z][\w .]*){1,}`,
);
const settingWords = /\b(?:permissions?|scopes?|access levels?|roles?|rights)\b/i;
const levelWords = new RegExp(String.raw`\b${levels}\b`, "i");
const settingCue =
	/\b(?:tick|select|choose|pick|grant|give (?:it|the token|the key)|enable|turn on|check the box|create (?:it|the|a|one|two|these)|add (?:the|these)|with these)\b/i;

/** Keep spoken prose, not Markdown examples or quotations. */
function spoken(text: string) {
	let fence: string | undefined;
	return text
		.replace(/<!--[\s\S]*?(?:-->|$)|<(pre|code|blockquote|q)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
		.split(/\r?\n/)
		.map(line => {
			if (fence) {
				const close = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/)?.[1];
				if (close && close[0] === fence[0] && close.length >= fence.length) fence = undefined;
				return "";
			}
			if (/^ {0,3}>/.test(line) || /^(?: {4}|\t)/.test(line)) return "";
			fence = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
			return fence ? "" : line;
		})
		.join("\n")
		.replace(/(?<!`)(`+)(?!`)[\s\S]+?(?<!`)\1(?!`)/g, " ")
		.replace(/"[^"\n]*"|“[^”\n]*”|(?<![\p{L}\p{N}])'[^'\n]*'(?![\p{L}\p{N}])|‘[^’\n]*’/gu, " ");
}

/** A list of settings or access levels to set, with no source and no "unchecked" mark (sources may sit in code or links). */
function unsourcedSettings(text: string, raw: string) {
	if (sourceLink.test(raw) || unchecked.test(text)) return;
	for (const row of text.split("\n")) {
		const line = row.replace(/\*\*|__/g, "");
		const trimmed = line.trim();
		if (levelLabel.test(trimmed) || (settingWords.test(line) && levelWords.test(line) && settingCue.test(line))) {
			return trimmed.slice(0, 80);
		}
	}
}

const id = "unsourced-settings";
const example = "Read-only: Contents, Metadata";
const reason = (hit: string) => prompt.render(checkReasonPrompt, { hit }).trim();

export function listBuiltinChecks(off: readonly string[]) {
	return [{ id, enabled: !off.includes(id), reason: reason(example), examples: [example], builtin: true as const }];
}

export function evaluateBuiltinChecks(reply: string, off: readonly string[]) {
	if (off.includes(id)) return;
	const hit = unsourcedSettings(spoken(reply), reply);
	if (hit) return { id, reason: reason(hit) };
}
