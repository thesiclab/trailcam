import { logger } from "@thesiclab/trailcam-utils";
import { errorMessage } from "@thesiclab/trailcam-utils/type-guards";
import { executablePolicy } from "../../extensibility/executable-policy";
import { handlerScope } from "../../extensibility/extensions/handler-scope";
import type { ExtensionAPI } from "../../extensibility/extensions/types";
import { approvalCacheKeyForPath } from "../../tools/approval-cache";
import { holdReview, hookContents, releaseReview } from "./approval";
import { keepReason } from "./change-reason";
import { hooksFilePath } from "./file";
import { giveReason, lacksReason, reasonOf, targetsOf, touched } from "./protected-files";

interface Call {
	touches: (file: string) => boolean;
	before: Map<string, string | undefined> | undefined;
	reason: string;
}

/**
 * Keeps the reason an agent gives when its call changes hooks.yml or a script a hook names, for the popup that asks
 * about it later. That popup waits while a call with a reason is open.
 */
export function hookReasons(pi: ExtensionAPI, agentDir: string, env: NodeJS.ProcessEnv): void {
	const calls = new Map<string, Call>();
	const session = crypto.randomUUID();
	const end = (id: string) => {
		if (calls.delete(id)) releaseReview(`${session}:${id}`);
	};
	const endAll = () => {
		for (const id of calls.keys()) end(id);
	};
	/** What a readable hooks.yml held: while it is broken, nothing says what the next call changes. */
	let last: Call["before"];
	pi.on("tool_call", async (event, ctx) => {
		if (!executablePolicy) return;
		const targets = await targetsOf(event, ctx.cwd, agentDir);
		// A call that was cancelled meanwhile has already ended.
		if (!targets.length || handlerScope.getStore()?.signal.aborted) return;
		const touches = (file: string) => {
			const listed = [{ path: approvalCacheKeyForPath(file) }];
			return targets.some(target => touched(listed, target) !== undefined);
		};
		const now = hookContents(agentDir, ctx.cwd, env, touches);
		const touchesHooks = touches(hooksFilePath(agentDir));
		if (!now?.size && !touchesHooks) return;
		if (lacksReason(event, ctx)) return { block: true, reason: giveReason };
		if (now && touchesHooks) last = now;
		const reason = reasonOf(event);
		calls.set(event.toolCallId, { touches, before: now ?? last, reason });
		if (reason) await holdReview(`${session}:${event.toolCallId}`);
		return;
	});
	pi.on("tool_result", (event, ctx) => {
		const call = calls.get(event.toolCallId);
		if (!call) return;
		const { touches, before, reason } = call;
		try {
			const after = before && hookContents(agentDir, ctx.cwd, env, touches);
			if (!after) return;
			const changed = [...after].flatMap(([path, sha256]) =>
				sha256 && before.get(path) !== sha256 ? { path, sha256 } : [],
			);
			keepReason(agentDir, changed, reason);
		} catch (error) {
			logger.warn("Could not keep the reason for a changed hook", { error: errorMessage(error) });
		} finally {
			end(event.toolCallId);
		}
	});
	// A call that is blocked, refused or cancelled has no result, but it ends.
	pi.on("tool_execution_end", ({ toolCallId }) => end(toolCallId));
	pi.on("agent_end", endAll);
	pi.on("session_switch", endAll);
	pi.on("session_shutdown", endAll);
}
