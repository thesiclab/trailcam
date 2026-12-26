/**
 * Skill packages installed from a registry before Trailcam dropped it: they
 * still load, and can be listed and uninstalled offline.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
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
	type SkillsLock,
	writeSkillsLock,
	writeSkillsManifest,
} from "./manifest";

/**
 * Remove store dirs this operation stopped referencing, unless the global or
 * current project lock still uses them.
 */
async function pruneReleased(
	released: ReadonlyArray<{ id: string; version: string }>,
	cwd: string,
	current: SkillsLock,
	currentPaths: SkillsInstallPaths,
): Promise<void> {
	if (released.length === 0) return;
	// The lock just written plus the other scope's lock (global ↔ project).
	const globalPaths = getGlobalSkillsInstallPaths();
	const otherLockPath =
		globalPaths.lock !== currentPaths.lock
			? globalPaths.lock
			: (await getProjectSkillsInstallPaths(cwd).catch(() => null))?.lock;
	const locks: SkillsLock[] = [current];
	if (otherLockPath && otherLockPath !== currentPaths.lock) locks.push(await readSkillsLock(otherLockPath));
	const referenced = new Set<string>();
	for (const lock of locks) {
		for (const id in lock.skills) referenced.add(`${id}@${lock.skills[id]!.version}`);
	}
	for (const { id, version } of released) {
		if (referenced.has(`${id}@${version}`)) continue;
		const parsed = parseSkillId(id);
		if (!parsed) continue;
		const dir = getSkillStorePath(parsed.scope, parsed.name, version);
		await fs.rm(dir, { recursive: true, force: true });
		// Drop now-empty `name/` and `@scope/` dirs; ENOTEMPTY means siblings remain.
		for (const emptyCandidate of [path.dirname(dir), path.dirname(path.dirname(dir))]) {
			try {
				await fs.rmdir(emptyCandidate);
			} catch {
				break;
			}
		}
	}
}

/** Remove packages from the manifest and lock, pruning their store dirs. Returns removed ids. */
export async function uninstallSkillPackages(opts: {
	names: string[];
	global: boolean;
	cwd: string;
}): Promise<string[]> {
	const paths = await getSkillsInstallPaths(opts);
	const [manifest, lock] = await Promise.all([readSkillsManifest(paths.manifest), readSkillsLock(paths.lock)]);
	const released: Array<{ id: string; version: string }> = [];
	for (const id of opts.names) {
		if (!parseSkillId(id)) throw new Error(`Invalid skill name "${id}": expected @scope/name`);
		if (!Object.hasOwn(manifest.skills, id) && !Object.hasOwn(lock.skills, id)) {
			throw new Error(`${id} is not installed (${paths.manifest})`);
		}
	}
	for (const id of opts.names) {
		const locked = lock.skills[id];
		if (locked) released.push({ id, version: locked.version });
		delete manifest.skills[id];
		delete lock.skills[id];
	}
	await writeSkillsManifest(paths.manifest, manifest);
	await writeSkillsLock(paths.lock, lock);
	await pruneReleased(released, opts.cwd, lock, paths);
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
