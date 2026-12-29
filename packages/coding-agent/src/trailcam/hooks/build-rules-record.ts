import * as fs from "node:fs";
import * as path from "node:path";
import { isEnoent } from "@thesiclab/trailcam-utils";
import { withFileLockSync } from "@thesiclab/trailcam-utils/file-lock";
import { writeFileAtomicallySync } from "../../utils/atomic-file";

/** What Trailcam remembers of one branch. */
interface BranchRecord {
	/** Ids of the agents that edited it. */
	editors: string[];
	/** Whether an edit or commit touched more than documentation. */
	code: boolean;
	/** When each session last edited it, by session file, in milliseconds since 1970. */
	sessions: Record<string, number>;
	/** Reviewers still at work, by session file: the agent's id. */
	reading: Record<string, string>;
	/** Ids of the reviewers that finished. */
	reviewers: string[];
	/** The last change of this record, in milliseconds since 1970. */
	at: number;
}
/** By repository and branch, see {@link branchKey}. */
export type BranchRecords = Record<string, BranchRecord>;

const keepMs = 90 * 24 * 60 * 60 * 1000;

export const recordFile = (agentDir: string) => path.join(agentDir, "build-rules.json");
export const branchKey = (repo: string, branch: string) => `${repo}#${branch}`;

export function readRecords(agentDir: string): BranchRecords {
	try {
		return JSON.parse(fs.readFileSync(recordFile(agentDir), "utf8"));
	} catch (error) {
		if (isEnoent(error)) return {};
		throw error;
	}
}

/** Change the file under a lock that other sessions and threads wait for. `change` says whether it changed anything. */
function update(agentDir: string, change: (records: BranchRecords) => boolean): void {
	fs.mkdirSync(agentDir, { recursive: true });
	const file = recordFile(agentDir);
	withFileLockSync(file, () => {
		const records = readRecords(agentDir);
		if (!change(records)) return;
		const oldest = Date.now() - keepMs;
		for (const [key, { at }] of Object.entries(records)) if (at < oldest) delete records[key];
		writeFileAtomicallySync(file, `${JSON.stringify(records, null, "\t")}\n`);
	});
}

function branch(records: BranchRecords, key: string): BranchRecord {
	const record = (records[key] ??= { editors: [], code: false, sessions: {}, reading: {}, reviewers: [], at: 0 });
	record.at = Date.now();
	return record;
}

export function recordEdit(agentDir: string, key: string, agent: string, session: string, code: boolean): void {
	update(agentDir, records => {
		const record = branch(records, key);
		if (!record.editors.includes(agent)) record.editors.push(agent);
		record.code ||= code;
		record.sessions[session] = record.at;
		return true;
	});
}

export function recordReading(agentDir: string, key: string, agent: string, session: string): void {
	update(agentDir, records => {
		branch(records, key).reading[session] = agent;
		return true;
	});
}

/** A reviewer's run ended: what it read counts as reviewed when the run completed. */
export function recordReviewEnd(agentDir: string, agent: string, session: string, completed: boolean): void {
	update(agentDir, records => {
		let changed = false;
		for (const record of Object.values(records)) {
			if (record.reading[session] !== agent) continue;
			changed = true;
			delete record.reading[session];
			if (completed && !record.reviewers.includes(agent)) record.reviewers.push(agent);
			record.at = Date.now();
		}
		return changed;
	});
}

/** Whether `key` still needs a review by an agent that did not edit it. */
export function needsReview({ code, editors, reviewers }: BranchRecord): boolean {
	return code && !reviewers.some(agent => !editors.includes(agent));
}
