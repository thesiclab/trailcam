import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getActiveProfile, pathIsWithinLexical } from "@thesiclab/trailcam-utils/dirs";
import { resolveClaudePaths } from "../../config/claude-paths";
import type { ImportWhere } from "../claude-import/plan";
import { digest, editConfig, group } from "../claude-import/store";
import { type Consent, EssenceProfile, storeIdentity } from "../essence/consent";
import { LearningQueue } from "../essence/learning-queue";

/** An Essence store the upgrade moved out of Claude Code's folder. */
export interface MovedStore {
	from: string;
	to: string;
	/** The old folder under its new name. */
	renamed: string;
	/** The store that was in the new place before. */
	replaced?: string;
	/** The files in the moved store, by path below it. */
	files: Record<string, string>;
}

export const essenceProfile = (where: ImportWhere): EssenceProfile =>
	new EssenceProfile(where.home, getActiveProfile(), where.cwd);
/** The store a profile uses, or used before Essence was turned off. */
export const storeOf = (consent: Consent | undefined): string | undefined =>
	consent?.mode === "off" ? consent.last?.path : consent?.path;

/** The store in use, when it is inside Claude Code's folder. */
export async function storeInClaude(where: ImportWhere): Promise<string | undefined> {
	const store = storeOf(essenceProfile(where).readForManagement());
	if (!store) return;
	const [real, claude] = await Promise.all(
		[store, resolveClaudePaths(where.home, where.env).configDir].map(dir => fs.realpath(dir).catch(() => undefined)),
	);
	return real && claude && real !== claude && pathIsWithinLexical(claude, real) ? store : undefined;
}

/** Every file below `dir` with its digest, and every folder. A link or special file stops the move. */
async function contents(dir: string): Promise<{ files: Record<string, string>; folders: string[] }> {
	const files: Record<string, string> = {};
	const folders: string[] = [];
	async function walk(below: string): Promise<void> {
		for (const entry of (await fs.readdir(path.join(dir, below), { withFileTypes: true })).sort((a, b) =>
			a.name < b.name ? -1 : 1,
		)) {
			const relative = path.join(below, entry.name);
			if (entry.isDirectory()) {
				folders.push(relative);
				await walk(relative);
			} else if (entry.isFile()) files[relative] = digest(await fs.readFile(path.join(dir, relative)));
			else throw new Error(`${path.join(dir, relative)} is a link or special file, so the store was not moved`);
		}
	}
	await walk("");
	return { files, folders };
}

async function freeName(wanted: string): Promise<string> {
	let name = wanted;
	for (let n = 2; await fs.lstat(name).catch(() => undefined); n++) name = `${wanted}-${n}`;
	return name;
}
const today = () => new Date().toISOString().slice(0, 10);

/** How many learning ranges still wait. Changing the store cancels them. */
export function waitingRanges(profile: EssenceProfile): number {
	const saved = profile.readForManagement();
	if (saved?.mode !== "fresh" || !saved.learning) return 0;
	return new LearningQueue(path.dirname(profile.file), profile.learningKey())
		.counts(saved.learning.revision)
		.filter(({ state }) => ["ready", "attempted", "failed", "quarantined"].includes(state))
		.reduce((sum, { count }) => sum + count, 0);
}

function boundTo(saved: Consent, store: string, identity: string): Consent {
	if (saved.mode === "off") return saved.last ? { mode: "off", last: { ...saved.last, path: store } } : saved;
	if (saved.mode === "read-only") return { ...saved, path: store };
	const { learning } = saved;
	return {
		...saved,
		path: store,
		learning: learning && { ...learning, revision: crypto.randomUUID(), storeId: identity },
	};
}

