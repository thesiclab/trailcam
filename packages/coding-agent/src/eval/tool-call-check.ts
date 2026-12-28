/**
 * The session's `tool_call` hooks for eval's own `write()` and `sh()`, which do the work of the write and bash tools
 * without calling them.
 */
import type { ToolSession } from "../tools";
import { withBridgeTimeoutPause } from "./bridge-timeout";
import type { JsStatusEvent } from "./js/shared/types";

export interface EvalCallOptions {
	session: ToolSession;
	signal?: AbortSignal;
	/** Enclosing eval call. */
	parentToolCallId?: string;
	emitStatus?: (event: JsStatusEvent) => void;
}

/** Returns the input to use, which a hook can replace. Throws the hook's reason when it blocks the call. */
export async function checkEvalCall<T extends Record<string, unknown>>(
	toolName: "write" | "bash",
	toolCallId: string,
	input: T,
	{ session, signal, parentToolCallId, emitStatus }: EvalCallOptions,
): Promise<T> {
	const check = session.checkToolCall;
	if (!check) return input;
	// Hooks see known secrets masked, as in the calls of the tools.
	const secrets = session.getToolContext?.()?.toolSecrets;
	const seen = secrets?.sanitizeArguments(input, toolName) ?? input;
	// A hook can wait for the person; the cell's timeout does not run meanwhile.
	const replaced = await withBridgeTimeoutPause(
		emitStatus,
		() => check({ toolName, toolCallId, parentToolCallId, input: seen }, signal),
		{ keepTime: true },
	);
	return { ...input, ...(replaced && (secrets?.prepareArguments(replaced, toolName) ?? replaced)) };
}
