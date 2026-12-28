import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getAgentDir, isEnoent } from "@oh-my-pi/pi-utils";
import { getMemoryRoot } from "../memories";
import memoryDoc from "../prompts/internal-urls/memory.md" with { type: "text" };
import { AgentRegistry } from "../registry/agent-registry";
import { type AgentSessionHandle, isLocalAgentSession } from "../session/agent-session-handle";
import {
	buildDirectoryResource,
	containedRealPath,
	contentTypeForPath,
	ensureCreatableWithinRoot,
	validateRelativePath,
} from "./filesystem-resource";
import type {
	InternalResource,
	InternalUrl,
	LocateOptions,
	ProtocolHandler,
	ResolveContext,
	SchemeHost,
	SchemeSpec,
	UrlCompletion,
} from "./types";

import { cfgMemoryBackend } from "../memory-backend/settings";

const DEFAULT_MEMORY_FILE = "memory_summary.md";
const MEMORY_NAMESPACE = "root";

/**
 * Snapshot of memory roots for every registered session, deduped.
 * Each session has its own cwd (possibly a worktree), so subagents and main
 * may see different roots.
 */
function memoryRootsFromRegistry(): string[] {
	const agentDir = getAgentDir();
	const roots: string[] = [];
	for (const ref of AgentRegistry.global().list()) {
		const sm = ref.session?.sessionManager;
		if (!sm) continue;
		const root = getMemoryRoot(agentDir, sm.getCwd());
		if (root && !roots.includes(root)) roots.push(root);
	}
	return roots;
}

/**
 * File-backed memory roots visible to one caller. A context that names a cwd
 * pins the root to it; otherwise the bound caller's own cwd is used, so a
 * session-id-only caller never reads a peer project's summary. Contextless
 * legacy callers keep the registry-wide sweep.
 */
function memoryRootsForContext(context: ResolveContext | undefined, caller: AgentSessionHandle | undefined): string[] {
	const cwd = context?.cwd ?? caller?.sessionManager.getCwd();
	if (cwd) return [getMemoryRoot(getAgentDir(), cwd)];
	return memoryRootsFromRegistry();
}

/**
 * Resolve a memory:// URL to an absolute filesystem path under memory root.
 */
function resolveMemoryUrlToPath(url: InternalUrl, memoryRoot: string): string {
	const namespace = url.rawHost || url.hostname;
	if (!namespace) {
		throw new Error("memory:// URL requires a namespace: memory://root");
	}
	if (namespace !== MEMORY_NAMESPACE) {
		throw new Error(`Unknown memory namespace: ${namespace}. Supported: ${MEMORY_NAMESPACE}`);
	}

	const rawPathname = url.rawPathname ?? url.pathname;
	const hasPath = rawPathname && rawPathname !== "/" && rawPathname !== "";
	if (!hasPath) {
		return path.resolve(memoryRoot, DEFAULT_MEMORY_FILE);
	}
	let relativePath: string;
	try {
		relativePath = decodeURIComponent(rawPathname.slice(1));
	} catch {
		throw new Error(`Invalid URL encoding in memory:// path: ${url.href}`);
	}

	validateRelativePath(relativePath, "memory");

	return path.resolve(memoryRoot, relativePath);
}

/**
 * Contained location of a `memory://root` URL under one memory root: `real` is
 * the realpath of an existing target, `target` the would-be path under the
 * realpathed `root`. A bare `memory://root` addresses the summary file, or the
 * root itself when `directory` is set. Undefined when the root does not exist.
 */
