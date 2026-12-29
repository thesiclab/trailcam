import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@thesiclab/trailcam-omptype";
import { getManagedSkillsDir } from "@thesiclab/trailcam-coding-agent/autolearn/managed-skills";
import { Settings } from "@thesiclab/trailcam-coding-agent/config/settings";
import {
	resetActiveSkillsForTests,
	type Skill,
	setActiveSkills,
} from "@thesiclab/trailcam-coding-agent/extensibility/skills";
import { createTools, type ToolSession } from "@thesiclab/trailcam-coding-agent/tools";
import { ManageSkillTool } from "@thesiclab/trailcam-coding-agent/tools/manage-skill";
import { removeWithRetries } from "@thesiclab/trailcam-utils";
import { getAgentDir, setAgentDir } from "@thesiclab/trailcam-utils/dirs";

function makeSession(settingsOverrides: Record<string, unknown> = {}, extra: Partial<ToolSession> = {}): ToolSession {
	return {
		cwd: "/tmp/test",
		hasUI: false,
		skipPythonPreflight: true,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(settingsOverrides),
		...extra,
	};
}

describe("autolearn tool gating", () => {
	const cases: { name: string; enabled?: boolean; depth?: number; names?: string[]; offered: boolean }[] = [
		{ name: "disabled", enabled: false, offered: false },
		{ name: "enabled", offered: true },
		{ name: "narrow list", names: ["read"], offered: true },
		{ name: "subagent discovery", depth: 1, offered: false },
		{ name: "subagent whitelist", depth: 1, names: ["read"], offered: false },
		{ name: "explicit subagent tool", depth: 1, names: ["manage_skill"], offered: true },
	];
	it.each(cases)("offers manage_skill as it should for $name", async ({ enabled = true, names, depth, offered }) => {
		const tools = await createTools(makeSession({ "autolearn.enabled": enabled }, { taskDepth: depth }), names);
		const tool = tools.find(({ name }) => name === "manage_skill");
		expect(tool !== undefined).toBe(offered);
		if (tool) expect(tool.loadMode).toBe("essential");
	});
});

function withManagedSkills(): () => string {
	let home: string;
	let originalAgentDir: string;
	beforeEach(async () => {
		originalAgentDir = getAgentDir();
		home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-autolearn-"));
		spyOn(os, "homedir").mockReturnValue(home);
		setAgentDir(path.join(home, ".omp", "agent"));
	});
	afterEach(async () => {
		spyOn(os, "homedir").mockRestore();
		setAgentDir(originalAgentDir);
		resetActiveSkillsForTests();
		await removeWithRetries(home);
	});
	return () => home;
}

describe("manage_skill execute", () => {
	const home = withManagedSkills();

	const tool = () => ManageSkillTool.createIf(makeSession({ "autolearn.enabled": true }))!;

	it("create writes the managed SKILL.md; delete removes it", async () => {
		const file = path.join(getManagedSkillsDir(), "demo", "SKILL.md");
		await tool().execute("1", { action: "create", name: "demo", description: "When to demo.", body: "# Demo" });
		expect(await Bun.file(file).exists()).toBe(true);

		await tool().execute("2", { action: "delete", name: "demo" });
		expect(await Bun.file(file).exists()).toBe(false);
	});

	it("rejects create without a body and delete of a missing skill", async () => {
		await expect(tool().execute("3", { action: "create", name: "nobody", description: "d" })).rejects.toThrow(
			/requires/,
		);
		await expect(tool().execute("4", { action: "delete", name: "absent" })).rejects.toThrow(/does not exist/);
	});

	it("schema rejects create/update without description+body but allows delete", () => {
		const schema = tool().parameters;
		expect(schema({ action: "create", name: "x" }) instanceof type.errors).toBe(true);
		expect(schema({ action: "update", name: "x", description: "d" }) instanceof type.errors).toBe(true);
		expect(schema({ action: "create", name: "x", description: "d", body: "b" }) instanceof type.errors).toBe(false);
		expect(schema({ action: "delete", name: "x" }) instanceof type.errors).toBe(false);
	});

	it("refuses to create a managed skill an authored skill of the same name would shadow", async () => {
		const authored: Skill = {
			name: "demo",
			description: "An authored demo skill.",
			filePath: path.join(home(), "authored", "demo", "SKILL.md"),
			baseDir: path.join(home(), "authored", "demo"),
			source: "native:user",
			_source: {
				provider: "native",
				providerName: "Pi",
				path: path.join(home(), "authored", "demo", "SKILL.md"),
				level: "user",
			},
		};
		setActiveSkills([authored]);

		const result = await tool().execute("c", {
			action: "create",
			name: "demo",
			description: "When to demo.",
			body: "# Demo",
		});

		// Reported as an error, not a false "Created".
		expect(result.isError).toBe(true);
		const text = result.content.map(part => (part.type === "text" ? part.text : "")).join("");
		expect(text).toMatch(/authored skill/i);
		expect(text).not.toContain("Created");
		// Nothing was written, so the managed skill can never surface.
		expect(await Bun.file(path.join(getManagedSkillsDir(), "demo", "SKILL.md")).exists()).toBe(false);
	});
});
