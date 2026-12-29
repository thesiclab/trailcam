import { logger } from "@oh-my-pi/pi-utils";
import { errorMessage } from "@oh-my-pi/pi-utils/type-guards";
import { executablePolicy } from "../../extensibility/executable-policy";
import type { ExtensionAPI } from "../../extensibility/extensions/types";
import { approvalCacheKeyForPath } from "../../tools/approval-cache";
import { hookContents } from "./approval";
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
 * about it later.
 */
export function hookReasons(pi: ExtensionAPI, agentDir: string, env: NodeJS.ProcessEnv): void {
	const calls = new Map<string, Call>();
	/** What a readable hooks.yml held: while it is broken, nothing says what the next call changes. */
	let last: Call["before"];
	pi.on("tool_call", async (event, ctx) => {
		if (!executablePolicy) return;
		const targets = await targetsOf(event, ctx.cwd, agentDir);
		if (!targets.length) return;
		const touches = (file: string) => {
			const listed = [{ path: approvalCacheKeyForPath(file) }];
			return targets.some(target => touched(listed, target) !== undefined);
		};
		const now = hookContents(agentDir, ctx.cwd, env, touches);
		const touchesHooks = touches(hooksFilePath(agentDir));
		if (!now?.size && !touchesHooks) return;
		if (lacksReason(event, ctx)) return { block: true, reason: giveReason };
		if (now && touchesHooks) last = now;
		calls.set(event.toolCallId, { touches, before: now ?? last, reason: reasonOf(event) });
		return;
	});
	pi.on("tool_result", (event, ctx) => {
		const call = calls.get(event.toolCallId);
		if (!call) return;
		calls.delete(event.toolCallId);
		const { touches, before, reason } = call;
		const after = before && hookContents(agentDir, ctx.cwd, env, touches);
		if (!after) return;
		const changed = [...after].flatMap(([path, sha256]) =>
			sha256 && before.get(path) !== sha256 ? { path, sha256 } : [],
		);
		try {
			keepReason(agentDir, changed, reason);
		} catch (error) {
			logger.warn("Could not keep the reason for a changed hook", { error: errorMessage(error) });
		}
	});
}
