import { completeSimple, type Model } from "@thesiclab/trailcam-ai";
import { getCustomApi } from "@thesiclab/trailcam-ai/api-registry";
import { getProviderHooks } from "@thesiclab/trailcam-ai/provider-hooks";
import { providerDisplayName } from "@thesiclab/trailcam-catalog/compat/auth";
import { Effort } from "@thesiclab/trailcam-catalog/effort";
import { clampThinkingLevelForModel } from "@thesiclab/trailcam-catalog/model-thinking";
import { logger, prompt, untilAborted } from "@thesiclab/trailcam-utils";
import { cfgOffline } from "../../config/auxiliary-model-policy";
import { resolveModelOverride, rolePriorityDefaults } from "../../config/model-resolver";
import type { Settings } from "../../config/settings";
import type { ExtensionContext } from "../../extensibility/extensions/types";
import { journalCompletion } from "../../session/model-usage-journal";
import { privateChatBaseUrl } from "../../session/private-chat-reference";
import type { SessionEntry } from "../../session/session-entries";
import questionPrompt from "./page-question.md" with { type: "text" };
import systemPrompt from "./page-picker.md" with { type: "text" };
import { display } from "./content";
import { maskSecretShapes } from "./learning-slice";
import { cfgEssencePageModel } from "./settings";
import { visibleText } from "./transcript";

/** What the old `essence.pageModel: true` means. */
const OLD_PICKER = "anthropic/claude-haiku-5-5";
const RANKING_ALONE = "Off: word ranking alone";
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

/** Hides known session secrets and secret-shaped values before a small model reads a text. */
export const masker = (ctx: Pick<ExtensionContext, "redactJobLabel">) => (text: string) =>
	maskSecretShapes(ctx.redactJobLabel?.(text) ?? text);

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

/** The address a question to `model` goes to, when Trailcam can verify it: the rule chat memory follows (#111). */
export function verifiedAddress(model: Model | undefined): string | undefined {
	if (!model || getProviderHooks(model.provider)?.stream || getCustomApi(model.api)) return;
	return privateChatBaseUrl(model);
}

/** Whether both models' requests go to one company: the same provider at the same address. */
function sameCompany(model: Model, chat: Model | undefined): boolean {
	return model.provider === chat?.provider && verifiedAddress(model) === verifiedAddress(chat);
}

type ModelContext = Pick<ExtensionContext, "model" | "modelRegistry">;

/** The model the person's own settings let choose a page in this chat; undefined leaves it to the ranking. */
export function pageModel(ctx: ModelContext, settings: Settings): Model | undefined {
	const saved = cfgEssencePageModel.get(settings.grantAuthority());
	const old = saved === "true";
	const choice = old ? OLD_PICKER : saved;
	const slash = choice.indexOf("/");
	if (slash < 0) return;
	const id = choice.slice(slash + 1);
	const model = ctx.modelRegistry.find(choice.slice(0, slash), id);
	if (model?.id !== id || !verifiedAddress(model)) return;
	return (old || cfgOffline.get(settings)) && !sameCompany(model, ctx.model) ? undefined : model;
}

/** A small model among `own`, the usable models of the chat model's company. */
function smallModel(own: Model[]): Model | undefined {
	return resolveModelOverride(rolePriorityDefaults("smol"), { getAvailable: () => own }).model;
}

/** The small model of the chat model's own company, else the chat model; undefined when its address is not verified. */
export function ownSmallModel(ctx: ModelContext): Model | undefined {
	if (!verifiedAddress(ctx.model)) return;
	return smallModel(ctx.modelRegistry.getAvailable().filter(model => sameCompany(model, ctx.model))) ?? ctx.model;
}

/**
 * Ask which model chooses the memory page and save the answer; dismissing it changes nothing. Preselected: the
 * current choice, else a small model of the chat model's company, else off.
 */
