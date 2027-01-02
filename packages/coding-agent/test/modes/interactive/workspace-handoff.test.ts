import { afterEach, expect, it, spyOn } from "bun:test";
import { join } from "node:path";
import { signal } from "@thesiclab/trailcam-tui";
import { ExtensionRuntime, loadExtensionFromFactory } from "../../../src/extensibility/extensions/loader";
import { ExtensionRunner } from "../../../src/extensibility/extensions/runner";
import type { Extension } from "../../../src/extensibility/extensions/types";
import { KeybindingsManager, setKeybindings } from "../../../src/config/keybindings/keybindings";
import type { KeybindingsConfig } from "../../../src/config/keybindings/config-file";
import { EventBus } from "../../../src/utils/event-bus";
import * as windows from "../../../src/modes/interactive/other-windows";
import * as listing from "../../../src/session/session-listing";
import { SessionManager } from "../../../src/session/session-manager";
import * as picker from "../../../src/ui/overlays/pickers/session-selector";
import { cfgDisplaySplitToolDetails } from "../../../src/modes/settings";
import { pressKey } from "../../helpers/mode-terminal";
import { createModeHarness } from "../../helpers/tcodingagen19";
import { RelayScreen } from "../../../src/modes/interactive/workspace-screen";
import type { RetainedScreen } from "@thesiclab/trailcam-tui/driver/contract";
import { LiveWorkspace, type ChatSummary, type WorkspaceDraft } from "../../../src/modes/interactive/live-workspace";

const retained: RetainedScreen = { shell: { row: 7, partialLine: false }, vs16Wide: true, imageIds: [132] };
const draft: WorkspaceDraft = { rich: ["new job"], images: [], links: [], audios: [], audioLinks: [] };
const chat: ChatSummary = { id: "child", name: "Child", cwd: process.cwd(), state: "resting", said: "Idle" };
const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const fn of cleanups.splice(0).reverse()) fn();
});

/** Start the next mode with the user's own `bindings`, in the text fields and lists too. */
function useKeys(bindings: KeybindingsConfig): void {
	const keys = KeybindingsManager.inMemory(bindings);
	const create = spyOn(KeybindingsManager, "create").mockImplementation(() => {
		setKeybindings(keys);
		return keys;
	});
	cleanups.push(() => {
		create.mockRestore();
		setKeybindings(KeybindingsManager.inMemory());
	});
}

/** Stall the actual interactive input path, before the session owns the request. */
async function gatedMode() {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let extension: Extension;
	const runtime = new ExtensionRuntime();
	const h = await createModeHarness({
		startTerminal: true,
		setup: async ({ dir }) => {
			extension = await loadExtensionFromFactory(
				pi =>
					pi.on("input", async () => {
						entered.resolve();
						await release.promise;
					}),
				dir,
				new EventBus(),
				runtime,
				"gated-input",
			);
		},
		session: ({ dir, modelRegistry, sessionManager }) => ({
			extensionRunner: new ExtensionRunner([extension], runtime, dir, sessionManager, modelRegistry),
		}),
	});
	cfgDisplaySplitToolDetails.set(h.mode.settings, true);
	await h.mode.init({ suppressWelcomeIntro: true });
	return { h, entered: entered.promise, release: release.resolve };
}

