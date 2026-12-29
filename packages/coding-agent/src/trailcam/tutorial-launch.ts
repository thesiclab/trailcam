import { AsyncLocalStorage } from "node:async_hooks";
import { lstat } from "node:fs/promises";
import { getAgentDir, getConfigRootDir } from "@thesiclab/trailcam-utils/dirs";
import { isEnoent } from "@thesiclab/trailcam-utils/fs-error";

const launch = new AsyncLocalStorage<boolean>();

export function isPlainTutorialLaunch(processEntry: boolean, terminal: boolean, argv: readonly string[]): boolean {
	return (
		processEntry &&
		terminal &&
		argv[0] === "launch" &&
		(argv.length === 1 || (argv.length === 2 && argv[1] === "--offline"))
	);
}

/** Check the active profile (including a relocated agent directory) before normal bootstrap creates it. */
export async function isFreshTutorialProfile(
	configRoot = getConfigRootDir(),
	agentDir = getAgentDir(),
): Promise<boolean> {
	for (const directory of [configRoot, agentDir]) {
		try {
			await lstat(directory);
			return false;
		} catch (error) {
			// If in doubt, leave this launch alone.
			if (!isEnoent(error)) return false;
		}
	}
	return true;
}

export function withTutorialLaunch<T>(eligible: boolean, run: () => T): T {
	return launch.run(eligible, run);
}

export function isFreshTutorialLaunch(): boolean {
	return launch.getStore() === true;
}
