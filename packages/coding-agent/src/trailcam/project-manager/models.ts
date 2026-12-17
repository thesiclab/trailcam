import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import type { Model } from "@oh-my-pi/pi-ai";
import type { ModelRegistry } from "../../config/model-registry";
import { resolveModelOverride, resolveModelRoleValue, rolePriorityDefaults } from "../../config/model-resolver";
import { cfgDisabledProviders } from "../../config/model-settings";
import type { Settings } from "../../config/settings";
import { AUTO_THINKING } from "../../thinking/levels";
import type { ConfiguredThinkingLevel } from "../../utils/render-utils";

interface ModelChoice<Level extends ConfiguredThinkingLevel> {
	model: Model;
	thinkingLevel: Level;
}

/** The coordinator never inherits the foreground or task role implicitly. */
export function resolveProjectManagerModel(
	registry: Pick<ModelRegistry, "getAvailable">,
	settings: Settings,
): ModelChoice<ConfiguredThinkingLevel> {
	const configured = settings.getModelRole("project-manager")?.trim();
	const available = registry.getAvailable();
	const disabled = cfgDisabledProviders.get(settings);
	const pool = disabled.length > 0 ? available.filter(candidate => !disabled.includes(candidate.provider)) : available;
	const { model, thinkingLevel, warning } = configured
		? resolveModelRoleValue(configured, pool, { settings })
		: resolveModelOverride(rolePriorityDefaults("project-manager"), { getAvailable: () => pool }, settings, {
				exactOnly: true,
			});
	if (!model || warning || (!configured && thinkingLevel !== ThinkingLevel.XHigh)) {
		throw new Error(
			"Project Manager model or effort unavailable. Configure modelRoles.project-manager with an available model and effort.",
		);
	}
	return { model, thinkingLevel: thinkingLevel ?? model.thinking?.defaultLevel ?? ThinkingLevel.Off };
}

/** Crew's broker authenticates separately. An unset assignment leaves its site defaults alone. */
export function resolveCrewBuilderModel(
	registry: Pick<ModelRegistry, "getAll">,
	settings: Settings,
): ModelChoice<ThinkingLevel> | undefined {
	const configured = settings.getModelRole("crew-builder")?.trim();
	if (!configured) return undefined;
	const { model, thinkingLevel, explicitThinkingLevel, warning } = resolveModelRoleValue(
		configured,
		registry.getAll().filter(candidate => candidate.provider === "openai-codex"),
		{ settings },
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
