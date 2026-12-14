import * as path from "node:path";
import { getImplicitOllamaBaseUrl } from "../config/model-discovery";
import { ModelRegistry } from "../config/model-registry";
import {
	getModelMatchPreferences,
	getStartupModelRoleSelector,
	pickDefaultAvailableModel,
	resolveAllowedModels,
	resolveModelRoleValue,
} from "../config/model-resolver";
import { cfgDisabledProviders } from "../config/model-settings";
import { OLLAMA_PROVIDER_ID } from "../config/ollama-address";
import type { Settings } from "../config/settings";
import { discoverSessionAuthStorage } from "../session/auth-broker-config";

export interface DoctorProvider {
	provider: string;
	hasAuth: boolean;
	baseUrl?: string;
	headers?: Record<string, string>;
}

/** The default model's provider, from the session's registry or one built from the saved catalog without network. */
export async function inspectDoctorProvider(
	settings: Settings,
	agentDir: string,
	registry?: ModelRegistry,
): Promise<DoctorProvider | undefined> {
	if (registry) return inspectRegistry(settings, registry);
	const auth = await discoverSessionAuthStorage(agentDir, { settings });
	const offline = new ModelRegistry(auth, path.join(agentDir, "models.yml"), {
		settings,
		fetch: () => Promise.reject(new Error("Doctor does not discover models")),
	});
	await offline.createStartupModelCacheHydrator()();
	return inspectRegistry(settings, offline);
}

async function inspectRegistry(settings: Settings, registry: ModelRegistry): Promise<DoctorProvider | undefined> {
	const selector = settings.getModelRole("default");
	const matchPreferences = getModelMatchPreferences(settings);
	const allowed = await resolveAllowedModels(registry, settings, matchPreferences);
	const resolve = (models: typeof allowed) =>
		resolveModelRoleValue(selector, models, { settings, matchPreferences }).model;
	let model = resolve(allowed);
	if (!model && selector?.trim() && selector.trim() !== "default") {
		// Report a configured default without credentials instead of hiding it behind a fallback.
		const disabled = new Set(cfgDisabledProviders.get(settings));
		const catalog = { getAvailable: () => registry.getAll().filter(candidate => !disabled.has(candidate.provider)) };
		model = resolve(await resolveAllowedModels(catalog, settings, matchPreferences));
	}
	// A selected Ollama model may have no cached row until /api/tags answers.
	const selectedOllama =
		!model &&
		getStartupModelRoleSelector(selector, settings)?.provider === OLLAMA_PROVIDER_ID &&
		!cfgDisabledProviders.get(settings).includes(OLLAMA_PROVIDER_ID);
	if (!model && !selectedOllama) {
		model = pickDefaultAvailableModel(allowed, provider => registry.hasConcreteAuth(provider));
	}
	if (model?.provider === OLLAMA_PROVIDER_ID || selectedOllama) {
		return {
			provider: OLLAMA_PROVIDER_ID,
			hasAuth: true,
			baseUrl: registry.getProviderBaseUrl(OLLAMA_PROVIDER_ID) ?? getImplicitOllamaBaseUrl(),
			headers: await registry.getProviderHeaders(OLLAMA_PROVIDER_ID),
		};
	}
	return model ? { provider: model.provider, hasAuth: registry.hasConfiguredAuth(model) } : undefined;
}
