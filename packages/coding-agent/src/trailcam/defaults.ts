import type { RawSettings } from "../config/settings";

/**
 * Trailcam's defaults for every session: the split-screen look and eager background delegation.
 * A configured value always wins. Session-only: never materialized as user settings or operator grants.
 * Routine approvals already default to `yolo` in the schema; the task worker role, left unset, runs on
 * the user's own main model.
 */
export function trailcamValue(id: string, configured: unknown, merged: RawSettings): unknown {
	if (configured !== undefined) return configured;
	switch (id) {
		case "tui.screen":
			return "fullscreen";
		case "display.splitToolDetails":
			return (merged.tui as { screen?: string } | undefined)?.screen !== "inline";
		case "display.messageFrames":
		case "hideThinkingBlock":
			return true;
		case "display.toolActivity":
			return "concise";
		case "task.eager":
			return "preferred";
		default:
			return undefined;
	}
}