it.each(["admitted", "transform veto", "not admitted", ...(process.platform === "win32" ? [] : ["child exits"])])(
	"keeps startup selection and undo, and acknowledges only after session admission: %s",
	async outcome => {
		const gate = await gatedMode();
		const { h } = gate;
		const source = outcome === "child exits" ? start() : undefined;
		source?.ipc({ kind: "state", chat });
		const priorChild = process.env.TRAILCAM_WORKSPACE_CHILD;
		const priorSend = Object.getOwnPropertyDescriptor(process, "send");
		const reply = Promise.withResolvers<string>();
		const receipts: string[] = [];
		const turn = Promise.withResolvers<boolean>();
		try {
			process.env.TRAILCAM_WORKSPACE_CHILD = "1";
			Object.defineProperty(process, "send", {
				configurable: true,
				value: (msg: { kind: string }) => {
					if (msg.kind.startsWith("draft-")) {
						source?.ipc(msg);
						receipts.push(msg.kind);
						reply.resolve(msg.kind);
					}
				},
			});
			const reached = Promise.withResolvers<() => void>();
			const prompt = spyOn(h.session, "prompt").mockImplementation(async (_text, options) => {
				reached.resolve(options?.onPromptAdmitted ?? (() => {}));
				return turn.promise;
			});
			const composer = h.mode.composer;
			h.mode.shell.focus(composer.field);
			expect(h.mode.enableLiveWorkspace([])).toBe(true);
			if (outcome === "transform veto") composer.setSubmitTransform(() => undefined);
			composer.setText("type");
			composer.setCursor(4);
			composer.insertText("ahead");
			composer.setCursor(3);
			composer.field.fieldSelection!.anchor = 1;
			process.emit("message", { kind: "focus", draft, woodsFolded: false }, undefined);
			if (outcome !== "transform veto") {
				await gate.entered;
				expect(receipts).toEqual([]);
				expect(prompt).not.toHaveBeenCalled();
				if (source) {
					source.exit(1);
					await source.woke;
					expect(source.page()).toBe("home");
					expect(source.restores).toEqual([draft]);
					return;
				}
				gate.release();
				const admit = await reached.promise;
				expect(receipts).toEqual([]);
				if (outcome === "admitted") admit();
				else turn.resolve(false);
			} else gate.release();
			const receipt = await reply.promise;
			if (receipt === "draft-declined") process.emit("message", { kind: "focus", woodsFolded: false }, undefined);
			expect(receipt).toBe(outcome === "admitted" ? "draft-accepted" : "draft-declined");
			expect(prompt.mock.calls.map(([text]) => text)).toEqual(outcome === "transform veto" ? [] : ["new job"]);
			expect(composer.text()).toBe("typeahead");
			expect(composer.cursor()).toBe(3);
			expect(composer.field.fieldSelection!.anchor).toBe(1);
			composer.undo();
			expect(composer.text()).toBe("type");
		} finally {
			gate.release();
			turn.resolve(true);
			await h.dispose();
			if (priorChild === undefined) delete process.env.TRAILCAM_WORKSPACE_CHILD;
			else process.env.TRAILCAM_WORKSPACE_CHILD = priorChild;
			if (priorSend) Object.defineProperty(process, "send", priorSend);
			else Reflect.deleteProperty(process, "send");
		}
	},
);

it("page input cannot send or change a draft waiting in Chat", async () => {
	const h = await createModeHarness({ startTerminal: true });
	try {
		cfgDisplaySplitToolDetails.set(h.mode.settings, true);
		await h.mode.init({ suppressWelcomeIntro: true });
		const prompt = spyOn(h.session, "prompt").mockResolvedValue(true);
		const places = h.term.frame.places.peek()!;
		places.go("chat");
		h.mode.composer.setText("keep this");
		for (const page of ["home", "item17", "memory", "kiosk", "helpers"] as const) {
			places.go(page);
			h.term.type("unlikely text");
			h.term.feed("\x1b[200~not for Chat\x1b[201~");
			h.term.press("enter");
			expect(h.mode.composer.text()).toBe("keep this");
		}
		await h.mode.waitForSubmissionDispatches();
		expect(prompt).not.toHaveBeenCalled();
	} finally {
		await h.dispose();
	}
});

it("Home keeps a tool approval's typing and pastes out of the hidden draft", async () => {
	const h = await createModeHarness({ startTerminal: true });
	const cancel = new AbortController();
	try {
		cfgDisplaySplitToolDetails.set(h.mode.settings, true);
		await h.mode.init({ suppressWelcomeIntro: true });
		const places = h.term.frame.places.peek()!;
		places.go("chat");
		h.mode.composer.setText("unsent chat draft");
		places.go("home");
		const prompt = spyOn(h.session, "prompt").mockResolvedValue(true);
		const answer = h.mode.getToolUIContext()!.approve!(
			{ compact: "Allow test action?", full: "Allow test action?" },
			{ signal: cancel.signal },
		);
		await h.term.waitFor(() => h.mode.shell.dock.slot("approval").occupied());
		pressKey(h.mode.shell, "x");
		h.mode.shell.input({ type: "paste", paste: { text: "never insert" } });
		expect(h.mode.composer.text()).toBe("unsent chat draft");
		expect(h.mode.composerOwner?.owns()).toBe(false);
		await Bun.sleep(550); // Explicit operator decision after the approval's arming delay.
		pressKey(h.mode.shell, "down");
		pressKey(h.mode.shell, "enter");
		expect(await answer).toBe("deny");
		expect(prompt).not.toHaveBeenCalled();
		expect(h.mode.composer.text()).toBe("unsent chat draft");
	} finally {
		cancel.abort();
		await h.dispose();
	}
});

