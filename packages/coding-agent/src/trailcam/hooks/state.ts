import * as fs from "node:fs";
import * as path from "node:path";
import { isEnoent, logger } from "@oh-my-pi/pi-utils";
import { errorMessage } from "@oh-my-pi/pi-utils/type-guards";
import { writeFileAtomicallySync } from "../../utils/atomic-file";
import { hooksFilePath, parseUserHooks, type UserHooksFile } from "./file";

export interface HooksState {
	/** While hooks.yml is broken: the last good switches and settings, and none of the user's own hooks. */
	file: UserHooksFile;
	/** What is wrong with hooks.yml, naming the file and the line. */
	problem?: string;
}

const states = new Map<string, { stamp: string; state: HooksState }>();

function readText(file: string): string {
	try {
		return fs.readFileSync(file, "utf8");
	} catch (error) {
		if (isEnoent(error)) return "";
		throw error;
	}
}

function load(agentDir: string): HooksState {
	const file = hooksFilePath(agentDir);
	const copy = path.join(agentDir, "hooks.last-good.yml");
	try {
		const source = readText(file);
		const state = { file: parseUserHooks(file, source) };
		try {
			if (readText(copy) !== source) writeFileAtomicallySync(copy, source);
		} catch (error) {
			logger.warn("Could not save the last good hooks.yml", { copy, error: errorMessage(error) });
		}
		return state;
	} catch (error) {
		const problem = errorMessage(error);
		logger.warn("hooks.yml is not usable", { problem });
		let trailcam: Record<string, unknown> = {};
		try {
			trailcam = parseUserHooks(copy, readText(copy)).trailcam;
		} catch {
			// Without a good copy the shipped hooks run as they ship.
		}
		return { file: { version: 1, trailcam, hooks: [] }, problem };
	}
}

/** The hooks in force now. Reads hooks.yml again only when it changed. */
export function currentHooks(agentDir: string): HooksState {
	let stamp = "";
	try {
		const { ino, size, mtimeMs, ctimeMs } = fs.statSync(hooksFilePath(agentDir));
		stamp = `${ino}:${size}:${mtimeMs}:${ctimeMs}`;
	} catch {
		// Missing, or reported by the read.
	}
	const known = states.get(agentDir);
	if (known?.stamp === stamp) return known.state;
	const state = load(agentDir);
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