/** Copy the store, compare every file, switch to the copy, then rename the old folder. The two are never merged. */
export async function moveStore(where: ImportWhere, from: string): Promise<MovedStore> {
	const profile = essenceProfile(where);
	const before = profile.readForManagement();
	if (!before || storeOf(before) !== from) throw new Error("The Essence store changed. Try again");
	const to = profile.freshPath;
	const staged = path.join(path.dirname(to), `essence-moving-${crypto.randomUUID()}`);
	let replaced: string | undefined;
	let published = false;
	let renamed = "";
	let moved = false;
	const { files, folders } = await contents(from);
	try {
		await fs.mkdir(staged, { mode: 0o700 });
		for (const folder of folders) await fs.mkdir(path.join(staged, folder), { mode: 0o700 });
		for (const file of Object.keys(files)) {
			const [source, target] = [path.join(from, file), path.join(staged, file)];
			await fs.copyFile(source, target, fs.constants.COPYFILE_EXCL);
			const { mode, atime, mtime } = await fs.stat(source);
			await fs.chmod(target, mode & 0o755);
			await fs.utimes(target, atime, mtime);
		}
		const identity = storeIdentity(staged);
		await profile.save(before, boundTo(before, to, identity), async () => {
			const [old, copy] = [await contents(from), await contents(staged)];
			if (!Bun.deepEquals(old.files, files) || !Bun.deepEquals(copy, old))
				throw new Error("The store changed while it was copied. Close other sessions and try again");
			if (await fs.lstat(to).catch(() => undefined)) {
				const aside = await freeName(`${to}-backup-${today()}`);
				await fs.rename(to, aside);
				replaced = aside;
			}
			await fs.rename(staged, to);
			published = true;
			renamed = await freeName(path.join(path.dirname(from), `essence-moved-${today()}`));
			await fs.rename(from, renamed);
			moved = true;
			return identity;
		});
	} catch (error) {
		// Back to how it was.
		if (moved) await fs.rename(renamed, from);
		if (published) await fs.rename(to, staged);
		if (replaced) await fs.rename(replaced, to);
		await fs.rm(staged, { recursive: true, force: true });
		throw error;
	}
	return { from, to, renamed, replaced, files };
}

/** Files of the store that `essence.reread` names follow it. */
export async function moveReread(agentDir: string, { from, to }: MovedStore): Promise<void> {
	await editConfig(agentDir, config => {
		const essence = group(config, ["essence"]);
		if (!Array.isArray(essence.reread)) return;
		essence.reread = essence.reread.map(file =>
			typeof file === "string" && pathIsWithinLexical(from, file) ? path.join(to, path.relative(from, file)) : file,
		);
	});
}

/** Whether the store changed since the move. */
export async function storeChanged(moved: MovedStore): Promise<boolean> {
	return !Bun.deepEquals((await contents(moved.to)).files, moved.files);
}

/** Refuse a record that names other folders than a move out of Claude Code's folder makes. */
export async function checkMoved(where: ImportWhere, { from, to, renamed, replaced }: MovedStore): Promise<void> {
	const [parent, claude] = await Promise.all(
		[path.dirname(from), resolveClaudePaths(where.home, where.env).configDir].map(dir =>
			fs.realpath(dir).catch(() => undefined),
		),
	);
	const isFolder = async (dir: string) => (await fs.lstat(dir).catch(() => undefined))?.isDirectory() === true;
	/** `prefix`, the date, and the number `freeName` may add. */
	const named = (dir: string, beside: string, prefix: string) =>
		path.resolve(dir) === dir &&
		path.dirname(dir) === path.dirname(beside) &&
		path.basename(dir).startsWith(prefix) &&
		/^\d{4}-\d\d-\d\d(?:-\d+)?$/.test(path.basename(dir).slice(prefix.length));
	const wrong =
		to !== essenceProfile(where).freshPath
			? to
			: path.resolve(from) !== from || !parent || !claude || !pathIsWithinLexical(claude, parent)
				? from
				: !named(renamed, from, "essence-moved-") || !(await isFolder(renamed))
					? renamed
					: replaced !== undefined &&
						  (!named(replaced, to, `${path.basename(to)}-backup-`) || !(await isFolder(replaced)))
						? replaced
						: undefined;
	if (wrong !== undefined)
		throw new Error(`The record of the upgrade names ${wrong}, which is not part of the upgrade`);
}

/**
 * Use the old store again, with the Essence choices as they are now. The one in the new place is renamed and kept, with
 * what was written to it since.
 */
export async function undoMove(where: ImportWhere, { from, to, renamed, replaced }: MovedStore): Promise<string> {
	const profile = essenceProfile(where);
	if (await fs.lstat(from).catch(() => undefined))
		throw new Error(`${from} exists again, so the store was not moved back`);
	const now = profile.readForManagement();
	if (!now || storeOf(now) !== to) throw new Error("Essence uses another store now, so the store was not moved back");
	const kept = await freeName(`${to}-undone-${today()}`);
	const done: [from: string, to: string][] = [];
	const rename = async (source: string, target: string) => {
		await fs.rename(source, target);
		done.push([source, target]);
	};
	try {
		await rename(renamed, from);
		const identity = now.mode === "off" ? undefined : storeIdentity(from);
		await profile.save(now, boundTo(now, from, identity ?? ""), async () => {
			await rename(to, kept);
			if (replaced) await rename(replaced, to);
			return identity;
		});
	} catch (error) {
		for (const [source, target] of done.reverse()) await fs.rename(target, source);
		throw error;
	}
	return kept;
}