it("Stop on Home withdraws a Chat request before streaming begins", async () => {
	const h = await createModeHarness({ startTerminal: true });
	try {
		cfgDisplaySplitToolDetails.set(h.mode.settings, true);
		await h.mode.init({ suppressWelcomeIntro: true });
		const places = h.term.frame.places.peek()!;
		places.go("chat");
		const submitted = h.mode.startPendingSubmission({ text: "cancel before admission" });
		places.go("home");
		pressKey(h.mode.shell, "escape");
		expect(submitted.cancelled).toBe(true);
		expect(h.mode.hasPendingSubmission()).toBe(false);
		expect(h.mode.composer.text()).toBe("cancel before admission");
	} finally {
		await h.dispose();
	}
});

it("Item 17 dispatches its registered shortcuts, but not Chat-only bindings", async () => {
	const used: string[] = [];
	const runtime = new ExtensionRuntime();
	const extensions: Extension[] = [];
	const h = await createModeHarness({
		startTerminal: true,
		setup: async ({ dir }) => {
			extensions.push(
				await loadExtensionFromFactory(
					pi => {
						pi.registerCommand("approvals", { handler: async () => {} });
						for (const key of ["ctrl+alt+w", "ctrl+alt+x", "ctrl+right"] as const)
							pi.registerShortcut(key, {
								handler: () => {
									used.push(key);
								},
							});
					},
					dir,
					new EventBus(),
					runtime,
					"item17-shortcuts",
				),
			);
			extensions.push(
				await loadExtensionFromFactory(
					pi => {
						pi.registerShortcut("ctrl+alt+z", {
							handler: () => {
								used.push("chat");
							},
						});
					},
					dir,
					new EventBus(),
					runtime,
					"chat-shortcut",
				),
			);
		},
		session: ({ dir, modelRegistry, sessionManager }) => ({
			extensionRunner: new ExtensionRunner(extensions, runtime, dir, sessionManager, modelRegistry),
		}),
	});
	try {
		cfgDisplaySplitToolDetails.set(h.mode.settings, true);
		await h.mode.init({ suppressWelcomeIntro: true });
		h.mode.composer.setText("kept");
		const places = h.term.frame.places.peek()!;
		places.go("home");
		pressKey(h.mode.shell, "ctrl+alt+w");
		places.go("item17");
		for (const k of ["ctrl+alt+w", "ctrl+alt+x", "ctrl+alt+z", "z", "ctrl+right"]) pressKey(h.mode.shell, k);
		await h.term.waitFor(() => used.length >= 3);
		expect(used).toEqual(["ctrl+alt+w", "ctrl+alt+x", "ctrl+right"]);
		expect(places.place()).toBe("item17");
		expect(h.mode.composer.text()).toBe("kept");
	} finally {
		await h.dispose();
	}
});

it("an arrow key the user bound to an app action keeps that action; the others switch tabs", async () => {
	spyOn(KeybindingsManager, "create").mockReturnValue(
		KeybindingsManager.inMemory({ "app.plan.toggle": "ctrl+right" }),
	);
	const h = await createModeHarness({ startTerminal: true });
	try {
		cfgDisplaySplitToolDetails.set(h.mode.settings, true);
		await h.mode.init({ suppressWelcomeIntro: true });
		const plan = spyOn(h.mode, "handlePlanModeCommand").mockResolvedValue(true);
		const places = h.term.frame.places.peek()!;
		places.go("chat");
		h.mode.shell.focus(h.mode.composer.field);
		h.mode.composer.setText("two words");
		pressKey(h.mode.shell, "ctrl+right");
		expect(plan).toHaveBeenCalledTimes(1);
		expect(places.place()).toBe("chat");
		pressKey(h.mode.shell, "ctrl+left");
		expect(places.place()).toBe("home");
		expect(h.mode.composer.text()).toBe("two words");
	} finally {
		await h.dispose();
	}
});

it.each(["input", "approval"])("an arrow key bound to an app-wide action keeps it with the %s focused", async focus => {
	useKeys({
		"app.history.search": "ctrl+left",
		"app.tools.toggleVisibility": "ctrl+right",
		"tui.editor.cursorWordLeft": "alt+b",
		"tui.editor.cursorWordRight": "alt+f",
	});
	const h = await createModeHarness({ startTerminal: true });
	const cancel = new AbortController();
	try {
		cfgDisplaySplitToolDetails.set(h.mode.settings, true);
		await h.mode.init({ suppressWelcomeIntro: true });
		expect(h.mode.enableLiveWorkspace([])).toBe(true);
		const search = spyOn(h.mode, "showHistorySearch").mockImplementation(() => {});
		const places = h.term.frame.places.peek()!;
		places.go("chat");
		let answer: Promise<unknown> | undefined;
		if (focus === "approval") {
			answer = h.mode.getToolUIContext()!.approve!(
				{ compact: "Allow test action?", full: "Allow test action?" },
				{ signal: cancel.signal },
			);
			await h.term.waitFor(() => h.mode.shell.dock.slot("approval").occupied());
			expect(h.mode.shell.focused()).not.toBe(h.mode.composer.field);
		} else h.mode.shell.focus(h.mode.composer.field);
		const before = h.mode.toolActivity;
		pressKey(h.mode.shell, "ctrl+right");
		expect(h.mode.toolActivity).not.toBe(before);
		pressKey(h.mode.shell, "ctrl+left");
		expect(search).toHaveBeenCalledTimes(1);
		expect(places.place()).toBe("chat");
		cancel.abort();
		if (answer) await Promise.allSettled([answer]);
	} finally {
		cancel.abort();
		await h.dispose();
	}
});

