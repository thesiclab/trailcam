import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { VcsGitRepo } from "@thesiclab/trailcam-natives";
import * as vcs from "@thesiclab/trailcam-natives/vcs";
import { getWorktreeDir, hashPath } from "@thesiclab/trailcam-utils";
import type { Settings } from "../config/settings";
import { cfgWorktreeClone } from "../task/settings";
import { resolveAvailableWorktreePath } from "../worktree/paths";
import { type ImprovePlan, outsidePlan } from "./plan";

/** A detached checkout of the repository, outside the user's own folder. */
interface Copy {
	path: string;
	repo: VcsGitRepo;
}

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
 * Two copies of the repository: agents edit in `work`, and Trailcam measures in `bench`, which only
 * ever receives commits. The branch exists only once a win is kept on it.
 */
export class ImproveWorkspace {
	#branch: string | undefined;

	private constructor(
		readonly base: string,
		readonly uncommitted: boolean,
		readonly work: Copy,
		readonly bench: Copy,
		readonly repository: VcsGitRepo,
		readonly branchName: string,
	) {}

	static async create(cwd: string, goal: string, settings: Settings): Promise<ImproveWorkspace> {
		const repository = vcs.git(cwd);
		if (!repository) throw new Error("/improve needs a Git repository.");
		const base = await repository.headSha();
		if (!base) throw new Error("/improve needs at least one commit to start from.");
		const uncommitted = await repository.isDirty();
		const slug =
			goal
				.toLowerCase()
				.replaceAll(/[^a-z0-9]+/g, "-")
				.slice(0, 40)
				.replaceAll(/^-+|-+$/g, "") || "run";
		const copies: Copy[] = [];
		try {
			for (const role of ["work", "bench"]) {
				const wanted = getWorktreeDir(`improve-${role}-${slug}-${hashPath(repository.primaryRoot())}`);
				const folder = await resolveAvailableWorktreePath(wanted, await repository.worktrees());
				await fs.mkdir(path.dirname(folder), { recursive: true });
				await repository.worktreeAdd(folder, base, { detach: true, clone: cfgWorktreeClone.get(settings) });
				copies.push({ path: await fs.realpath(folder), repo: vcs.requireGit(folder) });
			}
			let branch = `improve/${slug}`;
			for (let n = 2; await repository.refExists(`refs/heads/${branch}`); n++) branch = `improve/${slug}-${n}`;
			return new ImproveWorkspace(base, uncommitted, copies[0]!, copies[1]!, repository, branch);
		} catch (error) {
			for (const copy of copies) await repository.worktreeRemove(copy.path, true);
			throw error;
		}
	}

	/** The branch holding the kept wins; undefined while there are none. */
	get branch(): string | undefined {
		return this.#branch;
	}

	/** Puts a copy on `commit` and removes what an earlier run left in it, except ignored files. */
	async reset(copy: Copy, commit: string): Promise<void> {
		// On a branch, a hard reset would move that branch.
		if (await copy.repo.currentBranch()) throw new Error("the separate copy was switched to a branch");
		await copy.repo.reset("hard", commit);
		await copy.repo.clean({});
	}

	/** Commits what the agent left in the work copy, or says why it cannot count. */
	async commit(plan: ImprovePlan, base: string, summary: string): Promise<{ commit: string } | { problem: string }> {
		const { repo } = this.work;
		if (await repo.currentBranch()) throw new Error("the separate copy was switched to a branch");
		// The agent may have committed: fold that back into one change on top of `base`.
		await repo.reset("mixed", base);
		await repo.stageFiles([]);
		const changed = changedPaths(await repo.statusPorcelain({ untracked: "all", nulTerminated: true }));
		if (changed.length === 0) return { problem: "it changed nothing" };
		const outside = outsidePlan(plan, changed);
		if (outside.length > 0) return { problem: `it changed ${outside[0]}, which the plan does not allow` };
		// Nothing is published here, and the plan's check decides; the project's hooks may need tools the copy lacks.
		return { commit: await repo.commitCreate(summary, { noVerify: true }) };
	}

	async keep(commit: string): Promise<void> {
		await this.repository.createBranch(this.branchName, commit, this.#branch !== undefined);
		this.#branch = this.branchName;
	}

	async remove(): Promise<void> {
		for (const copy of [this.work, this.bench]) await this.repository.worktreeRemove(copy.path, true);
	}
}
