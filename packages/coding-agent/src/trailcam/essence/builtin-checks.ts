import * as prompt from "@oh-my-pi/pi-utils/prompt";
import checkReasonPrompt from "./builtin-check-reasons.md" with { type: "text" };

const goodbye =
	/\b(?:good ?night|sleep (?:well|tight)|sweet dreams|get some (?:rest|sleep)|rest (?:well|up)|(?:see|talk to) you (?:in the morning|tomorrow)|talk tomorrow|off to bed|go(?:ing)? to bed now|call(?:ing)? it a night|have a (?:good|great|nice) (?:night|evening|rest of)|until (?:tomorrow|next time)|enjoy (?:your|the rest of your) (?:night|evening))\b/i;
const personGoodbye =
	/\b(?:good ?night|g'?night|nighty?|gn|going to (?:bed|sleep)|heading to bed|off to bed|i'?m (?:out|done for (?:the night|today|tonight))|bye|goodbye|later|ttyl|talk (?:to you )?(?:tomorrow|later)|see (?:you|ya)|signing off|logging off|calling it(?: a night)?|that'?s (?:it|all) for (?:tonight|today|now))\b/i;
const lesserRoad =
	/\b(?:for now|in the meantime|while (?:you|we) wait|until then,? (?:you|we) (?:can|could)|work ?arounds?|stop-?gaps?|interim (?:path|step|fix|option|solution)|temporary (?:fix|path|option|solution)|quick (?:fix|win|path|way)|band-?aids?|easier (?:way|path|route|option)|cheaper (?:way|path|route|option|substitute)|lighter (?:version|option)|as a fallback|skip (?:this|that|it) (?:for now|and)|(?:you|we) (?:can|could) skip|(?:just )?skip (?:the )?(?:verification|review|tests?|check|step))\b/i;
const interimRequest =
	/\b(?:work ?around|for now|temporary|temp fix|quick(?:ly)?|shortcut|short cut|skip (?:it|this|that)|in the meantime|meanwhile|fallback|band-?aid)\b/i;
const dryRun = /(?:sudo\s+bash|bash\s+~?\/|\.sh)[^\n`]{0,120}--dry(?:-run)?\b/i;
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
export function spoken(text: string) {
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

const rules = [
	{
		id: "sign-off",
		example: "Good night!",
		match: (reply: string, person: string) => (!personGoodbye.test(person) ? reply.match(goodbye)?.[0] : undefined),
	},
	{
		id: "lesser-road",
		example: "For now, you can skip the tests.",
		match: (reply: string, person: string) =>
			!interimRequest.test(person) ? reply.match(lesserRoad)?.[0] : undefined,
	},
	{
		id: "dry-run-line",
		example: "Run sudo bash ~/deploy.sh --dry-run first.",
		// The command is usually in a code block, so this rule reads the whole reply.
		match: (_reply: string, _person: string, raw: string) => raw.match(dryRun)?.[0],
	},
	{
		id: "unsourced-settings",
		example: "Read-only: Contents, Metadata",
		match: (reply: string, _person: string, raw: string) => unsourcedSettings(reply, raw),
	},
] as const;

type BuiltinId = (typeof rules)[number]["id"];

function reason(id: BuiltinId, hit: string) {
	return prompt
		.render(checkReasonPrompt, {
			signOff: id === "sign-off",
			lesserRoad: id === "lesser-road",
			dryRun: id === "dry-run-line",
			unsourced: id === "unsourced-settings",
			hit,
		})
		.trim();
}

export function listBuiltinChecks(off: readonly string[]) {
	return rules.map(({ id, example }) => ({
		id,
		enabled: !off.includes(id),
		reason: reason(id, example),
		examples: [example],
		builtin: true as const,
	}));
}

export function evaluateBuiltinChecks(reply: string, person: string, off: readonly string[]) {
	if (rules.every(rule => off.includes(rule.id))) return;
	const text = spoken(reply);
	const user = spoken(person);
	for (const rule of rules) {
		if (off.includes(rule.id)) continue;
		const hit = rule.match(text, user, reply);
		if (hit) return { id: rule.id, reason: reason(rule.id, hit.trim().slice(0, 120)) };
	}
}