it("an arrow pressed just as a question appears switches tabs and never reaches the question", async () => {
	useKeys({ "tui.select.down": ["down", "ctrl+right"] });
	const realNow = Date.now;
	let skipped = 0;
	const clock = spyOn(Date, "now").mockImplementation(() => realNow() + skipped);
	cleanups.push(() => clock.mockRestore());
	const h = await createModeHarness({ startTerminal: true });
	const cancel = new AbortController();
	try {
		cfgDisplaySplitToolDetails.set(h.mode.settings, true);
		await h.mode.init({ suppressWelcomeIntro: true });
		const places = h.term.frame.places.peek()!;
		const ui = h.mode.getToolUIContext()!;
		places.go("chat");
		h.mode.composer.setText("kept words");
		const edited = ui.editor("Edit", "one two", { signal: cancel.signal }, { promptStyle: true });
		await h.term.waitFor(() => h.mode.shell.focused() !== h.mode.composer.field);
		pressKey(h.mode.shell, "ctrl+left");
		expect(places.place()).toBe("home");
		places.go("chat");
		skipped += 600; // Past the half second in which a new question takes no answer.
		pressKey(h.mode.shell, "X");
		pressKey(h.mode.shell, "enter");
		expect(await edited).toBe("one twoX");

		h.mode.composer.setText("kept words");
		const picked = ui.select("Pick", ["Aaa", "Bbb"], { signal: cancel.signal });
		await h.term.waitFor(() => h.mode.shell.focused() !== h.mode.composer.field);
		pressKey(h.mode.shell, "ctrl+right");
		expect(places.place()).toBe("kiosk");
		places.go("chat");
		skipped += 600; // Past the half second in which a new question takes no answer.
		pressKey(h.mode.shell, "enter");
		expect(await picked).toBe("Aaa");
		expect(h.mode.composer.text()).toBe("kept words");
	} finally {
		cancel.abort();
		await h.dispose();
	}
});

it("an open model picker keeps the arrow keys while a question waits", async () => {
	const h = await createModeHarness({ startTerminal: true });
	const cancel = new AbortController();
	try {
		cfgDisplaySplitToolDetails.set(h.mode.settings, true);
		await h.mode.init({ suppressWelcomeIntro: true });
		expect(h.mode.enableLiveWorkspace([])).toBe(true);
		const places = h.term.frame.places.peek()!;
		places.go("chat");
		const answer = h.mode.getToolUIContext()!.approve!(
			{ compact: "Allow test action?", full: "Allow test action?" },
			{ signal: cancel.signal },
		);
		await h.term.waitFor(() => h.mode.shell.dock.slot("approval").occupied());
		h.mode.showModelSelector();
		await h.term.waitFor(() => h.mode.shell.overlays.ownsKeyboard());
		const navigate = spyOn(places, "navigate");
		for (const key of ["alt+right", "alt+left", "ctrl+right", "ctrl+left"]) pressKey(h.mode.shell, key);
		expect(navigate).not.toHaveBeenCalled();
		expect(places.place()).toBe("chat");
		expect(h.mode.shell.overlays.ownsKeyboard()).toBe(true);
		cancel.abort();
		await Promise.allSettled([answer]);
	} finally {
		cancel.abort();
		await h.dispose();
	}
});

async function savedSession(dir: string) {
	const id = Bun.randomUUIDv7();
	const path = join(dir, `${id}.jsonl`);
	await Bun.write(
		path,
		JSON.stringify({ type: "session", version: 3, id, cwd: dir, timestamp: new Date().toISOString() }) + "\n",
	);
	const saved = await listing.readSessionInfo(path);
	if (!saved) throw new Error("Expected saved session");
	return saved;
}

