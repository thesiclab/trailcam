import * as fs from "node:fs";
import * as path from "node:path";
import { normalizeProfileName } from "@thesiclab/trailcam-utils/dirs";
import { withFileLock } from "@thesiclab/trailcam-utils/file-lock";
import { writeFileAtomically, writeFileAtomicallySync } from "../../utils/atomic-file";
import { isProjectPath } from "../trust-store";
import { type CheckSettings, validChecks } from "./checks";
import { type LearningGrant, validGrant } from "./learning-owners";
import { type ContextGrant, validContext } from "./memory";
import { EssenceError, type Scope } from "./client";
import { trustedDirectory } from "./trusted-path";

export type Consent =
	/** `last` keeps a writable store chosen with Use an existing store, so turning Essence on binds it again. */
	| { mode: "off"; last?: { path: string; scope: Scope; migrationId?: string } }
	| {
			mode: "read-only";
			path: string;
			scope: Scope;
			learning: false;
			checks?: never;
			context?: ContextGrant;
	  }
	| {
			mode: "fresh";
			path: string;
			scope: Scope;
			learning: LearningGrant | false;
			checks?: CheckSettings;
			context?: ContextGrant;
			/** Set when Trailcam migrated this store; /essence offers Undo migration with it. */
			migrationId?: string;
	  };
const storePath = (p: unknown) => typeof p === "string" && path.isAbsolute(p) && path.normalize(p) === p;
const migration = (v: object) =>
	!("migrationId" in v) || (typeof v.migrationId === "string" && /^[0-9a-f]{32}$/.test(v.migrationId));
