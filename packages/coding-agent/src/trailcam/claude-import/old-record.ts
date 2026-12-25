import * as path from "node:path";
import { isRecord } from "@oh-my-pi/pi-utils";
import { type Decision, sourceJson } from "./store";

/** What a 2.x import approved for one level: references into Claude Code's folder, never copies. */
export interface OldScope {
	assets: { kind: "context" | "command" | "agent" | "skill" | "memory"; file: string; name: string; hash?: string }[];
	hooks: {
		file: string;
		hooks: { event: string; group: number; index: number; hash: string }[];
		env: [name: string, launchName: string, directoryHash?: string][];
	}[];
	servers: { file: string; name: string; local: boolean; hash: string }[];
	approval: Record<string, Decision>;
	withhold: string[];
	restricted: string[];
	model?: string;
	disableHooks?: boolean;
}
export interface OldRecord {
	version: 1;
	user?: OldScope;
	/** By absolute project folder. */
	projects: Record<string, OldScope>;
}

export const oldRecordFile = (agentDir: string): string => path.join(agentDir, "claude-code-import.json");

/** The record a 2.x import left behind. Only the upgrade reads it; undefined when there is none. */
export async function readOldRecord(agentDir: string): Promise<OldRecord | undefined> {
	const file = oldRecordFile(agentDir);
	const data = await sourceJson(file);
	if (!data) return;
	if (data.version !== 1 || !isRecord(data.projects)) throw new Error(`Not a Claude Code import record: ${file}`);
	return data as unknown as OldRecord;
}