it("keeps the current chat when a History transcript becomes unreadable after listing", async () => {
	const h = await createModeHarness({ startTerminal: true });
	try {
		const saved = await savedSession(h.dir);
		spyOn(windows, "readOtherWindows").mockResolvedValue({ open: new Set(), hosts: [] });
		spyOn(listing, "listRecentSessions").mockResolvedValue([saved]);
		cfgDisplaySplitToolDetails.set(h.mode.settings, true);
		await h.mode.init({ suppressWelcomeIntro: true });
		const id = h.mode.sessionManager.getSessionId();
		const error = Promise.withResolvers<string>();
		spyOn(h.mode, "showError").mockImplementation(text => error.resolve(text));
		const places = h.term.frame.places.peek()!;
		places.go("home");
		await h.term.waitFor(() => places.stand()?.count() === 2);
		await Bun.write(saved.path, "not a session header\n");
		places.stand()!.pick(1);
		h.mode.shell.focus(h.mode.composer.field);
		h.term.press("enter");
		expect(await error.promise).toBeTruthy();
		expect(h.mode.sessionManager.getSessionId()).toBe(id);
		h.term.feed("\x1bOS");
		await h.term.waitFor(() => places.place() === "chat");
	} finally {
		await h.dispose();
	}
});

it("routes /new, /resume and an already-open picker in place after the split is disabled", async () => {
	const h = await createModeHarness({ startTerminal: true });
	try {
		cfgDisplaySplitToolDetails.set(h.mode.settings, true);
		await h.mode.init({ suppressWelcomeIntro: true });
		expect(h.mode.enableLiveWorkspace([])).toBe(true);
		const open = spyOn(LiveWorkspace.prototype, "go").mockReturnValue(true);
		const saved = await savedSession(h.dir);
		spyOn(SessionManager, "listForPicker").mockResolvedValue({
			sessions: [saved],
			complete: Promise.resolve([saved]),
		});
		const selector = Promise.withResolvers<picker.SessionSelectorProps>();
		spyOn(picker, "SessionSelector").mockImplementation(props => {
			selector.resolve(props);
			return [];
		});
		h.mode.showSessionSelector();
		const ready = await selector.promise;
		cfgDisplaySplitToolDetails.set(h.mode.settings, false);
		ready.onSelect(saved);
		await h.term.waitFor(() => h.mode.sessionManager.getSessionId() === saved.id);
		await h.term.waitFor(() => !h.mode.shell.overlays.open());
		expect(h.mode.requestNewLiveChat()).toBe(false);
		expect(h.mode.sessionManager.getSessionId()).toBe(saved.id);
		await h.mode.handleNewCommand();
		const manager = h.mode.sessionManager;
		const id = manager.getSessionId();
		const name = manager.getSessionName();
		const file = manager.getSessionFile()!;
		expect(id).not.toBe(saved.id);
		expect(name).toMatch(/^[A-Z][a-z]+$/);
		await h.mode.handleResumeSession(saved.path);
		expect(manager.getSessionId()).toBe(saved.id);
		expect(manager.getSessionName()).toBeUndefined();
		await h.mode.handleResumeSession(file);
		expect(manager.getSessionId()).toBe(id);
		expect(manager.getSessionName()).toBe(name);
		expect(open).not.toHaveBeenCalled();
	} finally {
		await h.dispose();
	}
});

/** The relay needs a raw-capable stdin; the test runner's is not a terminal. */
function rawStdin() {
	const stdin = process.stdin;
	const raw = Object.getOwnPropertyDescriptor(stdin, "setRawMode");
	Object.defineProperty(stdin, "setRawMode", { configurable: true, value: () => stdin });
	const resume = spyOn(stdin, "resume").mockReturnValue(stdin);
	const pause = spyOn(stdin, "pause").mockReturnValue(stdin);
	cleanups.push(() => {
		resume.mockRestore();
		pause.mockRestore();
		if (raw) Object.defineProperty(stdin, "setRawMode", raw);
		else Reflect.deleteProperty(stdin, "setRawMode");
	});
}

