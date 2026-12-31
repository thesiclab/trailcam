import type { ThreadService } from "../../thread/services";

/** The new test files that a chat and the agents under it may write, by the ID of the chat's session. */
const cleared = new Map<string, Set<string>>();

interface ClearedFiles {
	add(root: string, files: string[]): void | Promise<void>;
	/** Those of `files` that are not cleared. */
	missing(root: string, files: string[]): string[] | Promise<string[]>;
}

/** Kept on the main thread; a worker thread asks it there. */
export let clearedFiles: ClearedFiles = {
	add(root, files) {
		cleared.set(root, new Set([...(cleared.get(root) ?? []), ...files]));
	},
	missing: (root, files) => files.filter(file => !cleared.get(root)?.has(file)),
};

/** Lets the agents in worker threads share the files that were cleared for their chat. */
export const foremanThreadService: ThreadService = {
	name: "foreman",
	globals: () => ({ add: clearedFiles.add, missing: clearedFiles.missing }),
	boot(globals) {
		clearedFiles = globals as ClearedFiles;
	},
};
