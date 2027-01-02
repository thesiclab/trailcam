/** Main-chat input handed back while a subagent is viewed: the editor on screen writes to the subagent. */
import { describe, expect, it, vi } from "bun:test";
import { postmortem } from "@thesiclab/trailcam-utils";
import { useModeHarness } from "../helpers/tcodingagen19";

describe("main-chat input handed back while a subagent is viewed", () => {
	const h = useModeHarness({ terminal: { columns: 120, rows: 32 } });

	const view = (agentId: string | undefined) =>
		Object.defineProperty(h.mode, "focusedAgentId", { configurable: true, get: () => agentId });

	it.each([
		["dropped during setup", () => h.mode.restoreDroppedPrompt({ text: "for the main chat" })],
		["cancelled before it started", () => void h.mode.cancelPendingSubmission()],
	])("a prompt %s waits for the main view", (_name, handBack) => {
		h.mode.startPendingSubmission({ text: "for the main chat" });
		view("Worker");
		h.mode.composer.setText("for the subagent");
		handBack();
		expect(h.mode.composer.expandedText()).toBe("for the subagent");

		h.mode.composer.setText("");
		view(undefined);
		h.mode.restoreHeldInput();
		expect(h.mode.composer.expandedText()).toBe("for the main chat");
	});

	it("is saved in the draft when the user quits", async () => {
		vi.spyOn(postmortem, "quit").mockImplementation(async () => {});
		await h.mode.init();
		const saveDraft = vi.spyOn(h.session.sessionManager, "saveDraft");
		view("Worker");
		h.mode.composer.setText("for the subagent");
		h.mode.restoreDroppedPrompt({ text: "for the main chat" });
		await h.mode.shutdown();
		expect(saveDraft).toHaveBeenCalledWith("for the main chat\n\nfor the subagent");
	});
});
