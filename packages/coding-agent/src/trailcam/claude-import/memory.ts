import * as path from "node:path";
import * as vcs from "@thesiclab/trailcam-natives/vcs";
import { getAgentDir } from "@thesiclab/trailcam-utils";
import type { ContextFile } from "../../capability/context-file";
import { readFile } from "../../capability/fs";
import type { LoadContext, LoadResult } from "../../capability/types";
import { createSourceMeta } from "../../discovery/helpers";
import { readUpgrade } from "../upgrade/backup";
import { oldRecordFile, readOldRecord } from "./old-record";
import { type ImportRecord, readRecord } from "./store";

/** Claude Code's name for a project folder. */
export const claudeName = (folder: string): string => folder.replace(/[^a-zA-Z0-9]/g, "-");

/** The folder whose memory a session in `cwd` has: the main checkout of its repository, else `cwd`. */
export function memoryProject(cwd: string): string {
	const info = vcs.gitInfo(cwd);
	return info && path.basename(info.commonDir) === ".git" ? path.dirname(info.commonDir) : (info?.repoRoot ?? cwd);
}

/** The memory folders 2.x used, by Claude Code's name, with their project. The upgrade's backup has them. */
async function foldersIn2x(agentDir: string): Promise<{ name: string; project: string }[]> {
	try {
		const upgrade = await readUpgrade(agentDir);
		const saved = upgrade?.files.find(({ file }) => file === oldRecordFile(agentDir))?.saved;
		if (!upgrade || !saved) return [];
		const old = await readOldRecord(agentDir, path.join(upgrade.folder, saved));
		return Object.entries(old?.projects ?? {}).flatMap(([project, { assets }]) =>
			assets
				.filter(({ kind }) => kind === "memory")
				.map(({ file }) => ({ name: claudeName(path.dirname(file)), project })),
		);
	} catch {
		return [];
	}
}

async function indexFor({ memory }: ImportRecord, agentDir: string, cwd: string): Promise<string | undefined> {
	if (!Object.keys(memory).length) return;
	const project = memoryProject(path.resolve(cwd));
	// 3.0.0 and 3.0.1 saved Claude Code's name for the project, or for a memory folder the user chose.
	let folder = memory[project] ?? memory[claudeName(project)];
	if (folder === undefined) {
		const chosen = (await foldersIn2x(agentDir)).find(
			old => Object.hasOwn(memory, old.name) && memoryProject(old.project) === project,
		);
		if (chosen) folder = memory[chosen.name];
	}
	return folder === undefined ? undefined : path.join(agentDir, folder, "MEMORY.md");
}

/** The index of the memory that was imported from this project, as a context file. */
export async function importedMemory(ctx: LoadContext): Promise<LoadResult<ContextFile>> {
	const agentDir = ctx.agentDir ?? getAgentDir();
	const file = await indexFor(await readRecord(agentDir), agentDir, ctx.cwd);
	const content = file && (await readFile(file));
	if (!content) return { items: [] };
	return {
		items: [
			{
				path: file,
				content: Buffer.from(content)
					.toString("utf8", 0, 25 * 1024)
					.split("\n", 200)
					.join("\n"),
				additive: true,
				level: "project",
				_source: createSourceMeta("claude-import", file, "project"),
			},
		],
	};
}

/**
 * Files that `essence.reread` must leave out: they are context files, or may belong to another project. A memory folder
 * the user chose is for every project, so its index stays; only the record of 2.x tells which folders those are.
 */
export async function notReread(agentDir: string, cwd: string): Promise<Set<string>> {
	const record = await readRecord(agentDir);
	const skip = new Set(record.reread);
	const index = await indexFor(record, agentDir, cwd);
	for (const { name } of await foldersIn2x(agentDir))
		if (Object.hasOwn(record.memory, name)) skip.delete(path.join(agentDir, record.memory[name], "MEMORY.md"));
	if (index) skip.add(index);
	return skip;
}
