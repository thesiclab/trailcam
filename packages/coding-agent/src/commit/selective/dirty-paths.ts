/** Reads the changed paths out of NUL-terminated `git status --porcelain` output. */

export interface DirtyPathEntry {
	path: string;
	untracked: boolean;
}

/** Every changed path once, in status order; a rename or copy gives both its paths. */
export function parseDirtyPaths(statusOutput: string): DirtyPathEntry[] {
	const seen = new Set<string>();
	const results: DirtyPathEntry[] = [];
	const add = (rawPath: string, untracked: boolean): void => {
		const normalizedPath = normalizeStatusPath(rawPath);
		if (seen.has(normalizedPath)) return;
		seen.add(normalizedPath);
		results.push({ path: normalizedPath, untracked });
	};
	let index = 0;
	while (index + 3 <= statusOutput.length) {
		const status = statusOutput.slice(index, index + 3).trim();
		index += 3;
		const pathEnd = statusOutput.indexOf("\0", index);
		if (pathEnd < 0) break;
		add(statusOutput.slice(index, pathEnd), status.startsWith("??"));
		index = pathEnd + 1;
		if (status.startsWith("R") || status.startsWith("C")) {
			const secondPathEnd = statusOutput.indexOf("\0", index);
			if (secondPathEnd < 0) break;
			add(statusOutput.slice(index, secondPathEnd), false);
			index = secondPathEnd + 1;
		}
	}
	return results;
}

function normalizeStatusPath(rawPath: string): string {
	let normalized = rawPath.trim();
	if (normalized.startsWith('"') && normalized.endsWith('"')) {
		normalized = normalized.slice(1, -1);
	}
	normalized = normalized.trim().replaceAll("\\", "/");
	if (normalized === "" || normalized === "." || normalized === "./") return ".";
	const collapsed = normalized.replace(/^\.\/+/, "").replace(/\/+$/, "");
	return collapsed.length === 0 ? "." : collapsed;
}
