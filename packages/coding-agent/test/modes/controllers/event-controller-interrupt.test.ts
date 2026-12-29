import { describe, expect, it, vi } from "bun:test";
import { EventController } from "@thesiclab/trailcam-coding-agent/modes/controllers/event-controller";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { AGENT_START, toolStart, useControllerEnv } from "../../helpers/ucodingagen14";

useControllerEnv();

function createContext() {
	const setWorkingMessage = vi.fn();
	const sessionState = { isAborting: false };
	const ctx = createInteractiveModeContext({
		setWorkingMessage,
		session: {
			get isAborting() {
				return sessionState.isAborting;
			},
		},
	});
	return { controller: new EventController(ctx), setWorkingMessage, sessionState };
}

describe("EventController aborted-turn working messages", () => {
	it("suppresses intent-driven working-message updates while aborting and resumes once it clears", async () => {
		const { controller, setWorkingMessage, sessionState } = createContext();
		await controller.handleEvent(AGENT_START);
		setWorkingMessage.mockClear();
		sessionState.isAborting = true;
		await controller.handleEvent(toolStart("late-call", "grep", {}, "Reticulating splines"));
		expect(setWorkingMessage).not.toHaveBeenCalled();

		sessionState.isAborting = false;
		await controller.handleEvent(toolStart("call-2", "grep", {}, "Editing module"));
		expect(setWorkingMessage).toHaveBeenCalledTimes(1);
		expect(setWorkingMessage.mock.calls[0]?.[0]).toContain("Editing module");
	});
});
