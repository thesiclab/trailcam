import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { loadSkillshareSkills } from "@thesiclab/trailcam-coding-agent/discovery/skillshare";
import { listInstalledSkills, uninstallSkillPackages } from "@thesiclab/trailcam-coding-agent/skillshare/installed";
import {
	getProjectSkillsInstallPaths,
	getSkillStorePath,
	readSkillsLock,
	readSkillsManifest,
	type SkillsLock,
	STORE_INTEGRITY_FILE,
	writeSkillsLock,
	writeSkillsManifest,
} from "@thesiclab/trailcam-coding-agent/skillshare/manifest";
import { removeWithRetries } from "@thesiclab/trailcam-utils";
import { getAgentDir, setAgentDir } from "@thesiclab/trailcam-utils/dirs";

describe("skills manifest and lock", () => {
	let dir: string;
	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-skillshare-manifest-"));
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await removeWithRetries(dir);
	});

	it("rejects a temporary ceiling as a project root without identifying it as home", async () => {
		vi.spyOn(os, "tmpdir").mockReturnValue(dir);
		vi.spyOn(os, "homedir").mockReturnValue(path.join(dir, "home"));

		await expect(getProjectSkillsInstallPaths(dir)).rejects.toThrow(
			"This directory is not a project root; pass --global for the skills installed for your user.",
		);
	});

	it("round-trips entries with sorted keys", async () => {
		const manifestPath = path.join(dir, "skills.json");
		const lockPath = path.join(dir, "skills.lock.json");
		const lock: SkillsLock = {
			version: 1,
			skills: {
				"@zed/zz": { version: "1.0.0", integrity: "sha512-b", resolved: "/b" },
				"@abc/aa": { version: "2.0.0", integrity: "sha512-a", resolved: "/a" },
			},
		};
		await writeSkillsManifest(manifestPath, { skills: { "@zed/zz": "^1.0.0", "@abc/aa": "next" } });
		await writeSkillsLock(lockPath, lock);

		expect(await readSkillsManifest(manifestPath)).toEqual({ skills: { "@abc/aa": "next", "@zed/zz": "^1.0.0" } });
		expect(await readSkillsLock(lockPath)).toEqual(lock);
		expect(Object.keys(JSON.parse(await Bun.file(lockPath).text()).skills)).toEqual(["@abc/aa", "@zed/zz"]);
	});

	it("rejects unscoped ids and unknown lockfile versions", async () => {
		const manifestPath = path.join(dir, "skills.json");
		const lockPath = path.join(dir, "skills.lock.json");
		await Bun.write(manifestPath, JSON.stringify({ skills: { "pdf-tools": "^1.0.0" } }));
		await Bun.write(lockPath, JSON.stringify({ version: 2, skills: {} }));
		await expect(readSkillsManifest(manifestPath)).rejects.toThrow(/invalid skill id "pdf-tools"/);
		await expect(readSkillsLock(lockPath)).rejects.toThrow(lockPath);
	});
});

describe("installed packages", () => {
	const ID = "@alice/pdf-tools";
	let tempHome: string;
	let project: string;
	let originalAgentDir: string;

	beforeEach(async () => {
		originalAgentDir = getAgentDir();
		tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "omp-skillshare-installed-"));
		project = path.join(tempHome, "work", "proj");
		await fs.mkdir(path.join(project, ".git"), { recursive: true });
		vi.spyOn(os, "homedir").mockReturnValue(tempHome);
		setAgentDir(path.join(tempHome, ".omp", "agent"));
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		setAgentDir(originalAgentDir);
		await removeWithRetries(tempHome);
	});

	/** What an earlier install left behind in `dir`: manifest, lock, and the unpacked package. */
	async function installed(dir: string): Promise<string> {
		await writeSkillsManifest(path.join(dir, "skills.json"), { skills: { [ID]: "^1.0.0" } });
		await writeSkillsLock(path.join(dir, "skills.lock.json"), {
			version: 1,
			skills: { [ID]: { version: "1.0.0", integrity: "sha512-a", resolved: "/a" } },
		});
		const store = getSkillStorePath("alice", "pdf-tools", "1.0.0");
		await Bun.write(path.join(store, "SKILL.md"), "---\nname: pdf-tools\ndescription: PDF\n---\n");
		await Bun.write(path.join(store, STORE_INTEGRITY_FILE), "sha512-a\n");
		return store;
	}

	it("uninstall drops the manifest and lock entries of its scope and keeps the shared package", async () => {
		const projectDir = path.join(project, ".omp");
		await installed(projectDir);
		const store = await installed(getAgentDir());
		expect((await listInstalledSkills(project)).map(skill => [skill.id, skill.scope, skill.stored])).toEqual([
			[ID, "project", true],
			[ID, "user", true],
		]);

		expect(await uninstallSkillPackages({ names: [ID], global: false, cwd: project })).toEqual([ID]);
		expect((await readSkillsManifest(path.join(projectDir, "skills.json"))).skills).toEqual({});
		expect((await readSkillsLock(path.join(projectDir, "skills.lock.json"))).skills).toEqual({});
		expect(await Bun.file(path.join(store, "SKILL.md")).exists()).toBe(true);

		await uninstallSkillPackages({ names: [ID], global: true, cwd: project });
		expect(await listInstalledSkills(project)).toEqual([]);
		expect(await Bun.file(path.join(store, "SKILL.md")).exists()).toBe(true);
		await expect(uninstallSkillPackages({ names: [ID], global: true, cwd: project })).rejects.toThrow(
			/not installed/,
		);
	});

	it("uninstall in one project keeps the skill loading in another that pins the same package", async () => {
		const other = path.join(tempHome, "work", "other");
		await fs.mkdir(path.join(other, ".git"), { recursive: true });
		await installed(path.join(project, ".omp"));
		await installed(path.join(other, ".omp"));

		await uninstallSkillPackages({ names: [ID], global: false, cwd: project });

		const loaded = async (cwd: string) =>
			(await loadSkillshareSkills({ cwd, home: tempHome, repoRoot: cwd })).items.map(skill => skill.name);
		expect(await loaded(project)).toEqual([]);
		expect(await loaded(other)).toEqual(["pdf-tools"]);
	});
});
