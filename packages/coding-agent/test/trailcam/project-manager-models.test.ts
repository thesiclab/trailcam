import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { ThinkingLevel } from "@thesiclab/trailcam-agent-core/thinking";
import { getBundledModel } from "@thesiclab/trailcam-catalog/models";
import { getProjectAgentDir, TempDir } from "@thesiclab/trailcam-utils";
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
const registry = { getAll: () => models, hasConfiguredAuth: () => true };
const effortHelp = "options:\n  --model-id MODEL_ID\n  --effort EFFORT\n";

async function profile(dir: TempDir, roles: Record<string, string>, projectRoles: Record<string, string> = {}) {
	const cwd = dir.join("workspace");
	const agentDir = dir.join("profile");
	await Promise.all([
		Bun.write(dir.join("profile", "config.yml"), JSON.stringify({ modelRoles: roles })),
		Bun.write(join(getProjectAgentDir(cwd), "config.yml"), JSON.stringify({ modelRoles: projectRoles })),
	]);
	return Settings.loadReadOnly({ cwd, agentDir });
}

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

	it("changes only the edited role's launch selection", async () => {
		using dir = TempDir.createSync("omp-pm-profile-models-");
		const roles: Record<string, string> = {
			"project-manager": "openai-codex/gpt-6.3-astra:xhigh",
			"crew-builder": "openai-codex/gpt-6.2-sol:medium",
			task: "anthropic/claude-sonnet-4-6:low",
		};
		const settings = await profile(dir, roles);
		const original = selections(settings);
		roles["project-manager"] = "openai-codex/gpt-6.2-sol:high";
		const changedPM = selections(await profile(dir, roles));
		expect(changedPM).toEqual({ ...original, pm: { model: sol, thinkingLevel: ThinkingLevel.High } });

		roles["crew-builder"] = "openai-codex/gpt-6.3-astra:xhigh";
		const changedCrew = selections(await profile(dir, roles));
		expect(changedCrew).toEqual({
			...changedPM,
			crew: ["--model-id", "openai-codex/gpt-6.3-astra", "--effort", "xhigh"],
		});

		roles.task = "openai-codex/gpt-6.3-astra:medium";
		expect(selections(await profile(dir, roles))).toEqual({
			...changedCrew,
			task: { role: "task", patterns: ["openai-codex/gpt-6.3-astra:medium"] },
		});
	});

	it("refuses an unavailable PM choice instead of starting on the task, default, or bundled choice", async () => {
		using dir = TempDir.createSync("omp-pm-unavailable-models-");
		const settings = await profile(dir, {
			default: "openai-codex/gpt-6.2-sol:low",
			task: "anthropic/claude-sonnet-4-6:low",
			"project-manager": "openai-codex/unavailable:xhigh",
		});
		expect(() => resolveProjectManagerModel(registry, settings)).toThrow("modelRoles.project-manager");
		const unset = await profile(dir, {});
		expect(() => resolveProjectManagerModel({ ...registry, getAll: () => [sol, sonnet] }, unset)).toThrow(
			"modelRoles.project-manager",
		);
	});

	it("selects the user PM and Crew roles, including nested aliases, despite workspace role assignments", async () => {
		using dir = TempDir.createSync("omp-pm-workspace-models-");
		const projectRoles = {
			"project-manager": "anthropic/claude-sonnet-4-6:low",
			"crew-builder": "openai-codex/gpt-6.3-astra:xhigh",
			slow: "openai-codex/gpt-6.3-astra:xhigh",
			task: "openai-codex/gpt-6.3-astra:high",
		};
		const settings = await profile(
			dir,
			{
				"project-manager": "@slow",
				"crew-builder": "@slow",
				slow: "openai-codex/gpt-6.2-sol:high",
				task: "anthropic/claude-sonnet-4-6:low",
			},
			projectRoles,
		);
		expect(settings.getModelRole("project-manager")).toBe(projectRoles["project-manager"]);
		expect(selections(settings)).toEqual({
			pm: { model: sol, thinkingLevel: ThinkingLevel.High },
			crew: ["--model-id", "openai-codex/gpt-6.2-sol", "--effort", "high"],
			task: { role: "task", patterns: [projectRoles.task] },
		});
		const unavailable = { ...registry, hasConfiguredAuth: (model: { id: string }) => model.id !== sol.id };
		expect(() => resolveProjectManagerModel(unavailable, settings)).toThrow("modelRoles.project-manager");
		const unset = selections(await profile(dir, {}, projectRoles));
		expect(unset.pm).toEqual({ model: astra, thinkingLevel: ThinkingLevel.XHigh });
		expect(unset.crew).toEqual([]);
	});

	it("uses Crew's model-only interface without a pin and rejects unsupported effort before launch", async () => {
		using dir = TempDir.createSync("omp-pm-crew-models-");
		const settings = await profile(dir, { "crew-builder": "openai-codex/gpt-6.2-sol" });
		const legacyHelp = "options:\n  --model-id MODEL_ID\n  --effort-limit LIMIT\n";
		expect(crewBuilderModelArgs(resolveCrewBuilderModel(registry, settings), legacyHelp)).toEqual([
			"--model-id",
			"openai-codex/gpt-6.2-sol",
		]);
		const pinned = resolveCrewBuilderModel(
			registry,
			await profile(dir, { "crew-builder": "openai-codex/gpt-6.2-sol:high" }),
		);
		expect(() => crewBuilderModelArgs(pinned, legacyHelp)).toThrow("Installed Crew does not support --effort");
		expect(crewBuilderModelArgs(pinned, effortHelp)).toEqual([
			"--model-id",
			"openai-codex/gpt-6.2-sol",
			"--effort",
			"high",
		]);
	});
});
