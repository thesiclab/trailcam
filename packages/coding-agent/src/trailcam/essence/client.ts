import type { ContentOperation } from "./content";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { canonicalPath, isProjectPath } from "../trust-store";
import { TRAILCAM_PACKAGE } from "../version";
import { untrustedPackage } from "./trusted-path";

export const ESSENCE_PACKAGE = "@thesiclab/essence";
export const ESSENCE_VERSION = "7.1.1";
const ENTRY = "scripts/essence-protocol.py";
const LIMIT = 1024 * 1024;
const reasons = {
	missing: "No native companion beside this Trailcam installation. Use a build with a v1 companion.",
	unsafe_companion: "Unsafe companion installation. Use a root- or user-owned package not writable by other users.",
	runtime: "The system Python 3 runtime is unavailable. Use a supported Linux or macOS installation.",
	unavailable: "The companion cannot use this runtime or filesystem. Use a supported local store.",
	unsupported_protocol: "Incompatible companion protocol. Install a matching Trailcam and Essence pair.",
	capability: "The companion does not support store v1. Use a compatible companion.",
	unsupported_format: "Unsupported store format. Use a compatible engine; the store was not downgraded.",
	unsafe_store: "The store is unsafe. Choose a private, regular store directory.",
	not_store: "Not an Essence store. Choose an existing store or start fresh.",
	conflict: "The store changed. Inspect it again before continuing.",
	invalid_request: "The companion rejected this request. Check the installed versions.",
	refused: "The companion refused this learning proposal.",
	unknown_operation: "The companion does not implement this operation.",
	io_error: "The companion could not access the store. Check its permissions.",
	transport: "Invalid or incomplete companion reply. Check the installed companion and Python runtime.",
} as const;
export class EssenceError extends Error {
	constructor(
		readonly code: keyof typeof reasons,
		message: string = reasons[code],
		readonly rejectedPath?: string,
		/** The new sites a refused `memory.save` links to, when the person's yes to all of them would let it through. */
		readonly newHosts: readonly string[] = [],
	) {
		super(message);
	}
}
/** Names the unsafe path and the command that removes write access for others. Control characters never reach the terminal. */
function unsafeCompanion(at: string, packageRoot: string): EssenceError {
	const quote = (p: string) =>
		/^[\w@%+=:,./-]+$/.test(p) ? p : `'${p.replaceAll("'", "'\\''").replace(/[\p{Cc}]/gu, "?")}'`;
	const inside = at === packageRoot || at.startsWith(packageRoot + path.sep);
	return new EssenceError(
		"unsafe_companion",
		`Unsafe companion installation: ${quote(at)} must be owned by you or root and not writable by other users. Fix: chmod ${inside ? `-R go-w ${quote(packageRoot)}` : `go-w ${quote(at)}`}`,
		at,
	);
}
export type Scope = "personal" | "work";
export type Operation =
	| "describe"
	| "store.inspect"
	| "store.create"
	| "store.migrate"
	| "store.undoMigration"
	| ContentOperation
	| "proposal.prepare"
	| "proposal.record"
	| "proposal.approve"
	| "proposal.reject"
	| "proposal.list"
	| "proposal.review"
	| "proposal.recover"
	| "history.list"
	| "history.previewUndo"
	| "history.undo"
	| "check.list"
	| "check.set"
	| "check.evaluate"
	| "hook.evaluate"
	| "proposal.status"
	| "proposal.cursors";
export interface WireRequest {
	v: number;
	id: string;
	op: Operation;
	args: Record<string, unknown>;
}
/** Can a document already on disk be sent back verbatim in one Undo request? */
export function fitsRequest(op: Operation, args: Record<string, unknown>): boolean {
	return Buffer.byteLength(JSON.stringify({ v: 1, id: "0".repeat(36), op, args })) <= LIMIT;
}
type Transport = (request: WireRequest, signal?: AbortSignal) => Promise<unknown>;
function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function integer(v: unknown): v is number {
	return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}
