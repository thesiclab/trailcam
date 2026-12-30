import { expect, it, spyOn } from "bun:test";
import { createModeHarness } from "../helpers/tcodingagen19";
import { assistantMessage } from "../helpers/tcodingagen17";
import { pressKey } from "../helpers/mode-terminal";
import { SessionManager } from "../../src/session/session-manager";
import * as windows from "../../src/modes/interactive/other-windows";
import { LiveWorkspace } from "../../src/modes/interactive/live-workspace";
import { cfgDisplaySplitToolDetails } from "../../src/modes/settings";

it("Kiosk Enter reveals the live decision and returns focus without approving it", async () => {
	const h = await createModeHarness({ startTerminal: true, terminal: { columns: 80, rows: 30 } });
	const stop = new AbortController();
	try {
		cfgDisplaySplitToolDetails.set(h.mode.settings, true);
		await h.mode.init({ suppressWelcomeIntro: true });
		const places = h.term.frame.places.peek()!;
		places.go("chat");
		h.mode.composer.setText("Unsent draft");
		let settled = false;
		const answer = h.mode
			.showHookConfirm("Use the sample?", "Only the synthetic fixture changes.", { signal: stop.signal })
			.then(v => {
				settled = true;
				return v;
			});
		await h.term.waitFor(rows => rows.some(r => r.includes("Use the sample?")));
		h.term.feed("\x1b[1;2S");
		await h.term.waitFor(
			rows => rows.some(r => r.includes("Waiting on you")) && rows.some(r => r.includes("Reply in Chat")),
		);
		const folded = h.term.frame.woodsFolded.peek();
		h.term.feed("\x1bOR");
		await h.term.waitFor(() => h.term.frame.woodsFolded.peek() !== folded);
		h.term.type("y");
		h.term.paste("yes");
		expect(places.place()).toBe("kiosk");
		h.term.press("enter");
		await h.term.waitFor(rows => places.place() === "chat" && rows.some(r => r.includes("Use the sample?")));
		expect(settled).toBe(false);
		expect(h.mode.composer.text()).toBe("Unsent draft");
		h.term.feed("\x1b[1;2S");
		await h.term.waitFor(rows => rows.some(r => r.includes("Reply in Chat")));
		h.term.press("enter");
		await h.term.waitFor(() => places.place() === "chat");
		h.term.press("enter");
		expect(await answer).toBe(true);
		h.term.feed("\x1b[1;2S");
		await h.term.waitFor(rows => rows.some(r => r.includes("No unanswered questions.")));
	} finally {
		stop.abort();
		await h.dispose();
	}
});

function liveForm(html: string) {
	return createModeHarness({
		startTerminal: true,
		sessionManager: dir => {
			const manager = SessionManager.create(dir, dir);
			manager.appendMessage(
				assistantMessage([{ type: "toolCall", name: "ask", id: "pair", arguments: { html } }], {
					stopReason: "toolUse",
				}),
			);
			return manager;
		},
	});
}

it("refuses a mixed legacy extension form without mounting any dialog", async () => {
	const html = '<form><input name="target" value="prod"><booldeck></booldeck></form>';
	const h = await liveForm(html);
	try {
		await h.mode.init({ suppressWelcomeIntro: true });
		await expect(h.mode.getToolUIContext()!.formDialog!(html)).rejects.toThrow(/named radio group/);
		expect(h.mode.shell.dock.slot("ask").occupied()).toBe(false);
	} finally {
		await h.dispose();
	}
});

it("Kiosk opens the selected live field without submitting", async () => {
	const html = `<form><input><label>First field<input name="first"></label>
		<label>Unavailable<select name="target"><option disabled>Production</option></select></label>
		<label>Second field<input name="second"></label></form>`;
	const h = await liveForm(html);
	const stop = new AbortController();
	try {
		cfgDisplaySplitToolDetails.set(h.mode.settings, true);
		await h.mode.init({ suppressWelcomeIntro: true });
		const places = h.term.frame.places.peek()!;
		places.go("chat");
		let draft: unknown;
		const answer = h.mode.getToolUIContext()!.formDialog!(html, {
			askCallId: "pair",
			signal: stop.signal,
			onAbandon: given => {
				draft = given.data;
			},
		});
		await h.term.waitFor(() => h.mode.shell.dock.slot("ask").occupied());
		h.term.feed("\x1b[1;2S");
		await h.term.waitFor(rows => places.place() === "kiosk" && rows.some(r => r.includes("Second field")));
		expect(h.term.screen().join("\n")).not.toContain("Unavailable");
		pressKey(h.mode.shell, "down");
		pressKey(h.mode.shell, "enter");
		await h.term.waitFor(() => places.place() === "chat");
		expect(h.mode.shell.dock.slot("ask").occupied()).toBe(true);
		pressKey(h.mode.shell, "x");
		stop.abort();
		expect(await answer).toBeUndefined();
		expect(draft).toEqual({ second: "x" });
	} finally {
		stop.abort();
		await h.dispose();
	}
});

