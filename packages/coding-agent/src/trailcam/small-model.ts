import type { Model } from "@thesiclab/trailcam-ai";
import { getCustomApi } from "@thesiclab/trailcam-ai/api-registry";
import { getProviderHooks } from "@thesiclab/trailcam-ai/provider-hooks";
import { cfgOffline } from "../config/auxiliary-model-policy";
import { disabledProviderIds, normalizeModelPatternList, resolveModelOverride } from "../config/model-resolver";
import { MODEL_ROLES } from "../config/model-roles";
import type { Settings } from "../config/settings";
import type { ExtensionContext } from "../extensibility/extensions/types";
import { privateChatBaseUrl } from "../session/private-chat-reference";
import { maskSecretShapes } from "./essence/learning-slice";

/** Hides known session secrets and secret-shaped values before a small model reads a text. */
export const masker = (ctx: Pick<ExtensionContext, "redactJobLabel">) => (text: string) =>
	maskSecretShapes(ctx.redactJobLabel?.(text) ?? text);

/** At most about `size` characters, on one line unless `keepLines`: the start and the end of a longer text. */
export function clip(text: string, size: number, keepLines = false) {
	const line = keepLines ? text.trim() : text.trim().replace(/\s+/g, " ");
	return line.length <= size
		? line
		: `${line.slice(0, Math.floor((size * 2) / 3))} [...] ${line.slice(-Math.ceil(size / 3))}`.toWellFormed();
}

/** The address a question to `model` goes to, when Trailcam can verify it: the rule chat memory follows (#111). */
export function verifiedAddress(model: Model | undefined): string | undefined {
	if (!model || getProviderHooks(model.provider)?.stream || getCustomApi(model.api)) return;
	return privateChatBaseUrl(model);
}

/** Whether Ollama runs `model` in its cloud: a local server passes on names such as `gemma4:cloud` or `gpt-oss:120b-cloud`. */
export function ollamaCloud(model: Model): boolean {
	return model.provider === "ollama-cloud" || (model.provider === "ollama" && /[:-]cloud$/i.test(model.id));
}

/**
 * Whether both models' requests go to one company: the same provider at the same address. Ollama's cloud is another
 * company than a local model, and with `models.offline` it is nobody's own.
 */
export function sameCompany(model: Model, chat: Model | undefined, settings?: Settings): boolean {
	if (model.provider !== chat?.provider || verifiedAddress(model) !== verifiedAddress(chat)) return false;
	return !ollamaCloud(model) || (ollamaCloud(chat) && !(settings && cfgOffline.get(settings)));
}

export type ModelContext = Pick<ExtensionContext, "model" | "modelRegistry">;

/** Private helpers never change company. A configured but unusable choice pauses the request. */
export function ownSmallModel(ctx: ModelContext, settings?: Settings, purpose?: string): Model | undefined {
	const chat = ctx.model;
	if (!chat || !verifiedAddress(chat) || disabledProviderIds(settings).has(chat.provider)) return;
	const authority = settings?.grantAuthority();
	const selected =
		(purpose && authority?.getModelRole(purpose)) ??
		authority?.getModelRole("smol") ??
		authority?.getModelRole("default");
	if (!selected) return sameCompany(chat, chat, settings) ? chat : undefined;
	const own = ctx.modelRegistry
		.getAvailable()
		.filter(model => MODEL_ROLES.smol.accepts(model) && sameCompany(model, chat, settings));
	return resolveModelOverride(normalizeModelPatternList(selected), { getAvailable: () => own }, authority, {
		exactOnly: true,
	}).model;
}
