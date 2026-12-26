/**
 * Skill packages installed from a registry before Trailcam dropped it: they
 * still load, and can be listed and uninstalled offline.
 */
import {
	getGlobalSkillsInstallPaths,
	getProjectSkillsInstallPaths,
	getSkillStorePath,
	getSkillsInstallPaths,
	parseSkillId,
	readSkillsLock,
	readSkillsManifest,
	readStoredIntegrity,
	type SkillsInstallPaths,
	writeSkillsLock,
	writeSkillsManifest,
} from "./manifest";

/**
 * Remove packages from the manifest and lock. Returns removed ids. The unpacked copy stays: every
 * project shares it, and nothing can download it again.
 */
export async function uninstallSkillPackages(opts: {
	names: string[];
	global: boolean;
	cwd: string;
}): Promise<string[]> {
	const paths = await getSkillsInstallPaths(opts);
	const [manifest, lock] = await Promise.all([readSkillsManifest(paths.manifest), readSkillsLock(paths.lock)]);
	for (const id of opts.names) {
		if (!parseSkillId(id)) throw new Error(`Invalid skill name "${id}": expected @scope/name`);
		if (!Object.hasOwn(manifest.skills, id) && !Object.hasOwn(lock.skills, id)) {
			throw new Error(`${id} is not installed (${paths.manifest})`);
		}
	}
	for (const id of opts.names) {
		delete manifest.skills[id];
		delete lock.skills[id];
	}
	await writeSkillsManifest(paths.manifest, manifest);
	await writeSkillsLock(paths.lock, lock);
	return opts.names;
}

export interface InstalledSkillInfo {
	id: string;
	/** Manifest range; undefined for a lock entry without a manifest entry. */
	range?: string;
	/** Locked version; undefined when the manifest entry was never installed. */
	version?: string;
	scope: "project" | "user";
	/** Store dir present with the locked integrity. */
	stored: boolean;
}

/** Project (when `cwd` is inside one) and user-global installs. */
export async function listInstalledSkills(cwd: string): Promise<InstalledSkillInfo[]> {
	const sources: Array<{ scope: "project" | "user"; paths: SkillsInstallPaths }> = [];
	const project = await getProjectSkillsInstallPaths(cwd).catch(() => null);
	const global = getGlobalSkillsInstallPaths();
	if (project && project.lock !== global.lock) sources.push({ scope: "project", paths: project });
	sources.push({ scope: "user", paths: global });
	const out: InstalledSkillInfo[] = [];
	for (const { scope, paths } of sources) {
		const [manifest, lock] = await Promise.all([readSkillsManifest(paths.manifest), readSkillsLock(paths.lock)]);
		const ids = new Set([...Object.keys(manifest.skills), ...Object.keys(lock.skills)]);
		for (const id of [...ids].sort()) {
			const locked = lock.skills[id];
			const parsed = parseSkillId(id)!;
			const stored =
				locked !== undefined &&
				(await readStoredIntegrity(getSkillStorePath(parsed.scope, parsed.name, locked.version))) ===
					locked.integrity;
			out.push({ id, range: manifest.skills[id], version: locked?.version, scope, stored });
		}
	}
	return out;
}

export function formatInstalledSkills(skills: InstalledSkillInfo[]): string {
	if (skills.length === 0) return "No registry skills installed.";
	return skills
		.map(skill => {
			const notes = [skill.scope, skill.range ? `range ${skill.range}` : "not in manifest"];
			if (skill.version && !skill.stored) notes.push("missing from store");
			return `${skill.id} ${skill.version ?? "not installed"} (${notes.join(", ")})`;
		})
		.join("\n");
}
