import { describe, expect, it } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { resolveAgentModelSelection } from "../../src/config/model-resolver";
import { Settings } from "../../src/config/settings";
import { createModelBrowserSource } from "../../src/modes/model-browser-source";
import { resolveRoleAssignments } from "../../src/modes/view-model/overlays/model-browser";
import {
	crewBuilderModelArgs,
	resolveCrewBuilderModel,
	resolveProjectManagerModel,
} from "../../src/trailcam/project-manager/models";

const astra = getBundledModel("openai-codex", "gpt-6.3-astra")!;
const sol = getBundledModel("openai-codex", "gpt-6.2-sol")!;
const sonnet = getBundledModel("anthropic", "claude-sonnet-4-6")!;
const models = [astra, sol, sonnet];
const registry = { getAvailable: () => models, getAll: () => models };
const effortHelp = "options:\n  --model-id MODEL_ID\n  --effort EFFORT\n";

function selections(settings: Settings) {
	return {
		pm: resolveProjectManagerModel(registry, settings),
		crew: crewBuilderModelArgs(resolveCrewBuilderModel(registry, settings), effortHelp),
		task: resolveAgentModelSelection({ settings, agentModel: ["@task"] }),
	};
}

describe("Project Manager model settings", () => {
	it("exposes both roles and the Astra xhigh default without changing existing assignments", () => {
		const settings = Settings.isolated({ modelRoles: { task: "anthropic/claude-sonnet-4-6:low" } });
		const source = createModelBrowserSource(settings);
		const assignments = resolveRoleAssignments(source, models, models);
		expect(assignments["project-manager"]).toMatchObject({
			model: astra,
			thinkingLevel: ThinkingLevel.XHigh,
			autoSelected: true,
		});
		expect(source.getRoleInfo("crew-builder").accepts(sol)).toBe(true);
		expect(source.getRoleInfo("crew-builder").accepts(sonnet)).toBe(false);
		const selected = selections(settings);
		expect(selected.pm).toEqual({ model: astra, thinkingLevel: ThinkingLevel.XHigh });
		expect(selected.crew).toEqual([]);
		expect(selected.task).toEqual({ role: "task", patterns: ["anthropic/claude-sonnet-4-6:low"] });
	});

	it("changes only the edited role's launch selection", () => {
		const settings = Settings.isolated({
			modelRoles: {
				"project-manager": "openai-codex/gpt-6.3-astra:xhigh",
				"crew-builder": "openai-codex/gpt-6.2-sol:medium",
				task: "anthropic/claude-sonnet-4-6:low",
			},
		});
		const original = selections(settings);
		settings.setModelRole("project-manager", "openai-codex/gpt-6.2-sol:high");
		const changedPM = selections(settings);
		expect(changedPM).toEqual({ ...original, pm: { model: sol, thinkingLevel: ThinkingLevel.High } });

		settings.setModelRole("crew-builder", "openai-codex/gpt-6.3-astra:xhigh");
		const changedCrew = selections(settings);
		expect(changedCrew).toEqual({
			...changedPM,
			crew: ["--model-id", "openai-codex/gpt-6.3-astra", "--effort", "xhigh"],
		});

		settings.setModelRole("task", "openai-codex/gpt-6.3-astra:medium");
		expect(selections(settings)).toEqual({
			...changedCrew,
			task: { role: "task", patterns: ["openai-codex/gpt-6.3-astra:medium"] },
		});
	});

	it("refuses an unavailable PM choice instead of starting on the task, default, or bundled choice", () => {
		const settings = Settings.isolated({
			modelRoles: {
				default: "openai-codex/gpt-6.2-sol:low",
				task: "anthropic/claude-sonnet-4-6:low",
				"project-manager": "openai-codex/unavailable:xhigh",
			},
		});
		expect(() => resolveProjectManagerModel(registry, settings)).toThrow("modelRoles.project-manager");
		settings.setModelRole("project-manager", undefined);
		expect(() => resolveProjectManagerModel({ getAvailable: () => [sol, sonnet] }, settings)).toThrow(
			"modelRoles.project-manager",
		);
	});

	it("uses Crew's model-only interface without a pin and rejects unsupported effort before launch", () => {
		const settings = Settings.isolated({ modelRoles: { "crew-builder": "openai-codex/gpt-6.2-sol" } });
		const legacyHelp = "options:\n  --model-id MODEL_ID\n  --effort-limit LIMIT\n";
		expect(crewBuilderModelArgs(resolveCrewBuilderModel(registry, settings), legacyHelp)).toEqual([
			"--model-id",
			"openai-codex/gpt-6.2-sol",
		]);
		settings.setModelRole("crew-builder", "openai-codex/gpt-6.2-sol:high");
		const pinned = resolveCrewBuilderModel(registry, settings);
		expect(() => crewBuilderModelArgs(pinned, legacyHelp)).toThrow("Installed Crew does not support --effort");
		expect(crewBuilderModelArgs(pinned, effortHelp)).toEqual([
			"--model-id",
			"openai-codex/gpt-6.2-sol",
			"--effort",
			"high",
		]);
	});
});
