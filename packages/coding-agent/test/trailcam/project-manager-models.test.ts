import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { ThinkingLevel } from "@thesiclab/trailcam-agent-core/thinking";
import { getBundledModel } from "@thesiclab/trailcam-catalog/models";
import { getProjectAgentDir, TempDir } from "@thesiclab/trailcam-utils";
import { Settings } from "../../src/config/settings";
import { createModelBrowserSource } from "../../src/modes/model-browser-source";
import {
	resolveCrewBuilderModel,
	resolveProjectHelperModel,
	resolveProjectManagerModel,
} from "../../src/trailcam/project-manager/models";

const sol = getBundledModel("openai-codex", "gpt-6.2-sol")!;
const sonnet = getBundledModel("anthropic", "claude-sonnet-4-6")!;
const codex = `${sol.provider}/${sol.id}`;
const claude = `${sonnet.provider}/${sonnet.id}`;
const registry = { getAll: () => [sol, sonnet], hasConfiguredAuth: () => true };

async function profile(dir: TempDir, user: Record<string, unknown>, project: Record<string, unknown> = {}) {
	const cwd = dir.join("workspace");
	const agentDir = dir.join("profile");
	await Promise.all([
		Bun.write(join(agentDir, "config.yml"), JSON.stringify(user)),
		Bun.write(join(getProjectAgentDir(cwd), "config.yml"), JSON.stringify(project)),
	]);
	return Settings.loadReadOnly({ cwd, agentDir });
}

describe("Project Manager model choices", () => {
	it("inherits one persisted default, never the workspace default or role", async () => {
		using dir = TempDir.createSync("pm-model-default-");
		const settings = await profile(
			dir,
			{ modelRoles: { default: claude } },
			{
				modelRoles: { default: codex, task: codex, "project-manager": codex, "crew-builder": codex },
				subagents: { model: codex },
			},
		);
		expect(resolveProjectManagerModel(registry, settings).model).toBe(sonnet);
		expect(resolveProjectHelperModel(registry, settings).model).toBe(sonnet);
		expect(resolveCrewBuilderModel(settings).args).toEqual(["--model-id", claude]);
		expect(createModelBrowserSource(settings).getRoleInfo("crew-builder").accepts(sonnet)).toBe(true);
	});

	it("follows an unassigned task alias to the persisted default, not a workspace choice", async () => {
		using dir = TempDir.createSync("pm-model-task-alias-");
		const settings = await profile(
			dir,
			{ modelRoles: { default: `${claude}:low` }, subagents: { model: "@task" } },
			{ modelRoles: { default: codex, task: codex } },
		);
		expect(resolveProjectHelperModel(registry, settings)).toEqual({
			model: sonnet,
			thinkingLevel: ThinkingLevel.Low,
		});
	});

	it("follows an unassigned advisor alias to the configured slow role before the default", async () => {
		using dir = TempDir.createSync("pm-model-advisor-alias-");
		const settings = await profile(dir, {
			modelRoles: { default: codex, slow: `${claude}:low`, "project-manager": "@advisor:high" },
		});
		expect(resolveProjectManagerModel(registry, settings)).toEqual({
			model: sonnet,
			thinkingLevel: ThinkingLevel.High,
		});
	});

	it("does not replace a cyclic, unknown or unavailable task choice with the user default", async () => {
		using dir = TempDir.createSync("pm-model-task-cycle-");
		for (const task of ["@task", "@typo", "missing/id"]) {
			const settings = await profile(dir, { modelRoles: { default: claude, task }, subagents: { model: "@task" } });
			expect(() => resolveProjectHelperModel(registry, settings)).toThrow("modelRoles.task");
		}
	});

	it("keeps each explicit role, including aliases, in the persisted user layer", async () => {
		using dir = TempDir.createSync("pm-model-roles-");
		const modelRoles = {
			default: codex,
			"project-manager": "@slow",
			slow: `${claude}:low`,
			task: `${codex}:high`,
			"crew-builder": "broker-only/org/model",
		};
		const settings = await profile(dir, { modelRoles }, { modelRoles: { slow: codex } });
		expect(resolveProjectManagerModel(registry, settings)).toEqual({
			model: sonnet,
			thinkingLevel: ThinkingLevel.Low,
		});
		expect(resolveProjectHelperModel(registry, settings)).toEqual({ model: sol, thinkingLevel: ThinkingLevel.High });
		expect(resolveCrewBuilderModel(settings).args).toEqual(["--model-id", "broker-only/org/model"]);
		const override = await profile(dir, { modelRoles, subagents: { model: `${claude}:low` } });
		expect(resolveProjectHelperModel(registry, override)).toEqual({
			model: sonnet,
			thinkingLevel: ThinkingLevel.Low,
		});
	});

	it("does not substitute a catalog, workspace, or broker default when the user has not chosen", async () => {
		using dir = TempDir.createSync("pm-model-unset-");
		const settings = await profile(dir, {}, { modelRoles: { default: claude } });
		expect(() => resolveProjectManagerModel(registry, settings)).toThrow("modelRoles.project-manager");
		expect(() => resolveProjectHelperModel(registry, settings)).toThrow("modelRoles.task");
		expect(() => resolveCrewBuilderModel(settings)).toThrow("modelRoles.crew-builder");
	});

	it("refuses a disabled provider even for a broker-authenticated builder", async () => {
		using dir = TempDir.createSync("pm-model-disabled-");
		const settings = await profile(dir, { modelRoles: { default: claude }, disabledProviders: [sonnet.provider] });
		expect(() => resolveCrewBuilderModel(settings)).toThrow("modelRoles.crew-builder");
		expect(() => resolveProjectManagerModel(registry, settings)).toThrow("modelRoles.project-manager");
		expect(() => resolveProjectHelperModel(registry, settings)).toThrow("modelRoles.task");
	});

	it("does not substitute another role, provider or effort for an unavailable private model", async () => {
		using dir = TempDir.createSync("pm-model-refused-");
		const denied = { ...registry, hasConfiguredAuth: () => false };
		const settings = await profile(dir, {
			modelRoles: { default: codex, task: claude, "project-manager": `missing/id,${codex}` },
		});
		expect(() => resolveProjectManagerModel(registry, settings)).toThrow("modelRoles.project-manager");
		expect(() => resolveProjectHelperModel(denied, settings)).toThrow("modelRoles.task");
		const fixed = { ...sol, reasoning: false, thinking: undefined };
		const unsupported = await profile(dir, { modelRoles: { default: `${codex}:high` } });
		expect(() => resolveProjectManagerModel({ ...registry, getAll: () => [fixed] }, unsupported)).toThrow(
			"Effort high",
		);
		expect(() => resolveCrewBuilderModel(unsupported)).toThrow("effort pin");
	});

	it("does not disclose native private work to a separate automatic-effort judge", async () => {
		using dir = TempDir.createSync("pm-model-auto-");
		const settings = await profile(dir, { modelRoles: { default: `${claude}:auto` } });
		expect(() => resolveProjectManagerModel(registry, settings)).toThrow("separate judge");
		expect(() => resolveProjectHelperModel(registry, settings)).toThrow("separate judge");
	});

	it("does not strip routing pins or use an unconfigured alias for a Crew build", async () => {
		using dir = TempDir.createSync("pm-model-broker-pin-");
		for (const choice of ["gateway/model@upstream", "gateway/../model", "@crew-builder"]) {
			const settings = await profile(dir, { modelRoles: { default: codex, "crew-builder": choice } });
			expect(() => resolveCrewBuilderModel(settings)).toThrow("modelRoles.crew-builder");
		}
	});
});
