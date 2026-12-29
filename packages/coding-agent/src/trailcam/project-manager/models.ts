import { ThinkingLevel } from "@thesiclab/trailcam-agent-core/thinking";
import type { Model } from "@thesiclab/trailcam-ai";
import type { ModelRegistry } from "../../config/model-registry";
import {
	resolveAgentModelSelection,
	resolveModelOverride,
	resolveModelRoleValue,
	rolePriorityDefaults,
} from "../../config/model-resolver";
import { cfgDisabledProviders } from "../../config/model-settings";
import type { Settings } from "../../config/settings";
import { AUTO_THINKING } from "../../thinking/levels";
import type { ConfiguredThinkingLevel } from "../../utils/render-utils";
import { cfgSubagentsModel } from "../guard-settings";

interface ModelChoice<Level extends ConfiguredThinkingLevel> {
	model: Model;
	thinkingLevel: Level;
}

type PrivateModelRegistry = Pick<ModelRegistry, "getAll" | "hasConfiguredAuth">;

/** The coordinator never inherits the foreground or task role implicitly. */
export function resolveProjectManagerModel(
	registry: PrivateModelRegistry,
	settings: Settings,
): ModelChoice<ConfiguredThinkingLevel> {
	const profile = settings.persistedGlobalView();
	const configured = profile.getModelRole("project-manager")?.trim();
	// Choose from the catalog before checking auth: workspace availability settings cannot substitute a recipient.
	const pool = registry.getAll();
	const { model, thinkingLevel, warning } = configured
		? resolveModelRoleValue(configured, pool, { settings: profile })
		: resolveModelOverride(rolePriorityDefaults("project-manager"), { getAvailable: () => pool }, profile, {
				exactOnly: true,
			});
	if (
		!model ||
		warning ||
		(!configured && thinkingLevel !== ThinkingLevel.XHigh) ||
		cfgDisabledProviders.get(profile).includes(model.provider) ||
		!registry.hasConfiguredAuth(model)
	) {
		throw new Error(
			"Project Manager model or effort unavailable. Configure modelRoles.project-manager with an available model and effort.",
		);
	}
	return { model, thinkingLevel: thinkingLevel ?? model.thinking?.defaultLevel ?? ThinkingLevel.Off };
}

/** Resolve the regular task role and user override without falling back to the foreground model. */
export function resolveProjectHelperModel(
	registry: PrivateModelRegistry,
	profile: Settings,
): ModelChoice<ConfiguredThinkingLevel> {
	const { patterns } = resolveAgentModelSelection({
		settings: profile,
		requestModel: cfgSubagentsModel.get(profile).trim() || undefined,
		agentModel: ["@task"],
	});
	const { model, thinkingLevel, warning } = resolveModelOverride(
		patterns,
		{ getAvailable: () => registry.getAll() },
		profile,
	);
	if (
		!model ||
		warning ||
		cfgDisabledProviders.get(profile).includes(model.provider) ||
		!registry.hasConfiguredAuth(model)
	) {
		throw new Error("Project Manager helper model or effort unavailable. Set modelRoles.task in your user config.");
	}
	return { model, thinkingLevel: thinkingLevel ?? model.thinking?.defaultLevel ?? ThinkingLevel.Off };
}

/** Crew's broker authenticates separately. An unset assignment leaves its site defaults alone. */
export function resolveCrewBuilderModel(
	registry: Pick<ModelRegistry, "getAll">,
	settings: Settings,
): ModelChoice<ThinkingLevel> | undefined {
	const profile = settings.persistedGlobalView();
	const configured = profile.getModelRole("crew-builder")?.trim();
	if (!configured) return undefined;
	const { model, thinkingLevel, explicitThinkingLevel, warning } = resolveModelRoleValue(
		configured,
		registry.getAll().filter(candidate => candidate.provider === "openai-codex"),
		{ settings: profile },
	);
	if (!model || !/^[A-Za-z0-9._/-]+$/.test(model.id)) {
		throw new Error(
			"Crew builder model unavailable. Configure modelRoles.crew-builder with an openai-codex/<id> model.",
		);
	}
	if (warning || thinkingLevel === AUTO_THINKING || (explicitThinkingLevel && thinkingLevel === undefined)) {
		throw new Error("Crew builder requires a concrete supported effort in modelRoles.crew-builder.");
	}
	return { model, thinkingLevel: thinkingLevel ?? ThinkingLevel.Inherit };
}

/** Use only the installed build command's advertised interface. */
export function crewBuilderModelArgs(choice: ModelChoice<ThinkingLevel> | undefined, buildHelp = ""): string[] {
	if (!choice) return [];
	const args = ["--model-id", `${choice.model.provider}/${choice.model.id}`];
	if (choice.thinkingLevel === ThinkingLevel.Inherit) return args;
	if (!/^\s*(?:-\w,\s*)?--effort(?=[\s=,]|$)/m.test(buildHelp)) {
		throw new Error(
			"Installed Crew does not support --effort. Upgrade Crew or remove the effort from modelRoles.crew-builder.",
		);
	}
	args.push("--effort", choice.thinkingLevel);
	return args;
}