function valid(value: unknown): value is Consent {
	if (!value || typeof value !== "object" || !("mode" in value)) return false;
	if (value.mode === "off")
		return (
			!("last" in value) ||
			(!!value.last &&
				typeof value.last === "object" &&
				"path" in value.last &&
				storePath(value.last.path) &&
				"scope" in value.last &&
				(value.last.scope === "work" || value.last.scope === "personal") &&
				migration(value.last))
		);
	return (
		(value.mode === "fresh" || value.mode === "read-only") &&
		(!("checks" in value) || (value.mode === "fresh" && validChecks(value.checks))) &&
		(!("migrationId" in value) || value.mode === "fresh") &&
		migration(value) &&
		"scope" in value &&
		(value.scope === "work" || value.scope === "personal") &&
		(!("context" in value) || validContext(value.context)) &&
		"learning" in value &&
		(value.learning === false ||
			(value.mode === "fresh" && validGrant(value.learning) && value.learning.scope === value.scope)) &&
		"path" in value &&
		storePath(value.path)
	);
}
export function storeIdentity(directory: string): string {
	// Reject every symlink component, not just the leaf, on every use.
	if (!trustedDirectory(directory)) throw new EssenceError("unsafe_store");
	const st = fs.lstatSync(directory, { bigint: true });
	return `${st.dev}:${st.ino}`;
}
/** Never resolve consent from project settings, dotenv, or an extension's working directory. */
export class EssenceProfile {
	readonly name: string;
	readonly #home: string;
	readonly #dirs: string[];
	readonly file: string;
	readonly freshPath: string;
	constructor(
		home: string,
		name: string | undefined,
		readonly cwd: string,
	) {
		const profile = normalizeProfileName(name);
		this.name = profile ?? "default";
		this.#home = fs.realpathSync.native(home);
		// The ordinary Trailcam config tree can legitimately be group-writable.
		// Keep consent and new stores beneath a separately owned private root.
		this.#dirs = [".trailcam-essence", this.name];
		const root = path.join(this.#home, ...this.#dirs);
		this.file = path.join(root, "essence-consent.json");
		this.freshPath = path.join(root, "essence-store");
	}
	#parents(create: boolean) {
		if (!trustedDirectory(this.#home) || fs.statSync(this.#home).uid !== process.geteuid?.())
			throw new Error("Unsafe Essence home directory. Check ownership and permissions.");
		if (isProjectPath(this.file, this.file, this.cwd))
			throw new Error("Profile settings must be outside the project.");
		let at = this.#home;
		for (const name of this.#dirs) {
			at = path.join(at, name);
			if (create) fs.mkdirSync(at, { recursive: true, mode: 0o700 });
			const st = fs.lstatSync(at, { throwIfNoEntry: false });
			if (!st) return false;
			if (!st.isDirectory() || st.uid !== process.getuid?.() || st.mode & 0o022)
				throw new Error("Unsafe Essence profile directory. Check ownership and permissions.");
		}
		return true;
	}
	#settings(): { consent: Consent; identity?: string } | undefined {
		if (!this.#parents(false)) return;
		let fd: number;
		try {
			fd = fs.openSync(this.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
			throw new Error("Cannot safely open Essence profile settings.");
		}
		try {
			const stat = fs.fstatSync(fd);
			if (
				!stat.isFile() ||
				stat.uid !== process.getuid?.() ||
				stat.mode & 0o077 ||
				stat.nlink !== 1 ||
				stat.size > 16384
			)
				throw new Error("Unsafe profile settings.");
			const bytes = Buffer.alloc(16_385);
			const n = fs.readSync(fd, bytes, 0, bytes.length, 0);
			if (n !== stat.size || n === bytes.length) throw new Error("Invalid profile settings.");
			const saved = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, n)));
			if (saved?.version !== 1 || !valid(saved.consent)) throw new Error("Invalid profile settings.");
			return saved;
		} catch {
			throw new Error("Invalid or unsafe Essence settings. Check the profile's essence-consent.json file.");
		} finally {
			fs.closeSync(fd);
		}
	}
	/** Keep disconnect and explicit rebinding available even when the approved store is gone. */
	readForManagement(): Consent | undefined {
		return this.#settings()?.consent;
	}
	/**
	 * Where the store is, for the notes guard only: also from inside a project that holds it, and when other checks
	 * refuse the settings file. It protects the store and never opens it. Undefined when there is none.
	 */
	guardedStore(): string | undefined {
		try {
			// Never wait on a pipe in its place.
			if (fs.statSync(this.file).isFile()) {
				const { consent } = JSON.parse(fs.readFileSync(this.file, "utf8"));
				const saved = consent.mode === "off" ? consent.last?.path : consent.path;
				return storePath(saved) ? saved : this.freshPath;
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") return this.freshPath;
		}
		return fs.existsSync(this.freshPath) ? this.freshPath : undefined;
	}
	read(): Consent | undefined {
		const settings = this.#settings();
		if (settings && settings.consent.mode !== "off" && storeIdentity(settings.consent.path) !== settings.identity)
			throw new EssenceError("conflict");
		return settings?.consent;
	}
	/** Called under the profile lock. This key is kept outside the untrusted work queue. */
	learningKey(): string {
		if (!this.#parents(false)) throw new Error("unsafe_queue");
		const file = path.join(path.dirname(this.file), "essence-learning.key");
		let fd: number;
		try {
			fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
			const key = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
			writeFileAtomicallySync(file, key);
			const parent = fs.openSync(
				path.dirname(file),
				fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_DIRECTORY,
			);
			try {
				fs.fsyncSync(parent);
			} finally {
				fs.closeSync(parent);
			}
			return key;
		}
		try {
			const st = fs.fstatSync(fd);
			if (
				!st.isFile() ||
				st.uid !== process.getuid?.() ||
				st.nlink !== 1 ||
				(st.mode & 0o777) !== 0o600 ||
				st.size !== 64
			)
				throw new Error("unsafe_queue");
			const bytes = Buffer.alloc(65);
			if (fs.readSync(fd, bytes, 0, bytes.length, 0) !== 64) throw new Error("unsafe_queue");
			const key = bytes.toString("latin1", 0, 64);
			if (!/^[a-f0-9]{64}$/.test(key)) throw new Error("unsafe_queue");
			return key;
		} finally {
			fs.closeSync(fd);
		}
	}
	/**
	 * Recheck consent under the profile lock before touching the store or committing a choice.
	 * `consent` may be a function when prepare decides part of it (a migration's id).
	 * `prepare` may return the identity of a store it just created, to pin the new binding.
	 */
	async save(
		previous: Consent | undefined,
		consent: Consent | (() => Consent),
		prepare?: () => Promise<void | string>,
		approvedIdentity?: string,
	) {
		this.#parents(true);
		await withFileLock(this.file, async () => {
			const current = this.#settings();
			if (JSON.stringify(current?.consent) !== JSON.stringify(previous))
				throw new Error("Profile consent changed in another session. Open /essence again.");
			const preparedIdentity = await prepare?.();
			const next = typeof consent === "function" ? consent() : consent;
			const identity = next.mode === "off" ? undefined : storeIdentity(next.path);
			const expected =
				preparedIdentity ??
				approvedIdentity ??
				(next.mode !== "off" && previous && previous.mode !== "off" && next.path === previous.path
					? current?.identity
					: undefined);
			if (expected !== undefined && identity !== expected) throw new EssenceError("conflict");
			await writeFileAtomically(this.file, JSON.stringify({ version: 1, consent: next, identity }) + "\n");
		});
	}
}