it("does not offer a fallback question for a live form with only disabled choices", async () => {
	const html = "<form><label>Target<select name='target'><option disabled>Production</option></select></label></form>";
	const h = await liveForm(html);
	const stop = new AbortController();
	try {
		cfgDisplaySplitToolDetails.set(h.mode.settings, true);
		await h.mode.init({ suppressWelcomeIntro: true });
		h.term.frame.places.peek()!.go("chat");
		const answer = h.mode.getToolUIContext()!.formDialog!(html, { askCallId: "pair", signal: stop.signal });
		await h.term.waitFor(() => h.mode.shell.dock.slot("ask").occupied());
		h.term.feed("\x1b[1;2S");
		await h.term.waitFor(rows => rows.some(r => r.includes("No unanswered questions.")));
		expect(h.term.screen().join("\n")).toContain("NEEDS YOU");
		expect(h.mode.shell.dock.slot("ask").occupied()).toBe(true);
		stop.abort();
		expect(await answer).toBeUndefined();
	} finally {
		stop.abort();
		await h.dispose();
	}
});

it.each([false, true])("refuses a saved Kiosk question owned by another window (workspace: %s)", async workspace => {
	const h = await createModeHarness({ startTerminal: true });
	const probe = spyOn(windows, "readOtherWindows").mockResolvedValue({ open: new Set(["claimed"]), hosts: [] });
	const go = spyOn(LiveWorkspace.prototype, "go");
	try {
		cfgDisplaySplitToolDetails.set(h.mode.settings, true);
		await h.mode.init({ suppressWelcomeIntro: true });
		if (workspace) expect(h.mode.enableLiveWorkspace([])).toBe(true);
		const manager = h.mode.sessionManager,
			id = manager.getSessionId();
		const file = manager.getSessionDir() + "/claimed.jsonl";
		const date = new Date().toISOString();
		await Bun.write(
			file,
			[
				{ type: "session", version: 3, id: "claimed", cwd: h.dir, timestamp: date },
				{
					type: "message",
					id: "q",
					parentId: null,
					timestamp: date,
					message: {
						role: "assistant",
						stopReason: "stop",
						content: [{ type: "text", text: "Which label should I use?" }],
						timestamp: 1,
					},
				},
			]
				.map(e => JSON.stringify(e))
				.join("\n") + "\n",
		);
		const warned = Promise.withResolvers<string>();
		spyOn(h.mode, "showWarning").mockImplementation(text => warned.resolve(text));
		const places = h.term.frame.places.peek()!;
		places.go("kiosk");
		await h.term.waitFor(rows => rows.some(r => r.includes("Saved chats")));
		h.term.type("s");
		await h.term.waitFor(rows => rows.some(r => r.includes("Which label should I use?")));
		h.term.press("enter");
		expect(await warned.promise).toContain("another window");
		expect(manager.getSessionId()).toBe(id);
		expect(go).not.toHaveBeenCalled();
		expect(probe).toHaveBeenCalledWith(["claimed"]);
	} finally {
		probe.mockRestore();
		go.mockRestore();
		await h.dispose();
	}
});

it("resumes a closed form at its original ask with a targeted composer and no live authorization", async () => {
	const h = await createModeHarness({
		session: () => ({ allowSessionModelFallback: true }),
		startTerminal: true,
		terminal: { columns: 80, rows: 30 },
	});
	const probe = spyOn(windows, "readOtherWindows").mockResolvedValue({ open: new Set(), hosts: [] });
	try {
		cfgDisplaySplitToolDetails.set(h.mode.settings, true);
		await h.mode.init({ suppressWelcomeIntro: true });
		const manager = h.mode.sessionManager;
		const file = manager.getSessionDir() + "/palette.jsonl",
			date = new Date().toISOString();
		const base = {
			model: h.model.id,
			provider: h.model.provider,
			api: h.model.api,
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		};
		await Bun.write(
			file,
			[
				{ type: "session", version: 3, id: "palette", cwd: h.dir, timestamp: date },
				{
					type: "message",
					id: "requested",
					timestamp: date,
					parentId: null,
					message: { role: "user", content: "Choose exhibit colors", timestamp: 1 },
				},
				{
					type: "message",
					id: "swatches",
					timestamp: date,
					parentId: "requested",
					message: {
						...base,
						role: "assistant",
						stopReason: "toolUse",
						timestamp: 2,
						content: [
							{
								type: "toolCall",
								name: "ask",
								id: "chips",
								arguments: { html: "<form><label>Which swatch?<input name='swatch'></label></form>" },
							},
						],
					},
				},
				{
					type: "message",
					id: "diagnostic",
					timestamp: date,
					parentId: "swatches",
					message: {
						role: "toolResult",
						toolName: "ask",
						toolCallId: "chips",
						content: [
							{
								type: "text",
								text: "Previous Trailcam process exited before this tool returned; its outcome is unknown.",
							},
						],
						isError: true,
						timestamp: 3,
					},
				},
			]
				.map(e => JSON.stringify(e))
				.join("\n") + "\n",
		);
		const places = h.term.frame.places.peek()!;
		places.go("kiosk");
		await h.term.waitFor(rows => rows.some(r => r.includes("Saved chats")));
		h.term.type("s");
		await h.term.waitFor(rows => rows.some(r => r.includes("Which swatch?")));
		h.term.press("enter");
		await h.term.waitFor(
			() =>
				manager.getSessionId() === "palette" &&
				h.mode.composer.replyTarget.peek()?.decisionId === "swatches:ask:chips:0",
		);
		expect(h.mode.composer.replyTarget.peek()).toMatchObject({ id: "swatches", excerpt: "Which swatch?" });
		expect(h.mode.shell.focused()).toBe(h.mode.composer.field);
		expect(h.mode.shell.dock.slot("approval").occupied()).toBe(false);
		expect(h.mode.shell.dock.slot("ask").occupied()).toBe(false);
	} finally {
		probe.mockRestore();
		await h.dispose();
	}
});
