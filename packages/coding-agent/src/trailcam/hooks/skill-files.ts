import * as fs from "node:fs";
import * as path from "node:path";
import { astEdit } from "@thesiclab/trailcam-natives";
import { pathIsWithinLexical } from "@thesiclab/trailcam-utils/dirs";
import { getManagedSkillsDir } from "../../autolearn/managed-skills";
import { findScopedSettings } from "../../config/settings";
import { cfgDisabledExtensions, cfgSkills } from "../../extensibility/settings";
import { loadSkills } from "../../extensibility/skills";
import type { ExtensionContext } from "../../extensibility/extensions/types";
import { approvalCacheKeyForPath } from "../../tools/approval-cache";
import { type Target, targetPath, touched, wildcard } from "./protected-files";

const hasSkill = (folder: string) => fs.existsSync(path.join(folder, "SKILL.md"));
const isPage = (file: string) => /\.md$/i.test(file);
const isHidden = (relative: string) => /(?:^|[\\/{,])\.[^\\/]/.test(relative);
const isFolder = (file: string) => !!fs.statSync(file, { throwIfNoEntry: false })?.isDirectory();

/** The `.md` files in a folder and below it. */
const pagesIn = (folder: string) =>
	isFolder(folder)
		? fs
				.readdirSync(folder, { recursive: true, encoding: "utf8" })
				.filter(isPage)
				.map(file => path.join(folder, file))
		: [];

/** The `.md` files in a folder that an `ast_edit` changes. */
async function rewrittenPages(folder: string, rewrites: Record<string, string>): Promise<string[]> {
	if (!isFolder(folder)) return [];
	try {
		const { fileChanges } = await astEdit({ rewrites, path: folder, dryRun: true, failOnParseError: false });
		return fileChanges.map(change => path.resolve(folder, change.path)).filter(isPage);
	} catch {
		// What cannot be tried can change each of them.
		return pagesIn(folder);
	}
}

/** The `.md` files that copying or moving `from` to `to` puts in or below one of the `spots`. */
function copiedPages(from: string, to: string, spots: string[]): string[] {
	if (wildcard.test(from)) {
		const found = fs.globSync(from);
		if (found.length) {
			const target = (file: string) => (wildcard.test(to) ? path.join(path.dirname(to), path.basename(file)) : to);
			return found.flatMap(file => copiedPages(file, target(file), spots));
		}
	}
	if (spots.some(spot => pathIsWithinLexical(spot, to))) {
		// The same command can make the folder first, so what is in it is not known yet.
		if (!fs.existsSync(from)) return path.extname(to) ? [] : [path.join(to, "SKILL.md")];
		if (!isFolder(from)) return [to];
		return pagesIn(from).map(file => path.join(to, path.relative(from, file)));
	}
	return spots
		.filter(spot => pathIsWithinLexical(to, spot))
		.flatMap(spot => {
			const source = path.join(from, path.relative(to, spot));
			return pagesIn(source).map(file => path.join(spot, path.relative(source, file)));
		});
}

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
	const candidates = targets.filter(
		target => isPage(target.path) || target.removes || target.from || target.deep || wildcard.test(target.path),
	);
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
		if (!isFolder(dir)) continue;
		for (const entry of fs.readdirSync(dir)) {
			const folder = path.join(dir, entry);
			if (hasSkill(folder)) folders.add(folder).add(approvalCacheKeyForPath(folder));
		}
	}
	const spots = [...places.map(({ dir }) => dir), ...folders];
	/** Whether a file is a skill's, or makes a new skill. */
	const belongs = (file: string) => {
		if (!isPage(file)) return false;
		if ([...folders].some(folder => pathIsWithinLexical(folder, file))) return true;
		const folder = path.dirname(file);
		return (
			path.basename(file) === "SKILL.md" &&
			places.some(({ dir, self }) => path.dirname(folder) === dir || (self && folder === dir))
		);
	};
	const isSkill = async (target: Target) => {
		const file = targetPath(target);
		if (belongs(file) && !target.rewrites) return true;
		if (target.from) return copiedPages(target.from, file, spots).some(belongs);
		// `git checkout .` in a repository that has skills is ordinary work.
		if (target.git && !places.some(({ dir }) => pathIsWithinLexical(dir, file))) return false;
		const at = file.search(wildcard);
		const base = at === -1 ? file : path.dirname(`${file.slice(0, at)}x`);
		const near = [...folders].filter(
			folder => pathIsWithinLexical(base, folder) || pathIsWithinLexical(folder, base),
		);
		const { rewrites } = target;
		if (rewrites) {
			const pages = await Promise.all(near.map(folder => rewrittenPages(folder, rewrites)));
			return pages.flat().some(page => touched([{ path: page }], target) !== undefined);
		}
		// A wildcard does not go into hidden folders by itself; removing a folder takes all of it.
		const takesHidden = (target.removes && at === -1) || isHidden(path.relative(base, file));
		return near
			.flatMap(pagesIn)
			.some(
				page =>
					(takesHidden || !isHidden(path.relative(base, page))) && touched([{ path: page }], target) !== undefined,
			);
	};
	const found = await Promise.all(candidates.map(isSkill));
	return new Set(candidates.filter((_, index) => found[index]));
}

/** The skill file that a tool for managed skills writes or deletes. */
export function managedSkillTarget(tool: string, input: Record<string, unknown>): Target[] {
	const skill =
		tool === "manage_skill" ? input : tool === "learn" ? (input.skill as typeof input | undefined) : undefined;
	if (typeof skill?.name !== "string") return [];
	const file = path.join(getManagedSkillsDir(), skill.name.trim().toLowerCase(), "SKILL.md");
	return [{ path: file, own: true, removes: skill.action === "delete" }];
}
