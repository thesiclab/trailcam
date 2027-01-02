import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { VcsGitRepo } from "@thesiclab/trailcam-natives";
import * as vcs from "@thesiclab/trailcam-natives/vcs";
import { getWorktreeDir, hashPath, logger } from "@thesiclab/trailcam-utils";
import { resolveAvailableWorktreePath } from "../worktree/paths";
import { type ImprovePlan, outsidePlan } from "./plan";

/** Agents edit in `work`; Trailcam measures in `bench`. */
type Role = "work" | "bench";

/** Paths in NUL-separated porcelain status; a renamed file counts as both its old and its new path. */
function changedPaths(status: string): string[] {
	const entries = status.split("\0");
	const paths: string[] = [];
	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i]!;
		if (entry.length < 4) continue;
		paths.push(entry.slice(3));
		if (entry[0] === "R" || entry[0] === "C") paths.push(entries[++i]!);
	}
	return paths;
}

/**
 * Separate copies of the repository for one run. Every try and every measured commit gets a new one, so
 * nothing an earlier one left behind can decide a result. The branch exists only once a win is kept on it.
 */
export class ImproveWorkspace {
	readonly #copies = new Map<Role, string>();
	readonly #left: string[] = [];
	#branch: { name: string; tip: string } | undefined;

	private constructor(
		readonly base: string,
		readonly uncommitted: boolean,
		readonly repository: VcsGitRepo,
		readonly slug: string,
	) {}

	static async create(cwd: string, goal: string): Promise<ImproveWorkspace> {
		const repository = vcs.git(cwd);
		if (!repository) throw new Error("/improve needs a Git repository.");
		const base = await repository.headSha();
		if (!base) throw new Error("/improve needs at least one commit to start from.");
		if ((await repository.submodulePaths()).length > 0) {
			throw new Error("/improve does not work in a repository with submodules yet.");
		}
		const slug =
			goal
				.toLowerCase()
				.replaceAll(/[^a-z0-9]+/g, "-")
				.slice(0, 40)
				.replaceAll(/^-+|-+$/g, "") || "run";
		return new ImproveWorkspace(base, await repository.isDirty(), repository, slug);
	}

	/** The branch holding the kept wins and its last commit; undefined while there are none. */
	get branch(): { readonly name: string; readonly tip: string } | undefined {
		return this.#branch;
	}

	/** Every file in the starting commit. */
	async files(): Promise<string[]> {
		return (await this.repository.lsTree(this.base, [])).map(entry => entry.path);
	}

	/** Replaces the copy for `role` with a new one on `commit`; returns its folder. */
	async open(role: Role, commit: string): Promise<string> {
		await this.#drop(role);
		const wanted = getWorktreeDir(`improve-${role}-${this.slug}-${hashPath(this.repository.primaryRoot())}`);
		const folder = await resolveAvailableWorktreePath(wanted, await this.repository.worktrees());
		await fs.mkdir(path.dirname(folder), { recursive: true });
		// Not cloned from the checkout: that would bring its ignored files along, such as `.env` or an old build.
		await this.repository.worktreeAdd(folder, commit, { detach: true, clone: false });
		this.#copies.set(role, folder);
		// Its own branches, stashes and settings: an agent's Git commands must not reach the user's.
		await vcs.detachGitDir(folder, this.repository.info().commonDir);
		return fs.realpath(folder);
	}

	/** Commits what the agent left in `folder` as one change on `base`, or says why it cannot count. */
	async commit(
		folder: string,
		plan: ImprovePlan,
		base: string,
		summary: string,
	): Promise<{ commit: string } | { problem: string }> {
		const repo = vcs.requireGit(folder);
		await repo.reset("mixed", base);
		await repo.stageFiles([]);
		const changed = changedPaths(await repo.statusPorcelain({ untracked: "all", nulTerminated: true }));
		if (changed.length === 0) return { problem: "it changed nothing" };
		const outside = outsidePlan(plan, changed);
		if (outside.length > 0) return { problem: `it changed ${outside[0]}, which the plan does not allow` };
		for (const file of changed) {
			const stat = await fs.lstat(path.join(folder, file)).catch(() => undefined);
			if (stat && !stat.isFile()) return { problem: `it turned ${file} into a link or a folder` };
		}
		// Nothing is published here, and the plan's check decides; the project's hooks may need tools the copy lacks.
		const commit = await repo.commitCreate(summary, { noVerify: true });
		await vcs.copyGitObjects(folder, this.repository.info().repoRoot);
		return { commit };
	}

	/** Puts a verified win on the branch, or on a new one when somebody else uses or moved it. */
	async keep(commit: string): Promise<void> {
		const { repository } = this;
		const branch = this.#branch;
		if (branch && (await repository.resolveRef(`refs/heads/${branch.name}`)) === branch.tip) {
			try {
				await repository.createBranch(branch.name, commit, true);
				branch.tip = commit;
				return;
			} catch (error) {
				logger.debug("/improve could not move its branch", { branch: branch.name, error: String(error) });
			}
		}
		let name = `improve-${this.slug}`;
		for (let n = 2; await repository.refExists(`refs/heads/${name}`); n++) name = `improve-${this.slug}-${n}`;
		await repository.createBranch(name, commit, false);
		this.#branch = { name, tip: commit };
	}

	/** Removes the copies; returns the folders that could not be removed. */
	async remove(): Promise<readonly string[]> {
		for (const role of ["work", "bench"] as const) await this.#drop(role);
		return this.#left;
	}

	async #drop(role: Role): Promise<void> {
		const folder = this.#copies.get(role);
		if (!folder) return;
		this.#copies.delete(role);
		try {
			await fs.rm(folder, { recursive: true, force: true });
		} catch (error) {
			logger.warn("/improve could not remove its copy", { folder, error: String(error) });
			this.#left.push(folder);
		}
	}
}
