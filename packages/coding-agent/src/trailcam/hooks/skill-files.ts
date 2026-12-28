import * as fs from "node:fs";
import * as path from "node:path";
import { pathIsWithinLexical } from "@oh-my-pi/pi-utils/dirs";
import { getManagedSkillsDir } from "../../autolearn/managed-skills";
import { findScopedSettings } from "../../config/settings";
import { cfgDisabledExtensions, cfgSkills } from "../../extensibility/settings";
import { loadSkills } from "../../extensibility/skills";
import type { ExtensionContext } from "../../extensibility/extensions/types";
import { approvalCacheKeyForPath } from "../../tools/approval-cache";
import { type Target, targetPath, touched } from "./protected-files";

const hasSkill = (folder: string) => fs.existsSync(path.join(folder, "SKILL.md"));

/** The folders discovery looks for skills in when a session starts in `cwd`; `self` when one can be a skill itself. */
async function skillPlaces(cwd: string): Promise<{ dir: string; self: boolean }[]> {
	const settings = findScopedSettings();
	const places: { dir: string; self: boolean }[] = [];
	await loadSkills({
		...(settings && { ...cfgSkills.get(settings), disabledExtensions: cfgDisabledExtensions.get(settings) }),
		cwd,
		onSkillDir: (dir, self = false) => places.push({ dir: approvalCacheKeyForPath(dir), self }),
	});
	return places;
}

/** Finds the targets that change, move or delete the `.md` files of a skill, in any place Trailcam loads skills from. */
export async function skillTargets(targets: Target[], ctx: Pick<ExtensionContext, "cwd" | "skills">) {
	const isPage = (file: string) => /\.md$/i.test(file);
	const candidates = targets.filter(target => isPage(target.path) || target.removes || target.from || target.git);
	if (!candidates.length) return new Set<Target>();
	// Another repository's skills load for a session that starts there.
	const starts = candidates.flatMap(target =>
		[target.path, targetPath(target)].flatMap(
			file => /^(.*?)[\\/]\.[^\\/]+[\\/]skills(?:[\\/]|$)/.exec(file)?.[1] ?? [],
		),
	);
	const places = (await Promise.all([...new Set([ctx.cwd, ...starts])].map(skillPlaces))).flat();
	// A skill's folder can be a link.
	const folders = new Set(ctx.skills.map(skill => approvalCacheKeyForPath(path.dirname(skill.filePath))));
	for (const { dir, self } of places) {
		if (self && hasSkill(dir)) folders.add(dir);
		if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
		for (const entry of fs.readdirSync(dir)) {
			const folder = path.join(dir, entry);
			if (hasSkill(folder)) folders.add(approvalCacheKeyForPath(folder));
		}
	}
	const within = (file: string) => (folder: string) => pathIsWithinLexical(folder, file);
	const list = [...folders].map(folder => ({ path: path.join(folder, "SKILL.md") }));
	const isSkill = (target: Target) => {
		const file = targetPath(target);
		if (isPage(file) && [...folders].some(within(file))) return true;
		const inPlace = places.some(({ dir }) => within(file)(dir));
		// Folders and patterns. `git checkout .` in a repository that has skills is ordinary work.
		if ((target.removes || inPlace) && touched(list, target)?.endsWith("SKILL.md")) return true;
		// A new skill, written as a file or brought in as a folder.
		const folder =
			path.basename(file) === "SKILL.md" ? path.dirname(file) : target.from && hasSkill(target.from) && file;
		return !!folder && places.some(({ dir, self }) => path.dirname(folder) === dir || (self && folder === dir));
	};
	return new Set(candidates.filter(isSkill));
}

/** The skill file that a tool for managed skills writes or deletes. */
export function managedSkillTarget(tool: string, input: Record<string, unknown>): Target[] {
	const skill =
		tool === "manage_skill" ? input : tool === "learn" ? (input.skill as typeof input | undefined) : undefined;
	if (typeof skill?.name !== "string") return [];
	const file = path.join(getManagedSkillsDir(), skill.name.trim().toLowerCase(), "SKILL.md");
	return [{ path: file, own: true, removes: skill.action === "delete" }];
}
