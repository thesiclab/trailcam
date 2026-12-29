import * as fs from "node:fs";
import * as path from "node:path";
import { isEnoent, logger } from "@thesiclab/trailcam-utils";
import { errorMessage } from "@thesiclab/trailcam-utils/type-guards";
import { approvalStore } from "../trust-store";
import { approvedSettings, sameSettings } from "./approval";
import { hooksFilePath, parseUserHooks, type UserHooksFile } from "./file";

export interface HooksState {
	/**
	 * What is in force: the approved switches and settings of the shipped hooks, and the user's own hooks, each of which
	 * needs its own approval to run. None of those while hooks.yml is broken.
	 */
	file: UserHooksFile;
	/** hooks.yml as written. Undefined while it is broken. */
	source?: UserHooksFile;
	/** What is wrong with hooks.yml, naming the file and the line. */
	problem?: string;
}

const states = new Map<string, { stamp: string; state: HooksState }>();

function load(agentDir: string, last: HooksState | undefined): HooksState {
	const file = hooksFilePath(agentDir);
	const approved = approvedSettings(agentDir);
	try {
		let text = "";
		try {
			text = fs.readFileSync(file, "utf8");
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
		const source = parseUserHooks(file, text);
		if (!approved || sameSettings(approved, source.trailcam)) return { file: source, source };
		return { file: { ...source, trailcam: approved }, source };
	} catch (error) {
		const problem = errorMessage(error);
		logger.warn("hooks.yml is not usable", { problem });
		return { file: { version: 1, trailcam: approved ?? last?.file.trailcam ?? {}, hooks: [] }, problem };
	}
}

function stampOf(file: string): string {
	try {
		const { ino, size, mtimeMs, ctimeMs } = fs.statSync(file);
		return `${ino}:${size}:${mtimeMs}:${ctimeMs}`;
	} catch {
		// Missing, or reported by the read.
		return "";
	}
}

/** The hooks in force now. Reads hooks.yml and the approvals again only when they changed. */
export function currentHooks(agentDir: string): HooksState {
	const stamp = `${stampOf(hooksFilePath(agentDir))} ${stampOf(approvalStore())}`;
	const known = states.get(agentDir);
	if (known?.stamp === stamp) return known.state;
	const state = load(agentDir, known?.state);
	states.set(agentDir, { stamp, state });
	return state;
}

const recorded = new Map<string, number>();
/** An empty file per hook, whose time is when it last fired: started agents and other sessions share it. */
const firedFile = (agentDir: string, name: string) =>
	path.join(agentDir, "cache", "hooks-fired", encodeURIComponent(name));

export function recordFired(agentDir: string, name: string): void {
	const file = firedFile(agentDir, name);
	const now = Date.now();
	if (now - (recorded.get(file) ?? 0) < 1_000) return;
	recorded.set(file, now);
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, "");
	} catch (error) {
		logger.debug("Could not record that a hook fired", { name, error: errorMessage(error) });
	}
}

/** When a hook last fired, in milliseconds since 1970. */
export function lastFired(agentDir: string, name: string): number | undefined {
	return fs.statSync(firedFile(agentDir, name), { throwIfNoEntry: false })?.mtimeMs;
}
