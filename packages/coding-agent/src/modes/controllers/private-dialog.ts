import { AsyncLocalStorage } from "node:async_hooks";

interface DialogScope {
	readonly private: boolean;
	startup?: Set<Promise<void>>;
}

const dialogs = new AsyncLocalStorage<DialogScope>();
const privateScope: DialogScope = { private: true };

export const PRIVATE_DIALOG_STATUS = "Host is answering a private prompt.";

/**
 * Capture private flows launched by startup, including dialogs they open after an async preflight.
 * Startup itself stays unblocked so required setup can finish before waiting on an optional notice.
 */
export async function captureStartupPrivateDialogs(start: () => Promise<void>): Promise<() => Promise<void>> {
	const startup = new Set<Promise<void>>();
	const scope: DialogScope = { private: isPrivateDialog(), startup };
	try {
		await dialogs.run(scope, start);
	} finally {
		scope.startup = undefined;
	}
	return async () => {
		while (startup.size > 0) await Promise.all(startup);
	};
}

/** Keep nested dialogs in this UI flow on the operator's terminal. */
export function withPrivateDialog<T>(run: () => T): T {
	const startup = dialogs.getStore()?.startup;
	if (!startup) return dialogs.run(privateScope, run);
	const scope: DialogScope = { private: true, startup };
	let tracked = false;
	try {
		const result = dialogs.run(scope, run);
		if (result instanceof Promise) {
			const release = () => {
				scope.startup = undefined;
				startup.delete(settled);
			};
			const settled = result.then(release, release);
			startup.add(settled);
			tracked = true;
		}
		return result;
	} finally {
		if (!tracked) scope.startup = undefined;
	}
}

export function isPrivateDialog(): boolean {
	return dialogs.getStore()?.private === true;
}