export function decodeReply(value: unknown, id: string): unknown {
	if (!record(value) || value.id !== id || !integer(value.v)) throw new EssenceError("transport");
	if (value.v !== 1) throw new EssenceError("unsupported_protocol");
	if (value.ok === true && "result" in value && !("error" in value)) return value.result;
	if (value.ok === false && !("result" in value) && record(value.error) && typeof value.error.message === "string") {
		const code = value.error.code;
		// Never display private store data or terminal escapes from the subprocess. A refusal names a fixed
		// companion reason (such as "scan: added text looks planted (new-host)"), never store or model text.
		const refusal = /^(?:The proposal was refused|Nothing was saved): [a-z0-9 :(),-]{1,160}\.$/;
		if (code === "refused" && refusal.test(value.error.message)) {
			const hosts = value.error.newHosts;
			const named = Array.isArray(hosts) && hosts.every(h => typeof h === "string" && /^[a-z0-9.-]{1,253}$/.test(h));
			throw new EssenceError("refused", value.error.message, undefined, named ? hosts : []);
		}
		if (typeof code === "string" && Object.hasOwn(reasons, code))
			throw new EssenceError(code as keyof typeof reasons);
	}
	throw new EssenceError("transport");
}
/** Another process holds the store lock. The companion takes the lock before it reads or writes, so nothing was done. */
function busy(reply: unknown): boolean {
	return (
		record(reply) &&
		reply.ok === false &&
		record(reply.error) &&
		reply.error.code === "conflict" &&
		reply.error.message === "Store is busy. Try again when the current operation finishes."
	);
}
export interface Description {
	packageVersion: string;
	protocol: { major: number; minor: number };
	storeFormats: { read: number[]; write: number[] };
	capabilities: Record<string, number>;
}
export function decodeDescription(value: unknown): Description {
	if (!record(value) || !record(value.protocol) || !integer(value.protocol.major)) throw new EssenceError("transport");
	if (value.protocol.major !== 1) throw new EssenceError("unsupported_protocol");
	if (
		!integer(value.protocol.minor) ||
		typeof value.packageVersion !== "string" ||
		!/^[\w.+-]{1,80}$/.test(value.packageVersion) ||
		!record(value.storeFormats) ||
		!Array.isArray(value.storeFormats.read) ||
		!value.storeFormats.read.every(integer) ||
		!Array.isArray(value.storeFormats.write) ||
		!value.storeFormats.write.every(integer) ||
		!record(value.capabilities) ||
		!Object.values(value.capabilities).every(integer)
	)
		throw new EssenceError("transport");
	if (value.capabilities.store !== 1) throw new EssenceError("capability");
	return value as unknown as Description;
}
export interface Inventory {
	kind: "legacy" | "native";
	format: number;
	writable: boolean;
	migrationRequired: boolean;
	documents: { portrait: number; landscapes: number; months: number };
}
export function decodeStore(value: unknown): Inventory {
	if (record(value) && (value.kind === "empty" || value.kind === "missing")) throw new EssenceError("not_store");
	if (
		!record(value) ||
		!(value.kind === "legacy" || value.kind === "native") ||
		!integer(value.format) ||
		typeof value.writable !== "boolean" ||
		typeof value.migrationRequired !== "boolean" ||
		!record(value.documents) ||
		![value.documents.portrait, value.documents.landscapes, value.documents.months].every(integer)
	)
		throw new EssenceError("transport");
	if (value.format !== (value.kind === "legacy" ? 0 : 1)) throw new EssenceError("unsupported_format");
	return value as unknown as Inventory;
}

