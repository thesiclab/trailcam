import type { ThinkingLevel } from "@thesiclab/trailcam-agent-core";
import type { Api, ApiKey, Model } from "@thesiclab/trailcam-ai";
import { cfgOffline } from "../config/auxiliary-model-policy";
import type { ApiKeyResolverRegistry } from "../config/api-key-resolver";
import {
	getModelMatchPreferences,
	type ModelLookupRegistry,
	resolveModelRoleValue,
	resolveRoleSelection,
} from "../config/model-resolver";
import type { Settings } from "../config/settings";
import { concreteThinkingLevel } from "../thinking/levels";

export interface ResolvedCommitModel {
	model: Model<Api>;
	/**
	 * Resolver for the model's bearer: re-resolves on 401 / usage-limit so the
	 * whole commit pipeline (analysis, map/reduce, changelog) inherits the
	 * central force-refresh + account-rotation policy.
	 */
	apiKey: ApiKey;
	/**
	 * Commit-time inference is stateless: session-level auto classification
	 * isn't available, so an explicit `:auto` selector collapses to "no
	 * override" and the model's own default level fills in.
	 */
	thinkingLevel?: ThinkingLevel;
}

type CommitModelRegistry = ModelLookupRegistry &
	ApiKeyResolverRegistry & {
		getApiKey: (model: Model<Api>) => Promise<string | undefined>;
	};

export async function resolvePrimaryModel(
	override: string | undefined,
	settings: Settings,
	modelRegistry: CommitModelRegistry,
): Promise<ResolvedCommitModel> {
	const available = modelRegistry.getAvailable();
	const matchPreferences = getModelMatchPreferences(settings);
	const resolved = override
		? resolveModelRoleValue(override, available, { settings, matchPreferences })
		: resolveRoleSelection(
				[settings.getModelRole("commit") || !settings.getModelRole("smol") ? "commit" : "smol"],
				settings,
				available,
			);
	const model = resolved?.model;
	if (!model) {
		throw new Error("No model available for commit generation");
	}
	const apiKey = await modelRegistry.getApiKey(model);
	if (!apiKey) {
		throw new Error(`No API key available for model ${model.provider}/${model.id}`);
	}
	return {
		model,
		apiKey: modelRegistry.resolver(model),
		thinkingLevel: concreteThinkingLevel(resolved?.thinkingLevel),
	};
}

export async function resolveSmolModel(
	settings: Settings,
	modelRegistry: CommitModelRegistry,
	fallbackModel: Model<Api>,
	fallbackApiKey: ApiKey,
): Promise<ResolvedCommitModel> {
	if (!settings.getModelRole("smol")) return { model: fallbackModel, apiKey: fallbackApiKey };
	const available = modelRegistry
		.getAvailable()
		.filter(model => !cfgOffline.get(settings) || model.provider === fallbackModel.provider);
	const resolved = resolveRoleSelection(["smol"], settings, available);
	if (!resolved || !(await modelRegistry.getApiKey(resolved.model))) {
		throw new Error(`Configured smol model ${settings.getModelRole("smol")} is unavailable for commit generation`);
	}
	return {
		model: resolved.model,
		apiKey: modelRegistry.resolver(resolved.model),
		thinkingLevel: concreteThinkingLevel(resolved.thinkingLevel),
	};
}
