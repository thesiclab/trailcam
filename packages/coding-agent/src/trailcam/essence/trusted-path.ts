import * as fs from "node:fs";
import * as path from "node:path";

/** Account databases read to tell a private group from a shared one. Tests point these at fixtures. */
export const accountFiles = { passwd: "/etc/passwd", group: "/etc/group" };

function trustedOwner(st: fs.Stats): boolean {
	return st.uid === 0 || st.uid === process.geteuid?.();
}

function entries(file: string): string[][] {
	return fs
		.readFileSync(file, "utf8")
		.split("\n")
		.filter(line => line && !line.startsWith("#"))
		.map(line => line.split(":"));
}

/** True when `gid` is the owner's primary group and nobody else is in it (Ubuntu's user private groups). */
function ownerOnlyGroup(uid: number, gid: number): boolean {
	let users: string[][];
	let groups: string[][];
	try {
		users = entries(accountFiles.passwd);
		groups = entries(accountFiles.group).filter(g => Number(g[2]) === gid);
	} catch {
		return false;
	}
	const owner = users.find(u => Number(u[2]) === uid);
	return (
		owner !== undefined &&
		Number(owner[3]) === gid &&
		!users.some(u => Number(u[3]) === gid && Number(u[2]) !== uid) &&
		groups.length === 1 &&
		(groups[0][3] ?? "").split(",").every(member => member === "" || member === owner[0])
	);
}

/** Answers per owner and group, so a package walk reads the account files once. */
type Groups = Map<string, boolean>;

function othersCanWrite(st: fs.Stats, groups: Groups): boolean {
	if (st.mode & 0o002) return true;
	if (!(st.mode & 0o020)) return false;
	const key = `${st.uid}:${st.gid}`;
	let shared = groups.get(key);
	if (shared === undefined) {
		shared = !ownerOnlyGroup(st.uid, st.gid);
		groups.set(key, shared);
	}
	return shared;
}

/** First name at or above `directory` that is not controlled by root or the caller; undefined when trusted. A sticky ancestor protects an already-existing trusted child (e.g. /tmp/private-home). */
export function untrustedDirectory(directory: string, groups: Groups = new Map()): string | undefined {
	for (let at = directory; ; at = path.dirname(at)) {
		const st = fs.lstatSync(at, { throwIfNoEntry: false });
		if (
			!st?.isDirectory() ||
			!trustedOwner(st) ||
			(othersCanWrite(st, groups) && (at === directory || !(st.mode & 0o1000)))
		)
			return at;
		if (at === path.dirname(at)) return undefined;
	}
}

/** The selected directory and every name leading to it must be controlled by root or the caller. */
export function trustedDirectory(directory: string): boolean {
	return untrustedDirectory(directory) === undefined;
}

/** Python can import siblings, extension modules and bytecode; trusting just the entry script isn't sufficient. Returns the first unsafe name, or undefined when the whole package is trusted. */
export function untrustedPackage(root: string): string | undefined {
	const groups: Groups = new Map();
	const above = untrustedDirectory(root, groups);
	if (above) return above;
	const deadline = performance.now() + 500;
	let remaining = 16_384;
	const directories = [root];
	while (directories.length) {
		const directory = directories.pop()!;
		const dir = fs.opendirSync(directory);
		try {
			for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
				if (--remaining < 0 || performance.now() >= deadline) return root;
				const at = path.join(directory, entry.name);
				const st = fs.lstatSync(at);
				if (!trustedOwner(st) || othersCanWrite(st, groups)) return at;
				if (st.isDirectory()) directories.push(at);
				else if (!st.isFile()) return at;
			}
		} finally {
			dir.closeSync();
		}
	}
	return undefined;
}