export async function choosePageModel(ctx: ModelContext & Pick<ExtensionContext, "ui">, settings: Settings) {
	const saved = cfgEssencePageModel.get(settings.grantAuthority());
	const current = saved === "true" ? OLD_PICKER : saved;
	const usable = ctx.modelRegistry.getAvailable().filter(model => verifiedAddress(model));
	const own = usable.filter(model => sameCompany(model, ctx.model));
	const models = [...own, ...usable.filter(model => !own.includes(model))];
	const name = (model: Model) => `${model.provider}/${model.id}`;
	let selected = models.findIndex(model => name(model) === current);
	if (selected < 0 && !(current === "off" && cfgEssencePageModel.isConfigured(settings.grantAuthority()))) {
		const small = smallModel(own);
		selected = models.findIndex(model => model === small);
	}
	// In the option's own line: a long list leaves no room for descriptions.
	const labels = models.map((model, i) => {
		if (i < own.length) return display(name(model));
		const host = URL.parse(verifiedAddress(model)!)?.host;
		const company = `${providerDisplayName(model.provider)}${host ? ` (${host})` : ""}`;
		return display(`${name(model)}: your messages will also go to ${company}`);
	});
	const answer = await ctx.ui.select(
		[
			"Essence • Which model picks the memory page for each message?",
			"It gets your message, parts of the last few, and page names and summaries. After 3 seconds, the word ranking decides.",
			"Only models whose address Trailcam can verify are listed. Change this at any time in /essence.",
		].join("\n"),
		[RANKING_ALONE, ...labels],
		{ initialIndex: selected + 1 },
	);
	const picked = models[labels.indexOf(answer ?? "")];
	if (picked || answer === RANKING_ALONE) cfgEssencePageModel.set(settings, picked ? name(picked) : "off");
}

/** At most about `size` characters, on one line unless `keepLines`: the start and the end of a longer text. */
export function clip(text: string, size: number, keepLines = false) {
	const line = keepLines ? text.trim() : text.trim().replace(/\s+/g, " ");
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

/** One question to a small model, without tools or a cache; undefined when it did not finish its answer. */
export async function askModel(
	ctx: Pick<ExtensionContext, "modelRegistry" | "sessionManager">,
	model: Model,
	purpose: string,
	system: string,
	question: string,
	signal: AbortSignal,
): Promise<string | undefined> {
	const journal = journalCompletion(ctx.sessionManager, { purpose, usageOnly: true });
	const response = await completeSimple(
		model,
		{ systemPrompt: [system.trim()], messages: [{ role: "user", content: question.trim(), timestamp: Date.now() }] },
		{
			apiKey: ctx.modelRegistry.resolver(model, ctx.sessionManager.getSessionId()),
			reasoning: clampThinkingLevelForModel(model, Effort.Medium),
			// Many providers count the thinking in it; the caller's deadline bounds the time.
			maxTokens: 1_024,
			cacheRetention: "none",
			signal,
		},
	);
	journal?.(response);
	if (response.stopReason !== "stop") return;
	return visibleText(response.content)
		.map(part => part.text)
		.join("");
}

/**
 * A yes or no question to the small model of the chat model's own company; its text is masked already. Undefined
 * without a usable answer in time.
 */
export async function askYesNo(
	ctx: ModelContext & Pick<ExtensionContext, "sessionManager">,
	purpose: string,
	system: string,
	question: () => string,
	limitMs: number,
): Promise<boolean | undefined> {
	const deadline = AbortSignal.timeout(limitMs);
	try {
		const model = ownSmallModel(ctx);
		if (!model) return;
		const text = question();
		const answer = await untilAborted(deadline, () => askModel(ctx, model, purpose, system, text, deadline));
		const word = /^\W*(yes|no)\b/i.exec(answer ?? "")?.[1];
		return word ? word.toLowerCase() === "yes" : undefined;
	} catch (e) {
		logger.debug("A question to the small model failed", { purpose, error: String(e) });
	}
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
	const answer = await askModel(
		ctx,
		model,
		"essence-page",
		prompt.render(systemPrompt, {
			pages: pages
				.map(page => ({ name: pageName(page), about: page.about }))
				.sort((a, b) => (a.name < b.name ? -1 : 1)),
		}),
		prompt.render(questionPrompt, {
			earlier: turns
				.filter(turn => turn.role === "user")
				.slice(-4)
				.map(turn => clip(turn.text, 300)),
			reply: clip(at < 0 ? last : last.slice(0, at), 900),
			questions: at < 0 ? "" : clip(last.slice(at), 700),
			message: clip(message, 2_500),
		}),
		signal,
	);
	return answer === undefined ? undefined : readChoice(answer, pages);
}