/** An owned child with controllable IPC delivery and exit, independent of rendering and startup speed. */
function start(outputBeforeExit?: string) {
	const pending = Promise.withResolvers<number>();
	const wakes = Promise.withResolvers<void>();
	let page = "home";
	let inherited: RetainedScreen | undefined;
	const restores: WorkspaceDraft[] = [];
	const sends: { kind: string; draft?: WorkspaceDraft }[] = [];
	rawStdin();
	const realSpawn = Bun.spawn;
	const spawn = spyOn(Bun, "spawn").mockReturnValue({
		exitCode: null,
		exited: pending.promise,
		send(msg: (typeof sends)[number]) {
			sends.push(msg);
		},
		kill() {},
	} as never);
	if (outputBeforeExit !== undefined) {
		const forwarded: string[] = [];
		// A real subprocess writes through the workspace's real Bun.Terminal. Interrupt after the
		// bytes of interest reached stdout, not when a second IPC channel predicts they will.
		const reached = Promise.withResolvers<void>();
		const stdout = spyOn(process.stdout, "write").mockImplementation(bytes => {
			forwarded.push(String(Buffer.from(bytes as Uint8Array)));
			if (forwarded.join("").includes(outputBeforeExit)) reached.resolve();
			return true;
		});
		cleanups.push(() => stdout.mockRestore());
		spawn.mockImplementation(((_cmd: unknown, options: { terminal: Bun.Terminal }) => {
			const child = realSpawn(
				[
					process.execPath,
					"-e",
					`process.stdout.write(${JSON.stringify(outputBeforeExit)}); setInterval(() => {}, 60_000)`,
				],
				{ terminal: options.terminal },
			);
			void reached.promise.then(() => child.kill("SIGKILL"));
			cleanups.push(() => child.kill());
			return child;
		}) as typeof Bun.spawn);
	}
	cleanups.push(() => spawn.mockRestore());
	const live = new LiveWorkspace(
		{
			woodsFolded: signal(false),
			async suspend(run, retainedScreen) {
				await run(retained);
				inherited = retainedScreen();
				wakes.resolve();
			},
			showChat() {
				page = "chat";
			},
			showHome() {
				page = "home";
			},
			draft(d, send) {
				if (send) throw new Error("wrong target");
				restores.push(d);
			},
			error() {},
			warning() {},
		},
		[],
	);
	cleanups.push(() => {
		live.dispose();
		pending.resolve(0);
	});
	live.go({ id: chat.id, open: { cwd: chat.cwd, draft } });
	const options = spawn.mock.calls[0]?.[1] as { ipc: (msg: unknown) => void; env: Record<string, string> } | undefined;
	if (!options?.ipc) throw new Error("child did not start");
	return {
		live,
		inherited: () => inherited,
		env: options.env,
		spawnScreen: JSON.parse(options.env.TRAILCAM_WORKSPACE_SCREEN!),
		page: () => page,
		ipc: options.ipc,
		sends,
		restores,
		exit: pending.resolve,
		woke: wakes.promise,
	};
}

it.skipIf(process.platform === "win32")(
	"restores the original Home draft when the child exits after focus but before accepting",
	async () => {
		const h = start();
		h.ipc({ kind: "state", chat });
		h.ipc({ kind: "state", chat: { ...chat, said: "Ready" } });
		expect(h.sends.filter(msg => msg.draft)).toHaveLength(1);
		h.exit(1);
		await h.woke;
		expect(h.restores).toEqual([draft]);
		expect(h.spawnScreen).toEqual(retained);
		expect(h.env.TRAILCAM_WORKSPACE_BEHIND).toBe("0");
		expect(h.inherited()).toEqual(retained);
		expect(h.page()).toBe("home");
	},
);

it.skipIf(process.platform === "win32")(
	"does not restore a second copy of an accepted request when its owner closes",
	async () => {
		const h = start();
		h.ipc({ kind: "state", chat });
		h.ipc({ kind: "draft-accepted" });
		h.exit(0);
		await h.woke;
		expect(h.restores).toEqual([]);
	},
);

it.skipIf(process.platform === "win32")(
	"a rejecting child stays open with its own editor; the source gets the request back on Home",
	async () => {
		const h = start();
		h.ipc({ kind: "state", chat });
		h.ipc({ kind: "draft-declined", screen: retained });
		await h.woke;
		expect(h.live.otherCount).toBe(1);
		expect(h.page()).toBe("home");
		expect(h.restores).toEqual([draft]);
	},
);

it.skipIf(process.platform === "win32")(
	"does not adopt the shell when a child dies partway through re-entering fullscreen",
	async () => {
		const h = start("\x1b[?1049l\x1b[?1049");
		await h.woke;
		expect(h.inherited()).toBeUndefined();
		expect(h.restores).toEqual([draft]);
	},
);

