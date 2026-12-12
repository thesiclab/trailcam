import { isRecord } from "@oh-my-pi/pi-utils";
import type { RawSettings, Settings } from "../config/settings";

export const WORKSHOP_WORKER = "openai-codex/gpt-6.2-astra";
export const WORKER_UNAVAILABLE = `Workshop worker ${WORKSHOP_WORKER} is unavailable. Configure its provider or select another task model in /agents. Chat is still available.`;

/**
 * Trailcam's session-only fallbacks: the split-screen look for everyone, plus the workshop profile's
 * worker, approval and delegation preferences. Never materialize these as user settings or operator grants.
 */
export function trailcamValue(id: string, configured: unknown, merged: RawSettings, workshop: boolean): unknown {
	if (workshop && id === "modelRoles") {
		if (configured === undefined) return { task: WORKSHOP_WORKER };
		if (isRecord(configured) && !Object.hasOwn(configured, "task")) return { ...configured, task: WORKSHOP_WORKER };
	}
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
		case "tools.approvalMode":
			return workshop ? "yolo" : undefined;
		case "task.eager":
			return workshop ? "preferred" : undefined;
		default:
			return undefined;
	}
}

export function usesWorkshopWorker(settings: Settings): boolean {
	return settings.workshopProfile && settings.getModelRoleProvenance("task") === "default";
}