async function locateInRoot(
	url: InternalUrl,
	memoryRoot: string,
	directory: boolean,
): Promise<{ root: string; target: string; real: string | undefined } | undefined> {
	let resolvedRoot: string;
	try {
		resolvedRoot = await fs.realpath(path.resolve(memoryRoot));
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
	const target = directory && isBareMemoryUrl(url) ? resolvedRoot : resolveMemoryUrlToPath(url, resolvedRoot);
	return { root: resolvedRoot, target, real: await containedRealPath(target, resolvedRoot, "memory", url.href) };
}

/** True for `memory://root` with no path, which reads the default summary file. */
function isBareMemoryUrl(url: InternalUrl): boolean {
	const rawPathname = url.rawPathname ?? url.pathname;
	return !rawPathname || rawPathname === "/";
}

async function tryResolveInRoot(url: InternalUrl, memoryRoot: string): Promise<InternalResource | undefined> {
	const realTargetPath = (await locateInRoot(url, memoryRoot, false))?.real;
	if (realTargetPath === undefined) return undefined;

	const stat = await fs.stat(realTargetPath);
	if (stat.isDirectory()) {
		return buildDirectoryResource(url.href, realTargetPath);
	}
	if (!stat.isFile()) {
		throw new Error(`memory:// URL must resolve to a file or directory: ${url.href}`);
	}

	const content = await Bun.file(realTargetPath).text();

	return {
		url: url.href,
		content,
		contentType: contentTypeForPath(realTargetPath),
		size: Buffer.byteLength(content, "utf-8"),
		sourcePath: realTargetPath,
		notes: [],
	};
}

function memoryBackendFromContext(context?: ResolveContext): string | undefined {
	return context?.settings ? cfgMemoryBackend.get(context.settings) : undefined;
}

/** The session that issued a `memory://` URL, once it is bound, and the memory backend it runs. */
interface MemoryCallerBinding {
	readonly session: AgentSessionHandle | undefined;
	readonly backend: string | undefined;
}

/**
 * Live session that issued the URL. `sessionFile` and `sessionId` are exact
 * identities and win; a shared cwd only binds when exactly one live session
 * sits in it, so two sessions in one worktree never impersonate each other.
 */
function findCallerSession(context: ResolveContext): AgentSessionHandle | undefined {
	const refs = (context.agentRegistry ?? AgentRegistry.global()).list();
	if (context.sessionFile !== undefined) {
		const byFile = refs.find(ref => ref.session?.sessionFile === context.sessionFile)?.session;
		if (byFile) return byFile;
	}
	if (context.sessionId !== undefined) {
		const byId = refs.find(ref => ref.session?.sessionManager.getSessionId() === context.sessionId)?.session;
		if (byId) return byId;
	}
	// An exact identity that matches no live session is a stale caller, never a
	// cue to fall back to whoever else shares its cwd.
	if (context.sessionFile !== undefined || context.sessionId !== undefined) return undefined;
	if (context.cwd === undefined) return undefined;
	const sameCwd = refs.filter(ref => ref.session?.sessionManager.getCwd() === context.cwd);
	return sameCwd.length === 1 ? (sameCwd[0]?.session ?? undefined) : undefined;
}

function resolveMemoryCaller(context?: ResolveContext): MemoryCallerBinding {
	if (!context) return { session: undefined, backend: undefined };
	const session = findCallerSession(context);
	// The caller's own session owns the backend decision: not every tool threads
	// its settings blob, and a same-cwd peer's backend is not an answer. The
	// caller runs on its session's home thread, so a match is the local object.
	if (session && isLocalAgentSession(session)) {
		return { session, backend: cfgMemoryBackend.get(session.settings) };
	}
	if (session) return { session, backend: memoryBackendFromContext(context) };
	if (context.sessionFile !== undefined || context.sessionId !== undefined) {
		// The named caller is gone; a surviving peer may not answer for it.
		return { session: undefined, backend: "off" };
	}
	// A cwd that names no single live session still scopes the file-backed root.
	return { session: undefined, backend: memoryBackendFromContext(context) };
}

/**
 * Error for the file-backed `memory://root` namespace when it is unavailable.
 * Only `memory.backend=local` owns this namespace, so other callers must not see
 * potentially stale files left by an earlier local session.
 */
function fileBackedRootUnavailableError(backend: string | undefined): Error {
	if (backend === undefined || backend === "local") {
		return new Error(
			"Memory artifacts are not available for this project yet. Run a session with memories enabled first.",
		);
	}
	return new Error(`File-backed memory artifacts only exist with memory.backend=local (active backend: ${backend}).`);
}

/**
 * Protocol handler for memory:// URLs.
 * Binds the URL to the session that issued it: the caller's own memory
 * backend decides whether the namespace is served, and its cwd decides which
 * file-backed root is read. Callers that name no identity keep the legacy
 * registry-wide lookup.
 */
export class MemoryProtocolHandler implements ProtocolHandler {
	readonly scheme = "memory";
	readonly spec: SchemeSpec = {
		backing: "file",
		selectors: "lines",
		immutable: true,
		linkable: true,
	};

	/** Advertised only when the session's memory backend owns the file-backed `memory://root` namespace. */
	promptDoc(host: SchemeHost): string | undefined {
		return host.memoryBackend === "local" ? memoryDoc.trim() : undefined;
	}

	/**
	 * File backing `memory://root[/<path>]` for a local-backend caller; null for
	 * other namespaces, non-local backends, and missing entries without `create`.
	 */
	async locate(url: InternalUrl, context?: ResolveContext, options?: LocateOptions): Promise<string | null> {
		const caller = resolveMemoryCaller(context);
		if (caller.backend === "off") return null;
		const namespace = url.rawHost || url.hostname;
		if (!namespace) {
			throw new Error("memory:// URL requires a namespace: memory://root");
		}
		if (namespace !== MEMORY_NAMESPACE) return null;
		if (caller.backend !== undefined && caller.backend !== "local") return null;

		const directory = options?.directory === true;
		let wouldBe: { root: string; target: string } | undefined;
		for (const root of memoryRootsForContext(context, caller.session)) {
			const located = await locateInRoot(url, root, directory);
			if (located?.real !== undefined) return located.real;
			wouldBe ??= located ?? {
				root: path.resolve(root),
				target:
					directory && isBareMemoryUrl(url) ? path.resolve(root) : resolveMemoryUrlToPath(url, path.resolve(root)),
			};
		}
		if (!options?.create || !wouldBe) return null;
		await ensureCreatableWithinRoot(wouldBe.target, wouldBe.root, "memory", url.href);
		return wouldBe.target;
	}

	locateSync(url: InternalUrl): string | undefined {
		try {
			for (const root of memoryRootsFromRegistry()) {
				try {
					return resolveMemoryUrlToPath(url, root);
				} catch {
					// Try the next root; some sessions may not have this namespace mounted.
				}
			}
		} catch {
			return undefined;
		}
		return undefined;
	}

	async resolve(url: InternalUrl, context?: ResolveContext): Promise<InternalResource> {
		const caller = resolveMemoryCaller(context);
		const backend = caller.backend;
		if (backend === "off") {
			throw new Error("Unknown protocol: memory://");
		}
		const namespace = url.rawHost || url.hostname;
		if (!namespace) {
			throw new Error("memory:// URL requires a namespace: memory://root");
		}

		if (namespace !== MEMORY_NAMESPACE) {
			throw new Error(
				`Unknown memory namespace: ${namespace}. Supported: ${MEMORY_NAMESPACE} (file-backed memory summary).`,
			);
		}

		// A project may retain files from an earlier local session. Reject known
		// non-local callers before probing the filesystem so those stale
		// artifacts cannot leak across backend changes. Contextless legacy
		// callers have no active backend to gate and retain the registry sweep.
		if (backend !== undefined && backend !== "local") {
			throw fileBackedRootUnavailableError(backend);
		}

		const roots = memoryRootsForContext(context, caller.session);
		if (roots.length === 0) {
			throw fileBackedRootUnavailableError(backend);
		}

		let anyExists = false;
		for (const root of roots) {
			try {
				await fs.stat(root);
				anyExists = true;
			} catch (error) {
				if (isEnoent(error)) continue;
				throw error;
			}
			const result = await tryResolveInRoot(url, root);
			if (result) return result;
		}

		if (!anyExists) {
			throw fileBackedRootUnavailableError(backend);
		}

		throw new Error(`Memory file not found: ${url.href}`);
	}

	async complete(_query?: string, context?: ResolveContext): Promise<UrlCompletion[]> {
		const caller = resolveMemoryCaller(context);
		if (caller.backend === "off") return [];
		const completions: UrlCompletion[] = [];
		if (caller.backend === "local") {
			completions.push({ value: MEMORY_NAMESPACE, description: "Project memory summary" });
		}
		return completions;
	}
}
