import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isRecord } from "@thesiclab/trailcam-utils/type-guards";

const READ_REGULAR = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | fs.constants.O_NONBLOCK;

interface Fingerprint {
	sha256: string;
	directory?: true;
}

export interface Approval extends Fingerprint {
	path: string;
	project?: boolean;
	/** On the entry for the `trailcam:` part of a hooks.yml: the approved settings themselves. */
	settings?: Record<string, unknown>;
}

// Snapshot before the agent loads its dotenv settings. The launcher disables
// Bun dotenv discovery; on Linux the same source works for raw Bun re-entry.
function launchSettings(): { home: string; disabled: boolean } {
	let home: string | undefined;
	let disabled = false;
	let readOriginalEnv = false;
	if (process.platform === "linux") {
		try {
			const fields = fs.readFileSync("/proc/self/environ", "utf8").split("\0");
			home = fields.find(field => field.startsWith("HOME="))?.slice(5);
			disabled = fields.includes("TRAILCAM_EXTENSION_TRUST=off");
			readOriginalEnv = true;
		} catch {
			// procfs is optional in containers.
		}
	}
	if (!readOriginalEnv && (process.execArgv.includes("--no-env-file") || process.env.PI_COMPILED === "true")) {
		home = os.homedir();
		disabled = process.env.TRAILCAM_EXTENSION_TRUST === "off";
	}
	return { home: home && path.isAbsolute(home) ? home : os.userInfo().homedir, disabled };
}

export const { home: launchHome, disabled: trustDisabled } = launchSettings();

export function canonicalPath(file: string): string | undefined {
	try {
		return fs.realpathSync.native(file);
	} catch {
		return undefined;
	}
}

