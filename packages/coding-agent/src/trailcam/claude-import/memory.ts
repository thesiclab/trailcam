import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import type { ContextFile } from "../../capability/context-file";
import { readFile } from "../../capability/fs";
import type { LoadContext, LoadResult } from "../../capability/types";
import { createSourceMeta } from "../../discovery/helpers";
import { type ImportRecord, readRecord } from "./store";

/** Claude Code's name for a project folder. */
export const claudeName = (folder: string): string => folder.replace(/[^a-zA-Z0-9]/g, "-");

/** The folder whose memory a session in `cwd` has: the main checkout of its repository, else `cwd`. */
export function memoryProject(cwd: string): string {
	const info = vcs.gitInfo(cwd);
	return info && path.basename(info.commonDir) === ".git" ? path.dirname(info.commonDir) : (info?.repoRoot ?? cwd);
}

function indexFor({ memory }: ImportRecord, agentDir: string, cwd: string): string | undefined {
	if (!Object.keys(memory).length) return;
	const project = memoryProject(path.resolve(cwd));
	// 3.0.0 and 3.0.1 saved Claude Code's name for the project.
	const folder = memory[project] ?? memory[claudeName(project)];
	return folder === undefined ? undefined : path.join(agentDir, folder, "MEMORY.md");
}

/** The index of the memory that was imported from this project, as a context file. */
export async function importedMemory(ctx: LoadContext): Promise<LoadResult<ContextFile>> {
	const agentDir = ctx.agentDir ?? getAgentDir();
	const file = indexFor(await readRecord(agentDir), agentDir, ctx.cwd);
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

/** Files that `essence.reread` must leave out: they are context files, or belong to another project. */
export async function notReread(agentDir: string, cwd: string): Promise<Set<string>> {
	const record = await readRecord(agentDir);
	const index = indexFor(record, agentDir, cwd);
	return new Set(index ? [...record.reread, index] : record.reread);
}
