/**
 * Sharpshooter storage layout.
 *
 * Everything lives home-scoped under `<agentDir>/memories/sharpshooter/<bank>/`
 * (a per-project bank id, never the project working tree):
 *
 * - `architecture.md` / `product.md` / `style.md` — the memory files
 * - `queue/<sessionId>/<ts36>-<nonce>.json`        — one queued delta per file
 * - `state.json`                                   — consolidation bookkeeping
 * - `consolidate.lock`                             — cross-process single-writer lock
 */

import * as path from "node:path";
import { getMemoriesDir } from "@oh-my-pi/pi-utils";
import type { SharpshooterState } from "./types";

/** Root for every sharpshooter bank. */
export function sharpshooterRoot(agentDir: string): string {
	return path.join(getMemoriesDir(agentDir), "sharpshooter");
}

/** Bank names stay within 64 characters; a longer one keeps its head and gains a hash of the whole name. */
function limitBankName(name: string): string {
	if (name.length <= 64) return name;
	const hash = Bun.hash(name).toString(36);
	const prefix = name.slice(0, Math.max(1, 63 - hash.length)).replace(/-+$/g, "") || "bank";
	return `${prefix}-${hash}`;
}

/**
 * Stable per-project bank id derived from `cwd` alone: `<sanitized-basename>-<hash of the absolute path>`.
 * Existing banks on disk are named by it, so its output must not change.
 */
export function sharpshooterBankId(cwd: string): string {
	const root = path.resolve(cwd || ".");
	const base = path
		.basename(root)
		.trim()
		.replace(/[^a-zA-Z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return limitBankName(`${base ? limitBankName(base) : "default"}-${Bun.hash(root).toString(36)}`);
}

/** Bank directory for a project. */
export function sharpshooterBankDir(agentDir: string, cwd: string): string {
	return path.join(sharpshooterRoot(agentDir), sharpshooterBankId(cwd));
}

/** Queue root of a bank; one subdirectory per session. */
export function sharpshooterQueueDir(agentDir: string, cwd: string): string {
	return path.join(sharpshooterBankDir(agentDir, cwd), "queue");
}

/** Path of one memory file inside a bank. */
export function sharpshooterMemoryFilePath(agentDir: string, cwd: string, file: string): string {
	return path.join(sharpshooterBankDir(agentDir, cwd), file);
}

/** Advisory lock path guarding consolidation for a bank. */
// withFileLock appends ".lock" itself, so this is the bare stem.
export function sharpshooterLockPath(agentDir: string, cwd: string): string {
	return path.join(sharpshooterBankDir(agentDir, cwd), "consolidate");
}

/** Read a bank's consolidation state; a missing or corrupt file yields the epoch state. */
export async function readSharpshooterState(agentDir: string, cwd: string): Promise<SharpshooterState> {
	try {
		const parsed = (await Bun.file(
			path.join(sharpshooterBankDir(agentDir, cwd), "state.json"),
		).json()) as SharpshooterState;
		if (parsed && typeof parsed === "object" && parsed.v === 1) return parsed;
	} catch {
		// Missing or corrupt state only delays the next consolidation window; start fresh.
	}
	return { v: 1, lastConsolidatedAt: 0 };
}

/** Persist a bank's consolidation state (parent directories auto-created). */
export async function writeSharpshooterState(agentDir: string, cwd: string, state: SharpshooterState): Promise<void> {
	await Bun.write(
		path.join(sharpshooterBankDir(agentDir, cwd), "state.json"),
		`${JSON.stringify(state, null, "\t")}\n`,
	);
}
