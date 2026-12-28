import type { Model } from "@oh-my-pi/pi-ai";
import { getCustomApi } from "@oh-my-pi/pi-ai/api-registry";
import { getProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { resolveModelOverride, rolePriorityDefaults } from "../config/model-resolver";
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

/** Whether both models' requests go to one company: the same provider at the same address. */
export function sameCompany(model: Model, chat: Model | undefined): boolean {
	return model.provider === chat?.provider && verifiedAddress(model) === verifiedAddress(chat);
}

export type ModelContext = Pick<ExtensionContext, "model" | "modelRegistry">;

/** A small model among `own`, the usable models of the chat model's company. */
export function smallModel(own: Model[]): Model | undefined {
	return resolveModelOverride(rolePriorityDefaults("smol"), { getAvailable: () => own }).model;
}

/** The small model of the chat model's own company, else the chat model; undefined when its address is not verified. */
export function ownSmallModel(ctx: ModelContext): Model | undefined {
	if (!verifiedAddress(ctx.model)) return;
	return smallModel(ctx.modelRegistry.getAvailable().filter(model => sameCompany(model, ctx.model))) ?? ctx.model;
}
