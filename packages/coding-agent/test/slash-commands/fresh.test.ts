import { describe, expect, it, vi } from "bun:test";
import { SessionManager } from "../../src/session/session-manager";
import { acpSlash, tuiSlash } from "../helpers/codingagen-29";
import { createModeHarness } from "../helpers/tcodingagen19";

describe("/fresh", () => {
	it("awaits the terminal replacement without clearing a draft or falling back to a provider reset", async () => {
		const deferred = Promise.withResolvers<void>();
		const reset = vi.fn();
		const h = tuiSlash({ handleFreshCommand: () => deferred.promise, session: { freshSession: reset } });
		let settled = false;
		const execution = h.run("/fresh").then(result => {
			settled = true;
			return result;
		});
		await Promise.resolve();
		expect(settled).toBe(false);
		deferred.resolve();
		expect(await execution).toBe(true);
		expect(h.composer.clearDraft).not.toHaveBeenCalled();
		expect(reset).not.toHaveBeenCalled();
	});

	it("keeps the existing provider-only reset on the headless interface", async () => {
		const h = acpSlash({ freshSession: () => ({ closedProviderSessions: 1 }) });
		expect(await h.run("/fresh")).toEqual({ consumed: true });
		expect(h.printed()).toContain("1 provider state pruned");
	});

	it.skipIf(process.platform === "win32")("declining keeps the chat, draft and transcript intact", async () => {
		// This fixture owns an original chat, even when bun test was launched from a workspace child.
		const inherited = process.env.TRAILCAM_WORKSPACE_CHILD;
		using _restore = {
			[Symbol.dispose]() {
				if (inherited !== undefined) process.env.TRAILCAM_WORKSPACE_CHILD = inherited;
			},
		};
		delete process.env.TRAILCAM_WORKSPACE_CHILD;
		const h = await createModeHarness({ startTerminal: true });
		try {
			await h.mode.init({ suppressWelcomeIntro: true });
			expect(h.mode.enableLiveWorkspace([])).toBe(true);
			const manager = h.session.sessionManager;
			manager.appendMessage({ role: "user", content: "Synthetic previous conversation", timestamp: 1 });
			await manager.ensureOnDisk();
			const id = manager.getSessionId();
			const file = Bun.file(manager.getSessionFile()!);
			const history = await file.text();
			h.mode.composer.setText("Synthetic unsent draft");
			const confirm = vi.spyOn(h.mode, "showHookConfirm").mockResolvedValue(false);
			const end = vi.spyOn(h.session, "dispose");
			await h.mode.handleFreshCommand();
			expect(confirm.mock.calls[0]?.[1]).toContain("draft and attachments");
			expect(h.mode.composer.text()).toBe("Synthetic unsent draft");
			expect(manager.getSessionId()).toBe(id);
			expect(await file.text()).toBe(history);
			expect(end).not.toHaveBeenCalled();
			expect(h.mode.isShuttingDown).toBe(false);
		} finally {
			await h.dispose();
		}
	});

	it("refuses before touching a chat with no recoverable history", async () => {
		const h = await createModeHarness({ startTerminal: true, sessionManager: dir => SessionManager.inMemory(dir) });
		try {
			await h.mode.init({ suppressWelcomeIntro: true });
			const warn = vi.spyOn(h.mode, "showWarning");
			await h.mode.handleFreshCommand();
			expect(h.session.isDisposed).toBe(false);
			expect(warn).toHaveBeenCalledWith(expect.stringContaining("unchanged"));
		} finally {
			await h.dispose();
		}
	});
});