/** Chats the agent opens, with each child's IPC, exit and start timer under the test's control. */
function behind() {
	rawStdin();
	const children: {
		exit: (code: number) => void;
		sends: { kind: string; [key: string]: unknown }[];
		killed: number;
	}[] = [];
	const errors: string[] = [];
	const warnings: string[] = [];
	const printed: string[] = [];
	let suspended = 0;
	const spawn = spyOn(Bun, "spawn").mockImplementation((() => {
		const exited = Promise.withResolvers<number>();
		const child: (typeof children)[number] = { exit: exited.resolve, sends: [], killed: 0 };
		children.push(child);
		return {
			exitCode: null,
			exited: exited.promise,
			send: (msg: (typeof child.sends)[number]) => void child.sends.push(msg),
			kill: () => void child.killed++,
		};
	}) as never);
	const stdout = spyOn(process.stdout, "write").mockImplementation(text => {
		printed.push(String(text));
		return true;
	});
	const timeouts = spyOn(globalThis, "setTimeout");
	const cleared = spyOn(globalThis, "clearTimeout");
	const live = new LiveWorkspace(
		{
			woodsFolded: signal(false),
			async suspend() {
				suspended++;
			},
			showChat() {},
			showHome() {},
			draft() {},
			error: message => void errors.push(message),
			warning: message => void warnings.push(message),
		},
		[],
	);
	cleanups.push(() => {
		live.dispose();
		for (const child of children) child.exit(0);
		for (const [i, call] of timeouts.mock.calls.entries())
			if (call[1] === 60_000) clearTimeout(timeouts.mock.results[i]!.value);
		for (const spy of [spawn, stdout, timeouts, cleared]) spy.mockRestore();
	});
	live.update({ ...chat, id: "root" });
	const latest = () => {
		const options = spawn.mock.calls.at(-1)![1] as unknown as {
			ipc: (msg: unknown) => void;
			env: Record<string, string>;
		};
		const id = options.env.TRAILCAM_WORKSPACE_SESSION_ID!;
		const child = children.at(-1)!;
		const at = timeouts.mock.calls.findLastIndex(call => call[1] === 60_000);
		return {
			id,
			env: options.env,
			ipc: options.ipc,
			child,
			focused: () => child.sends.filter(msg => msg.kind === "focus").length,
			state: (cwd = chat.cwd) => options.ipc({ kind: "state", chat: { ...chat, id, cwd } }),
			timer: { fire: () => (timeouts.mock.calls[at]![0] as () => void)(), handle: timeouts.mock.results[at]?.value },
			async exit(code: number) {
				child.exit(code);
				await Bun.sleep(0);
			},
		};
	};
	return {
		live,
		children,
		errors,
		warnings,
		printed,
		cleared,
		suspended: () => suspended,
		open(cwd = chat.cwd) {
			expect(live.openBehind(cwd)).toBe(true);
			return latest();
		},
		/** /fresh in the original chat: its replacement is a child, and the root only relays. */
		async fresh() {
			let ended = false;
			void live.replaceHere(chat.cwd, async () => true).then(() => (ended = true));
			await Bun.sleep(0);
			const front = latest();
			front.state();
			return {
				...front,
				ended: () => ended,
				open(cwd = chat.cwd) {
					front.ipc({ kind: "open-behind", cwd });
					return latest();
				},
			};
		},
	};
}

it.skipIf(process.platform === "win32")(
	"opens the agent's chats without giving up the terminal, and lists each once it has parked",
	() => {
		const h = behind();
		const first = h.open();
		const second = h.open();
		expect(first.env.TRAILCAM_WORKSPACE_BEHIND).toBe("1");
		expect(first.env.PI_TUI_NATIVE).toBe("0");
		const ids = () => h.live.chats.peek().map(c => c.id);
		first.state();
		expect(ids()).toEqual(["root"]);
		first.ipc({ kind: "behind-ready" });
		second.state();
		second.ipc({ kind: "behind-ready" });
		expect(ids()).toEqual(["root", first.id, second.id]);
		// A chat in front of a parked root can ask too.
		first.ipc({ kind: "open-behind", cwd: chat.cwd });
		expect(h.children).toHaveLength(3);
		expect(h.suspended()).toBe(0);
	},
);

it.skipIf(process.platform === "win32")("warns about a background chat that closes before it is ready", async () => {
	const h = behind();
	const child = h.open();
	child.ipc({ kind: "launch-error", reason: "no-broker" });
	await child.exit(1);
	expect(h.warnings).toEqual(["Could not confirm exclusive ownership. This chat was not opened."]);
	expect(h.errors).toEqual([]); // An error would clear the running turn's working indicator.
	expect(h.live.otherCount).toBe(0);
	expect(h.suspended()).toBe(0);
});

