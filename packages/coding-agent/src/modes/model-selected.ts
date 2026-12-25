import type { InteractiveModeContext } from "./types";

/** Tell the main session's extensions the person switched its chat model; a focused subagent's switch is not theirs. */
export function reportModelSelected(ctx: Pick<InteractiveModeContext, "focusedAgentId" | "session">): void {
	if (!ctx.focusedAgentId) void ctx.session.extensionRunner?.emit({ type: "model_selected" });
}
