import { ThinkingLevel } from "@thesiclab/trailcam-agent-core/thinking";
import { getSupportedEfforts } from "@thesiclab/trailcam-catalog/model-thinking";
import { modelKind } from "@thesiclab/trailcam-catalog/types";
import type { ModelRegistry } from "../../config/model-registry";
import {
	normalizeModelPatternList,
	resolveConfiguredModelPatterns,
	resolveExplicitModelRole,
	resolveModelOverride,
} from "../../config/model-resolver";
import { formatModelRoleAlias } from "../../config/model-roles";
import { MAX_THINKING_SUFFIX_OPTIONS, splitThinkingSuffix, splitUpstreamRouting } from "../../config/model-selector";
import { cfgDisabledProviders } from "../../config/model-settings";
import type { Settings } from "../../config/settings";
import { AUTO_THINKING } from "../../thinking/levels";
import type { ConfiguredThinkingLevel } from "../../utils/render-utils";
import { cfgSubagentsModel } from "../guard-settings";
import { isCrewModelId } from "./domain";
import type { ModelIntent } from "./handoffs";

type Role = "project-manager" | "task" | "crew-builder";
type PrivateModelRegistry = Pick<ModelRegistry, "getAll" | "hasConfiguredAuth">;

export class ProjectModelSelectionError extends Error {}

function unavailable(role: Role): Error {
	return new ProjectModelSelectionError(
		`No usable model for ${role}. Set an exact provider/model-id in your user config (modelRoles.${role} or modelRoles.default).`,
	);
}

/** Use normal role inheritance, exposing only the primary persisted choice at each hop. */
function profileSelection(role: Role, profile: Settings) {
	let aliasLevel: ConfiguredThinkingLevel | undefined;
	const primary = (value: string | undefined) => {
		const [selector] = normalizeModelPatternList(value);
		if (!selector) return undefined;
		const alias = selector === "default" ? "default" : resolveExplicitModelRole(selector, profile);
		if (!alias) return selector;
		// An outer effort overrides an inner one without becoming part of the inner model ID.
		aliasLevel ??= splitThinkingSuffix(selector, -1, MAX_THINKING_SUFFIX_OPTIONS).level;
		return formatModelRoleAlias(alias);
	};
	const override = role === "task" && cfgSubagentsModel.get(profile).trim();
	const [selector] = resolveConfiguredModelPatterns(primary(override || formatModelRoleAlias(role)), {
		getModelRole: name => primary(profile.getModelRole(name)),
	});
	if (!selector) throw unavailable(role);
	return { selector, aliasLevel };
}

function nativeChoice(role: "project-manager" | "task", registry: PrivateModelRegistry, profile: Settings) {
	const { selector, aliasLevel } = profileSelection(role, profile);
	const { model, explicitThinkingLevel } = resolveModelOverride(
		[selector],
		{ getAvailable: () => registry.getAll() },
		profile,
		{ exactOnly: true },
	);
	if (
		!model ||
		modelKind(model) !== "chat" ||
		cfgDisabledProviders.get(profile).includes(model.provider) ||
		!registry.hasConfiguredAuth(model)
	) {
		throw unavailable(role);
	}
	// The interactive resolver may clamp an effort. Private work must not silently change an explicit pin.
	const level =
		aliasLevel ??
		(explicitThinkingLevel
			? splitThinkingSuffix(splitUpstreamRouting(selector)?.base ?? selector, -1, MAX_THINKING_SUFFIX_OPTIONS).level
			: undefined);
	if (level === AUTO_THINKING) {
		throw new ProjectModelSelectionError(
			`Auto effort requires a separate judge. Choose a concrete effort or omit it for modelRoles.${role}.`,
		);
	}
	const thinkingLevel =
		(level === ThinkingLevel.Inherit ? undefined : level) ?? model.thinking?.defaultLevel ?? ThinkingLevel.Off;
	if (thinkingLevel !== ThinkingLevel.Off && !getSupportedEfforts(model).includes(thinkingLevel)) {
		throw new ProjectModelSelectionError(
			`Effort ${thinkingLevel} is unavailable for ${model.provider}/${model.id}. Change modelRoles.${role} or modelRoles.default in your user config.`,
		);
	}
	return { model, thinkingLevel };
}

export function resolveProjectManagerModel(registry: PrivateModelRegistry, settings: Settings) {
	return nativeChoice("project-manager", registry, settings.persistedGlobalView());
}

export function resolveProjectHelperModel(registry: PrivateModelRegistry, settings: Settings) {
	return nativeChoice("task", registry, settings.persistedGlobalView());
}

/** Crew authenticates and authorizes its own catalog. A local model assignment is not a broker grant. */
export function resolveCrewBuilderModel(settings: Settings): ModelIntent {
	const profile = settings.persistedGlobalView();
	const { selector, aliasLevel } = profileSelection("crew-builder", profile);
	const { base, level } = splitThinkingSuffix(selector, -1, MAX_THINKING_SUFFIX_OPTIONS);
	const effort = aliasLevel ?? level;
	if (effort && effort !== ThinkingLevel.Inherit) {
		throw new ProjectModelSelectionError(
			"Crew cannot verify an effort pin. Set modelRoles.crew-builder to provider/model-id without an effort.",
		);
	}
	if (!isCrewModelId(base) || cfgDisabledProviders.get(profile).includes(base.slice(0, base.indexOf("/")))) {
		throw unavailable("crew-builder");
	}
	return { role: "crew-builder", model: base, effort: ThinkingLevel.Inherit, args: ["--model-id", base] };
}