it.skipIf(process.platform === "win32")(
	"stops a background chat that never gets ready, but not a ready one",
	async () => {
		const h = behind();
		const ready = h.open();
		ready.state();
		ready.ipc({ kind: "behind-ready" });
		expect(h.cleared.mock.calls.some(call => call[0] === ready.timer.handle)).toBe(true);
		const stuck = h.open();
		stuck.timer.fire();
		expect(stuck.child.killed).toBe(1);
		await stuck.exit(129);
		expect(h.warnings).toEqual([expect.stringContaining("did not start in the background")]);
	},
);

it.skipIf(process.platform === "win32")("tells the sibling in front about a failed background chat", async () => {
	const h = behind();
	const front = await h.fresh();
	const child = front.open();
	await child.exit(1);
	expect(front.child.sends.filter(msg => msg.kind === "error")).toEqual([
		{ kind: "error", message: "The new chat closed before it was ready (exit 1)." },
	]);
	expect(h.warnings).toEqual([]);
});

it.skipIf(process.platform === "win32")(
	"tells siblings which folders starting chats use, until they are listed",
	async () => {
		const h = behind();
		const front = await h.fresh();
		const folders = () => front.child.sends.filter(msg => msg.kind === "list").at(-1)!.starting;
		const child = front.open("/");
		expect(folders()).toEqual(["/"]);
		child.state("/");
		expect(folders()).toEqual(["/"]);
		child.ipc({ kind: "behind-ready" });
		expect(folders()).toEqual([]);
	},
);

it.skipIf(process.platform === "win32")("gives the terminal to a starting chat only once it can take it", async () => {
	const h = behind();
	const front = await h.fresh();
	const child = front.open();
	child.state();
	await front.exit(0); // The only other chat quits first.
	expect(child.focused()).toBe(0);
	expect(front.ended()).toBe(false);
	child.ipc({ kind: "behind-ready" });
	expect(child.focused()).toBe(1);
});

it.skipIf(process.platform === "win32")(
	"a closing chat hands its screen to the next chat before it quits",
	async () => {
		const h = behind();
		const front = await h.fresh();
		const next = front.open();
		next.state();
		next.ipc({ kind: "behind-ready" });
		front.ipc({ kind: "closing", screen: retained });
		expect(next.child.sends.filter(msg => msg.kind === "focus")).toEqual([
			expect.objectContaining({ screen: retained }),
		]);
		expect(front.child.sends.at(-1)).toEqual({ kind: "slot-released" });
		expect(h.live.chats.peek().map(c => c.id)).toEqual([next.id]);
		await front.exit(1); // Its late exit takes nothing from the chat now in front.
		expect(next.focused()).toBe(1);
		expect(h.printed.join("")).toBe("");
	},
);

it.skipIf(process.platform === "win32")("the last chat keeps the terminal while it closes", async () => {
	const h = behind();
	const front = await h.fresh();
	front.ipc({ kind: "closing", screen: retained });
	expect(front.child.sends.at(-1)).toEqual({ kind: "slot-released" });
	expect(h.live.chats.peek().map(c => c.id)).toEqual([front.id]);
	expect(front.ended()).toBe(false);
	await front.exit(0);
	expect(front.ended()).toBe(true);
});

it.skipIf(process.platform === "win32")("prefers a ready chat over one that is still starting", async () => {
	const h = behind();
	const front = await h.fresh();
	const starting = front.open();
	const ready = front.open();
	ready.state();
	ready.ipc({ kind: "behind-ready" });
	await front.exit(0);
	expect([starting.focused(), ready.focused()]).toEqual([0, 1]);
});

it.skipIf(process.platform === "win32")("ends the workspace when the last, still starting chat closes", async () => {
	const h = behind();
	const front = await h.fresh();
	const child = front.open();
	await front.exit(0);
	await child.exit(1);
	expect(front.ended()).toBe(true);
	expect(h.printed.join("")).toContain("Chat closed before it was ready (exit 1).");
});

it("recovers the physical screen after an interrupted editor repaint, including split PTY reads", () => {
	const relay = new RelayScreen();
	const feed = (s: string) => {
		for (const byte of Buffer.from(s)) relay.observe(Uint8Array.of(byte));
	};
	feed("\x1b[?1049l"); // The editor has the shell.
	feed("\x1b[?1049"); // The child died before forwarding the enable byte.
	expect(relay.alternate).toBe(false);
	feed("h");
	expect(relay.alternate).toBe(true);
	feed("\x1bPtmux;\x1b\x1b[?1049l\x1b\\"); // A quoted payload is not a physical screen switch.
	expect(relay.alternate).toBe(true);
	feed("\x1b[?25;1049l");
	expect(relay.alternate).toBe(false);
});