function contains(root: string, file: string): boolean {
	const relative = path.relative(root, file);
	return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function projectRoot(cwd: string, home: string): string | undefined {
	for (let dir = cwd; ; dir = path.dirname(dir)) {
		if (fs.existsSync(path.join(dir, ".git")) || fs.existsSync(path.join(dir, ".jj"))) return dir;
		if (dir === home || dir === path.dirname(dir)) return cwd === home ? undefined : cwd;
	}
}

export function isProjectPath(file: string, canonical: string, cwd: string, home = launchHome): boolean {
	const root = projectRoot(path.resolve(cwd), home);
	const realRoot = root && canonicalPath(root);
	return root !== undefined && (contains(root, file) || (realRoot !== undefined && contains(realRoot, canonical)));
}

function missing(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function privateStat(stat: fs.Stats, uid: number | undefined): boolean {
	return process.platform === "win32" || (stat.uid === uid && (stat.mode & 0o022) === 0);
}

function storePath(cwd: string, create = false, home = launchHome, uid = process.getuid?.()): string {
	const realHome = fs.realpathSync.native(home);
	const dir = path.join(realHome, ".trailcam");
	if (isProjectPath(dir, dir, cwd, home)) throw new Error("The approval store must be outside the project");
	if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
	if (stat && (!stat.isDirectory() || !privateStat(stat, uid))) {
		throw new Error(`The approval directory must be owned by you, non-symlinked, and not writable by others: ${dir}`);
	}
	return path.join(dir, "trusted-extensions.json");
}

/** Where approvals are kept, for the launch user. */
export function approvalStore(): string {
	return path.join(canonicalPath(launchHome) ?? launchHome, ".trailcam", "trusted-extensions.json");
}

function isApproval(value: unknown): value is Approval {
	return (
		value !== null &&
		typeof value === "object" &&
		"path" in value &&
		typeof value.path === "string" &&
		path.isAbsolute(value.path) &&
		path.normalize(value.path) === value.path &&
		"sha256" in value &&
		typeof value.sha256 === "string" &&
		/^[a-f0-9]{64}$/.test(value.sha256) &&
		(!("directory" in value) || value.directory === true) &&
		(!("project" in value) || typeof value.project === "boolean") &&
		(!("settings" in value) || isRecord(value.settings))
	);
}

function readStore(file: string, uid = process.getuid?.()): Approval[] {
	let fd: number;
	try {
		const stat = fs.lstatSync(file);
		if (!stat.isFile()) throw new Error("The approval file must be a regular file, not a link");
		fd = fs.openSync(file, READ_REGULAR);
	} catch (error) {
		if (missing(error)) return [];
		throw error;
	}
	try {
		const stat = fs.fstatSync(fd);
		if (!stat.isFile() || stat.nlink !== 1 || !privateStat(stat, uid)) {
			throw new Error(`The approval file must be owned by you and not writable by others: ${file}`);
		}
		const parsed: unknown = JSON.parse(fs.readFileSync(fd, "utf8"));
		if (!Array.isArray(parsed) || !parsed.every(isApproval)) throw new Error("Invalid extension approval file");
		if (new Set(parsed.map(entry => entry.path)).size !== parsed.length) {
			throw new Error("Duplicate paths in the extension approval file");
		}
		return parsed;
	} finally {
		fs.closeSync(fd);
	}
}

export function readApprovals(cwd: string, home = launchHome, uid = process.getuid?.()): Approval[] {
	return readStore(storePath(cwd, false, home, uid), uid);
}

/** Hold a writer lock around read-modify-rename so simultaneous approvals do not overwrite each other. */
export async function editApprovals(cwd: string, edit: (current: Approval[]) => Approval[] | undefined): Promise<void> {
	const file = storePath(cwd, true);
	const lock = `${file}.lock`;
	const guard = await fs.promises.open(lock, "wx", 0o600);
	const stage = `${file}.${crypto.randomUUID()}.tmp`;
	try {
		const next = edit(readStore(file));
		if (!next) return;
		await fs.promises.writeFile(stage, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flag: "wx" });
		await fs.promises.rename(stage, file);
	} finally {
		try {
			await fs.promises.rm(stage, { force: true });
		} finally {
			await guard.close();
			await fs.promises.unlink(lock);
		}
	}
}

/** Save approvals, each in place of an earlier one for the same path. */
export async function approve(cwd: string, approvals: readonly Approval[]): Promise<void> {
	await editApprovals(cwd, current => [
		...new Map([...current, ...approvals].map(entry => [entry.path, entry])).values(),
	]);
}

function hashFile(file: string, buffer: Uint8Array): string {
	const fd = fs.openSync(file, READ_REGULAR);
	try {
		if (!fs.fstatSync(fd).isFile()) throw new Error("Trust requires a regular file");
		const hash = new Bun.CryptoHasher("sha256");
		for (;;) {
			const size = fs.readSync(fd, buffer);
			if (size === 0) return hash.digest("hex");
			hash.update(size === buffer.length ? buffer : buffer.subarray(0, size));
		}
	} finally {
		fs.closeSync(fd);
	}
}

/** Hash raw file bytes, or a deterministic, symlink-free directory manifest. */
export function fingerprint(canonical: string, onFile?: (file: string, sha256: string) => void): Fingerprint {
	const stat = fs.lstatSync(canonical);
	const buffer = new Uint8Array(64 * 1024);
	if (stat.isFile()) return { sha256: hashFile(canonical, buffer) };
	if (!stat.isDirectory()) throw new Error("Trust requires a regular file or directory");
	const hash = new Bun.CryptoHasher("sha256").update("trailcam-directory-v1\n");
	function visit(dir: string, prefix: string): void {
		for (const name of fs.readdirSync(dir).sort()) {
			const file = path.join(dir, name);
			const relative = prefix + name;
			const entry = fs.lstatSync(file);
			if (entry.isDirectory()) {
				hash.update(JSON.stringify(["dir", relative])).update("\n");
				visit(file, `${relative}/`);
			} else if (entry.isFile()) {
				const sha256 = hashFile(file, buffer);
				onFile?.(file, sha256);
				hash.update(JSON.stringify(["file", relative, sha256])).update("\n");
			} else {
				throw new Error(`Directory approval cannot cover a link or special file: ${displayPath(file)}`);
			}
		}
	}
	visit(canonical, "");
	return { directory: true, sha256: hash.digest("hex") };
}

export function approvalCoversPath(entry: Approval, canonical: string): boolean {
	return entry.directory ? contains(entry.path, canonical) : entry.path === canonical;
}

/** The process and file lookups behind the administrator-managed rule; tests inject them. */
export interface HostLookups {
	platform: NodeJS.Platform;
	uid: number | undefined;
	lstat(file: string): Pick<fs.Stats, "uid" | "mode" | "isFile" | "isDirectory">;
	writable(file: string): boolean;
	/** Linux `/proc/self/uid_map`, or undefined when it cannot be read. */
	uidMap(): string | undefined;
}

const host: HostLookups = {
	platform: process.platform,
	uid: process.getuid?.(),
	lstat: file => fs.lstatSync(file),
	writable: file => {
		try {
			fs.accessSync(file, fs.constants.W_OK);
			return true;
		} catch {
			return false;
		}
	},
	uidMap: () => {
		try {
			return fs.readFileSync("/proc/self/uid_map", "utf8");
		} catch {
			return undefined;
		}
	},
};

/**
 * Only root can change `canonical`: a non-symlinked regular file and every ancestor
 * directory are owned by root, not group or other writable, and not writable by us.
 * On Linux only in the host's own user namespace: elsewhere uid 0 can map to a subuid we control.
 */
function adminManaged(canonical: string, lookups: HostLookups): boolean {
	if (lookups.platform === "win32" || lookups.uid === undefined || lookups.uid === 0) return false;
	if (lookups.platform === "linux" && lookups.uidMap()?.trim().split(/\s+/).join(" ") !== "0 0 4294967295") {
		return false;
	}
	try {
		const stat = lookups.lstat(canonical);
		if (!stat.isFile() || stat.uid !== 0 || stat.mode & 0o022 || lookups.writable(canonical)) return false;
		for (let dir = path.dirname(canonical); ; dir = path.dirname(dir)) {
			const entry = lookups.lstat(dir);
			if (!entry.isDirectory() || entry.uid !== 0 || entry.mode & 0o022 || lookups.writable(dir)) return false;
			if (dir === path.dirname(dir)) return true;
		}
	} catch {
		return false;
	}
}

/** A user-level file approval that stays valid across content changes, because only an administrator can make them. */
export function followsAdminUpdates(entry: Approval, canonical: string, project: boolean, lookups = host): boolean {
	return !project && !entry.directory && entry.path === canonical && adminManaged(canonical, lookups);
}

export function matchesApproval(entry: Approval, canonical: string, project: boolean, lookups = host): boolean {
	if (project && !entry.project) return false;
	if (!approvalCoversPath(entry, canonical)) return false;
	if (followsAdminUpdates(entry, canonical, project, lookups)) return true;
	try {
		// A directory fingerprint rejects every internal link; only its
		// actual contents, never a target outside the root, are covered.
		const current = fingerprint(entry.path);
		return current.directory === entry.directory && current.sha256 === entry.sha256;
	} catch {
		return false;
	}
}

/** A file that may run code, and what the approvals say about it as it is now. */
export interface ReviewedFile {
	path: string;
	canonical: string | undefined;
	project: boolean;
	state: "approved" | "new" | "changed";
}

export function reviewFile(
	approvals: readonly Approval[],
	file: string,
	cwd: string,
	project = false,
	canonical = canonicalPath(path.resolve(cwd, file)),
): ReviewedFile {
	const absolute = path.resolve(cwd, file);
	const projectSource = project || isProjectPath(absolute, canonical ?? absolute, cwd);
	const state =
		canonical && approvals.some(entry => matchesApproval(entry, canonical, projectSource))
			? "approved"
			: approvals.some(entry => approvalCoversPath(entry, canonical ?? absolute))
				? "changed"
				: "new";
	return { path: absolute, canonical, project: projectSource, state };
}

export function displayPath(file: string): string {
	return JSON.stringify(file).replace(
		/[\u007f-\u009f\p{Cf}\u2028\u2029]/gu,
		char => `\\u{${char.codePointAt(0)!.toString(16)}}`,
	);
}
