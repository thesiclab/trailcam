/**
 * Host-side handler for the eval `write()` helper's text writes.
 *
 * The JS worker and the Python kernel resolve the helper path themselves and hand the absolute path
 * here, so the write lands through the host session and is journaled as an `eval` write
 * ({@link ToolSession.recordFileChange}), like what `sh()` writes: `commit.draft()` then attributes
 * it to the agent instead of listing it as Unrecorded.
 */
import * as path from "node:path";
import { TouchSession } from "@thesiclab/trailcam-natives";
import { isRecord } from "@thesiclab/trailcam-utils";
import { getFileChangePrivacy } from "../exec/file-change-privacy";
import { ToolError } from "../tools/tool-errors";
import type { FileChange } from "../tools/file-changes";
import { checkEvalCall, type EvalCallOptions } from "./tool-call-check";
import { type CellTouchLog, recordEvalChange } from "./touch-log";

/** Synthetic bridge name reserved for the `write` helper across both runtimes. */
export const EVAL_WRITE_BRIDGE_NAME = "__write__";

/** How long the hooks get for a write from the cleanup code of an interrupted cell, before its kernel is stopped. */
const CLEANUP_CHECK_MS = 4_000;

/**
 * Write `args.content` to the absolute `args.path` (creating parents) and journal the change. With `args.binary`,
 * only check the write: the runtime then writes the bytes itself, and `args.content` is how they read as text.
 *
 * Throws on malformed arguments (non-string content, relative path), when a hook blocks the write, and on filesystem
 * errors.
 */
export async function runEvalWrite(
	args: unknown,
	options: EvalCallOptions & {
		touchLog?: CellTouchLog;
		/** The change, for the eval card; the session's journal records it either way. */
		onFileChange?: (change: FileChange) => void;
	},
): Promise<string> {
	if (!isRecord(args) || typeof args.path !== "string" || typeof args.content !== "string") {
		throw new ToolError("write() expects a path and string content");
	}
	if (!path.isAbsolute(args.path)) throw new ToolError(`write() bridge expects an absolute path: ${args.path}`);
	const { session, onFileChange, touchLog, signal } = options;
	const checked = await checkEvalCall(
		"write",
		`write-${crypto.randomUUID()}`,
		{ path: args.path, content: args.content },
		// Cleanup code of an interrupted cell still writes, so its hooks cannot use the signal that already fired.
		signal?.aborted ? { ...options, signal: AbortSignal.timeout(CLEANUP_CHECK_MS) } : options,
	);
	if (args.binary === true) return args.path;
	const { content } = checked;
	const file = path.resolve(session.cwd, checked.path);
	const snapshot = touchLog
		? await touchLog.beforeWrite(file)
		: session.recordFileChange || onFileChange
			? await TouchSession.snapshot(file, getFileChangePrivacy({ session }))
			: undefined;
	await Bun.write(file, content);
	if (snapshot) {
		for (const change of await snapshot.close()) recordEvalChange(change, session, onFileChange);
	}
	return file;
}