/** Accept exactly the packed npm layout. Source, compiled and embedded entries have no companion. */
export function companionEntry(entry: string, cwd: string): string {
	const real = canonicalPath(entry);
	if (real?.endsWith(path.join(path.sep, "node_modules", TRAILCAM_PACKAGE, "dist", "cli.js"))) {
		const root = path.resolve(real, "../..");
		// Nested in the package, or hoisted into the node_modules that holds the @thesiclab scope.
		for (const modules of [path.join(root, "node_modules"), path.resolve(root, "../..")]) {
			const candidate = path.join(modules, ESSENCE_PACKAGE, ENTRY);
			if (!fs.existsSync(candidate)) continue;
			if (isProjectPath(candidate, candidate, cwd)) break;
			const packageRoot = path.join(modules, ESSENCE_PACKAGE);
			let unsafe: string | undefined = candidate;
			try {
				if (canonicalPath(candidate) === candidate && fs.statSync(candidate).isFile())
					unsafe = untrustedPackage(packageRoot);
			} catch {
				// Missing/unreadable package members cannot be trusted.
			}
			if (!unsafe) return candidate;
			throw unsafeCompanion(unsafe, packageRoot);
		}
	}
	throw new EssenceError("missing");
}
function invoke(request: WireRequest, signal?: AbortSignal): Promise<unknown> {
	const entry = companionEntry(Bun.main, process.cwd());
	if (process.platform !== "darwin" && process.platform !== "linux") throw new EssenceError("runtime");
	const input = JSON.stringify(request);
	if (Buffer.byteLength(input) > LIMIT) throw new EssenceError("invalid_request");
	const done = Promise.withResolvers<unknown>();
	const child = execFile(
		"/usr/bin/python3",
		["-I", "-S", "-B", entry],
		{
			cwd: path.resolve(entry, "../.."),
			env: { LC_ALL: "C" },
			signal,
			timeout: 5000,
			killSignal: "SIGKILL",
			maxBuffer: LIMIT,
			encoding: "buffer",
		},
		(error, stdout) => {
			if (error) {
				done.reject(new EssenceError(error.code === "ENOENT" ? "runtime" : "transport"));
				return;
			}
			try {
				done.resolve(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(stdout)));
			} catch {
				done.reject(new EssenceError("transport"));
			}
		},
	);
	child.stdin?.on("error", () => done.reject(new EssenceError("transport")));
	child.stdin?.end(input);
	return done.promise;
}
export class EssenceClient {
	constructor(readonly transport: Transport = invoke) {}
	async request(
		op: Operation,
		args: Record<string, unknown>,
		signal?: AbortSignal,
		retry?: { signal: AbortSignal; check(): void },
	) {
		const request: WireRequest = { v: 1, id: crypto.randomUUID(), op, args };
		let reply = await this.transport(request, signal);
		for (let retries = 20; retries > 0 && busy(reply); retries--) {
			await scheduler.wait(100, { signal: retry?.signal ?? signal });
			retry?.signal.throwIfAborted();
			retry?.check();
			reply = await this.transport(request, signal);
		}
		return decodeReply(reply, request.id);
	}
	async describe() {
		return decodeDescription(await this.request("describe", {}));
	}
	async inspect(path: string, signal?: AbortSignal) {
		return decodeStore(await this.request("store.inspect", { path }, signal));
	}
	async create(path: string, scope: Scope) {
		const result = decodeStore(await this.request("store.create", { path, scope }));
		if (result.kind !== "native" || !result.writable || result.migrationRequired) throw new EssenceError("transport");
		return result;
	}
	/** Adds the format marker to a legacy store; documents are not changed. */
	async migrate(path: string) {
		const reply = await this.request("store.migrate", { path, fromFormat: 0 });
		const result = decodeStore(reply);
		const migrationId = record(reply) ? reply.migrationId : undefined;
		if (
			result.kind !== "native" ||
			!result.writable ||
			result.migrationRequired ||
			typeof migrationId !== "string" ||
			!/^[0-9a-f]{32}$/.test(migrationId)
		)
			throw new EssenceError("transport");
		return { ...result, migrationId };
	}
	/** Removes the marker again; the companion refuses with `conflict` once documents changed. */
	async undoMigration(path: string, migrationId: string) {
		const result = decodeStore(await this.request("store.undoMigration", { path, migrationId }));
		if (result.kind !== "legacy" || !result.migrationRequired) throw new EssenceError("transport");
		return result;
	}
}
