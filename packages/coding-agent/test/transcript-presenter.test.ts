import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@thesiclab/trailcam-agent-core";
import { ModelRegistry } from "@thesiclab/trailcam-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@thesiclab/trailcam-coding-agent/config/settings";
import type { AssistantMessage } from "@thesiclab/trailcam-ai";
import type {
	Extension,
	ExtensionError,
	ExtensionFactory,
	TranscriptBlock,
	TranscriptPresentation,
} from "@thesiclab/trailcam-coding-agent/extensibility/extensions";
import { generateRoomKey, importRoomKey } from "@thesiclab/trailcam-coding-agent/collab/crypto";
import { CollabGuestLink } from "@thesiclab/trailcam-coding-agent/collab/guest";
import { COLLAB_PROTO, type CollabFrame, formatCollabLink } from "@thesiclab/trailcam-coding-agent/collab/protocol";
import { CollabSocket } from "@thesiclab/trailcam-coding-agent/collab/relay-client";
import * as bashExecutor from "@thesiclab/trailcam-coding-agent/exec/bash-executor";
import {
	ExtensionRuntime,
	loadExtensionFromFactory,
} from "@thesiclab/trailcam-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@thesiclab/trailcam-coding-agent/extensibility/extensions/runner";
import { cfgExtensionTranscriptPresenters } from "@thesiclab/trailcam-coding-agent/extensibility/settings";
import { InteractiveMode } from "@thesiclab/trailcam-coding-agent/modes/interactive-mode";
import {
	cfgDisplayMessageFrames,
	cfgDisplaySplitToolDetails,
	cfgDisplayToolActivity,
	cfgTuiCopyOnSelect,
	cfgTuiMouse,
} from "../src/modes/settings";
import { AgentSession } from "@thesiclab/trailcam-coding-agent/session/agent-session";
import { AuthStorage } from "@thesiclab/trailcam-coding-agent/session/auth-storage";
import { SessionManager } from "@thesiclab/trailcam-coding-agent/session/session-manager";
import { EventBus } from "@thesiclab/trailcam-coding-agent/utils/event-bus";
import { createTestTerminal } from "@thesiclab/trailcam-tui/testing/terminal";
import { currentTheme } from "@thesiclab/trailcam-tui/theme/runtime";
import { TempDir } from "@thesiclab/trailcam-utils";
import * as piUtils from "@thesiclab/trailcam-utils";
import type { Rule } from "../src/capability/rule";
import type { PendingTool } from "../src/modes/types";
import { initTheme } from "../src/ui/theme/service";
import * as clipboard from "../src/utils/clipboard";
import { nativeShell } from "./helpers/native-shell";
import { createModeTerminal, type ModeTerminal, renderRows, transcriptText } from "./helpers/mode-terminal";
import { withUpstreamLook } from "./helpers/upstream-look";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./collab/helpers/in-memory-relay";

const USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

describe("extension transcript presenters", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let mode: InteractiveMode;
	let term: ModeTerminal;
	let eventBus: EventBus;
	let modelRegistry: ModelRegistry;

	beforeAll(() => {
		initTheme();
	});

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = TempDir.createSync("pi-transcript-presenter-");
		withUpstreamLook(await Settings.init({ inMemory: true, cwd: tempDir.path() }));
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		// Leaving a collab guest restores the local session's model, which needs auth for its provider.
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 to exist in registry");
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: withUpstreamLook(Settings.isolated()),
			modelRegistry,
		});
		term = createModeTerminal({ columns: 120, rows: 32 });
		eventBus = new EventBus();
		mode = new InteractiveMode(session, "test", () => {}, undefined, undefined, eventBus, term.frame);
		// Presenters are opt-in; every test but the opt-in one runs with them on.
		cfgExtensionTranscriptPresenters.set(mode.settings, true);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		mode?.stop();
		await mode?.shell.stop();
		term?.dispose();
		await session?.dispose();
		authStorage?.close();
		tempDir?.removeSync();
		resetSettingsForTest();
	});

	/** Load `factories` as extensions (in this load order) through the real API, and install their runner. */
	const installExtensions = (...factories: ExtensionFactory[]) => installExtensionsOn(session, ...factories);

	/** {@link installExtensions} for the session `target`. */
	async function installExtensionsOn(
		target: AgentSession,
		...factories: ExtensionFactory[]
	): Promise<{ runner: ExtensionRunner; extensions: Extension[]; errors: ExtensionError[] }> {
		const runtime = new ExtensionRuntime();
		const extensions: Extension[] = [];
		for (const [index, factory] of factories.entries()) {
			extensions.push(
				await loadExtensionFromFactory(factory, tempDir.path(), eventBus, runtime, `/ext/${index}.ts`),
			);
		}
		const runner = new ExtensionRunner(
			extensions,
			runtime,
			tempDir.path(),
			target.sessionManager,
			modelRegistry,
			mode.settings,
		);
		const errors: ExtensionError[] = [];
		runner.onError(error => errors.push(error));
		Object.defineProperty(target, "extensionRunner", { configurable: true, get: () => runner });
		return { runner, extensions, errors };
	}

	function presenter(present: (block: TranscriptBlock) => TranscriptPresentation): ExtensionFactory {
		return pi => {
			pi.registerTranscriptPresenter(present);
		};
	}

	/** Compact tool calls as `ROW-<id>`, unless `hide(block)` hides them. */
	const toolRows = (hide: (block: TranscriptBlock) => boolean = () => false) =>
		presenter(block =>
			block.type !== "toolCall" ? undefined : hide(block) ? "hidden" : { compact: { label: `ROW-${block.id}` } },
		);
	/** Hides a tool call once its result says `LATE`. */
	const lateHidden = (block: TranscriptBlock) =>
		JSON.stringify(block.type === "toolCall" ? (block.result?.content ?? []) : []).includes("LATE");
	const nextTick = () => {
		const tick = Promise.withResolvers<void>();
		setImmediate(tick.resolve);
		return tick.promise;
	};

	function assistant(
		content: AssistantMessage["content"],
		stopReason: AssistantMessage["stopReason"],
		timestamp: number,
	) {
		return {
			role: "assistant",
			content,
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason,
			usage: USAGE,
			timestamp,
		} satisfies AssistantMessage;
	}

	/** One model `name` call (`id`) in `target`'s session, whose result reads `<resultPrefix>-<id>`. */
	function appendCall(
		name: string,
		id: string,
		args: Record<string, unknown>,
		resultPrefix: string,
		timestamp: number,
		target = session,
	): void {
		target.sessionManager.appendMessage(
			assistant([{ type: "toolCall", id, name, arguments: args }], "toolUse", timestamp),
		);
		target.sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: id,
			toolName: name,
			content: [{ type: "text", text: `${resultPrefix}-${id}` }],
			isError: false,
			timestamp: timestamp + 1,
		});
	}

	/** One model `bash` call (`id`) whose output reads `OUTPUT-<id>`. */
	const appendToolCall = (id: string, timestamp: number, target = session) =>
		appendCall("bash", id, { command: `echo ${id}` }, "OUTPUT", timestamp, target);
	const appendReply = (text: string, timestamp: number) =>
		session.sessionManager.appendMessage(assistant([{ type: "text", text }], "stop", timestamp));
	const appendCustom = (customType: string, details: unknown, timestamp: number) =>
		session.sessionManager.appendMessage({
			role: "custom",
			customType,
			content: "body",
			display: true,
			details,
			timestamp,
		});

	/** "First reply.", then `body`, then twenty filler replies on a 12-row screen, so `body` scrolls into history. */
	function pushIntoScrollback(body: () => void): void {
		appendReply("First reply.", 1);
		body();
		for (let index = 0; index < 20; index++) appendReply(`Filler paragraph ${index}.`, 100 + index);
		term.resize(120, 12);
	}

	async function start(): Promise<void> {
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();
	}

	/** {@link start}, then replay the session's transcript. */
	async function startRendered(): Promise<void> {
		await start();
		await mode.renderInitialMessages();
	}

	const chat = () => transcriptText(mode.shell);
	/** `text` contains every `shown` string and none of `hidden`. */
	function expectText(text: string, shown: string[], hidden: string[] = []): void {
		for (const part of shown) expect(text).toContain(part);
		for (const part of hidden) expect(text).not.toContain(part);
	}
	const screen = () => term.screen().join("\n");
	/** Column of the line between the chat and the tool pane, -1 without a pane beside the chat. */
	const dividerOf = (rows: readonly string[]) =>
		rows.find(row => row.includes("│  Tool calls"))?.indexOf("│  Tool calls") ?? -1;
	/** Where that line stands in a window of `width`, from 140 columns on. */
	const dividerAt = (width: number) => (width < 140 ? -1 : Math.floor((width - 9) / 2) + 4);

	it("pins each read across resize without moving the draft or revealing hidden calls", async () => {
		cfgDisplaySplitToolDetails.set(mode.settings, true);
		await installExtensions(
			presenter(block => (block.type === "toolCall" && block.id === "hidden" ? "hidden" : undefined)),
		);
		term.resize(160, 32);
		appendCall("read", "first", { path: "first.txt", i: "First read" }, "First body", 1000);
		appendCall("read", "second", { path: "second.txt", i: "Second read" }, "Second body", 2000);
		appendCall("bash", "hidden", { command: "private-token" }, "Hidden body", 3000);
		await startRendered();
		const shown = (text: string) => term.screen().some(row => row.includes(text));
		await term.waitFor(() => shown("Second body"));
		const left = term
			.screen()
			.map(row => row.slice(0, 79))
			.join("\n");
		expectText(left, ["First read", "Second read"], ["First body", "Second body", "← Assistant"]);
		expectText(screen(), ["Tool calls, live"], ["private-token", "Hidden body"]);
		const firstLine = "a".repeat(50);
		const draft = `${firstLine}\nsecond line`;
		term.paste(draft);
		await term.waitFor(() => shown(firstLine) && shown("second line"));
		const focus = mode.shell.surface.focused();
		const wide = term.screen();
		// The input stands under the chat only: the pane runs down beside it to the line under it.
		const draftRow = wide.findIndex(row => row.includes(firstLine));
		expect(wide[draftRow]!.indexOf("│")).toBe(dividerOf(wide));
		expect(wide.findIndex(row => row.includes("┴"))).toBe(draftRow + 2);
		term.mouse({ x: 5, y: term.screen().findIndex(row => row.includes("First read")) });
		await term.waitFor(() => shown("Pinned: read") && !shown("Second body"));
		expect(screen()).toContain("First body");
		term.resize(70, 24);
		await term.waitFor(() => shown("First body"));
		await term.waitFor(() => shown("second line"));
		term.feed("\x1b[17~"); // F6: chat on a narrow screen.
		await term.waitFor(() => shown("Second read") && !shown("First body"));
		term.resize(160, 32);
		await term.waitFor(() => shown("Pinned: read"));
		term.feed("\x1b[20~"); // F9: follow live.
		await term.waitFor(() => shown("Second body"));
		await term.waitFor(() => shown(firstLine));
		expect(mode.shell.surface.focused()).toBe(focus);
		term.type("!");
		await term.waitFor(() => shown("second line!"));
		expect(mode.composer.text()).toBe(`${draft}!`);
		cfgDisplayToolActivity.set(mode.settings, "hidden");
		await term.waitFor(() => shown("Every tool call shows here"));
		expectText(screen(), [], ["Second body", "Second read", "private-token", "Hidden body"]);
	});

	it("routes wheel reports to the hovered pane without pinning short calls or moving the draft", async () => {
		cfgDisplaySplitToolDetails.set(mode.settings, true);
		term.resize(160, 18);
		for (let i = 0; i < 24; i++)
			appendCall("read", `call-${i}`, { path: `file-${i}`, i: `Chat ${i}` }, `Body ${i}`, i * 2);
		await startRendered();
		term.type("draft");
		await term.waitFor(rows => rows.some(row => row.includes("Body 23")) && rows.some(row => row.includes("draft")));
		const focus = mode.shell.surface.focused();
		const wheel = (x: number, down: boolean, n = 1) => term.feed(`\x1b[<${down ? 65 : 64};${x};8M`.repeat(n));
		const pane = (side: "left" | "right") => {
			const rows = term.screen();
			return rows
				.slice(
					0,
					rows.findIndex(row => row.includes("┴")),
				)
				.map(row => (side === "left" ? row.slice(0, 79) : row.slice(79)))
				.join("\n");
		};
		const chatTail = pane("left");
		expect(chatTail).not.toContain("Chat 0");
		wheel(80, false, 400); // First column of details, past the top.
		await term.waitFor(() => pane("right").includes("Body 0"));
		expect(pane("right")).not.toContain("Pinned:");
		expect(pane("left")).toBe(chatTail);
		const detailsTop = pane("right");
		wheel(79, false, 200); // Last column of chat.
		await term.waitFor(() => pane("left").includes("Chat 0"));
		expect(pane("right")).toBe(detailsTop);
		const chatTop = pane("left");
		wheel(80, true, 400);
		await term.waitFor(() => pane("right").includes("Tool calls, live") && pane("right").includes("Body 23"));
		expect(pane("left")).toBe(chatTop);
		// Column 75 used to belong to chat; after resizing to 141 columns it belongs to details.
		term.resize(141, 18);
		await term.waitFor(rows => dividerOf(rows) === dividerAt(141));
		wheel(75, false, 400);
		await term.waitFor(rows => rows.some(row => row.slice(70).includes("Body 0")));
		term.feed("\x1b[20~"); // F9 resumes following without requiring a pin.
		await term.waitFor(rows => rows.some(row => row.slice(70).includes("Body 23")));
		expect(screen()).toContain("Tool calls, live");
		expect(mode.shell.surface.focused()).toBe(focus);
		term.type("!");
		await term.waitFor(() => mode.composer.text() === "draft!");
	});

	it("keeps the completion menu open and the draft when wide details are hidden", async () => {
		cfgDisplaySplitToolDetails.set(mode.settings, true);
		term.resize(160, 32);
		appendCall("read", "one", { path: "one.txt", i: "Read sample" }, "Sample body", 1);
		await startRendered();
		term.type("/sett");
		await term.waitFor(rows => rows.some(row => row.includes("Open settings menu")));
		expect(dividerOf(term.screen())).toBe(dividerAt(160));
		term.feed("\x1b[17~"); // F6 hides details without closing completions.
		await term.waitFor(rows => !rows.some(row => row.includes("Tool calls, live")));
		expect(mode.composer.text()).toBe("/sett");
		expect(screen()).toContain("Open settings menu");
	});

	it("keeps a detached reader and composer in place while a parallel call grows and fails", async () => {
		cfgDisplaySplitToolDetails.set(mode.settings, true);
		cfgDisplayMessageFrames.set(mode.settings, true);
		pushIntoScrollback(() => appendReply("Anchored reply", 2));
		term.resize(160, 12);
		await startRendered();
		const make = (id: string) =>
			mode.presentToolCall({
				id,
				name: "read",
				args: { path: `${id}.txt`, i: id },
				cwd: tempDir.path(),
				tool: undefined,
			});
		const first = make("first");
		const second = make("second");
		first.setExecutionStarted("first");
		second.setExecutionStarted("second");
		second.updateResult({ content: [{ type: "text", text: "second settled" }] }, false, "second");
		mode.shell.scrollTranscript("start");
		await term.waitFor(rows => rows.some(row => row.includes("First reply.")));
		const reading = () =>
			term
				.screen()
				.slice(0, 4)
				.map(row => row.slice(0, 76));
		const before = reading();
		const focus = mode.shell.surface.focused();
		first.updateResult(
			{ content: [{ type: "text", text: "progress line\n".repeat(50) + "live tail" }] },
			true,
			"first",
		);
		await term.waitFor(rows => rows.some(row => row.slice(79).includes("live tail")));
		expect(reading()).toEqual(before);
		first.updateResult({ content: [{ type: "text", text: "failure detail" }], isError: true }, false, "first");
		await term.waitFor(rows => rows.some(row => row.slice(79).includes("failure detail")));
		expect(reading()).toEqual(before);
		expect(mode.shell.surface.focused()).toBe(focus);
	});

	it("keeps the reading position when a message is sent, until the down arrow is clicked", async () => {
		cfgDisplaySplitToolDetails.set(mode.settings, true);
		pushIntoScrollback(() => {});
		term.resize(160, 12);
		await startRendered();
		const sent = mode.getUserInput();
		mode.shell.scrollTranscript("start");
		await term.waitFor(rows => rows.some(row => row.includes("First reply.")));
		// The chat's text only: the scrollbar's thumb beside it shrinks as the transcript grows.
		const reading = () =>
			term
				.screen()
				.slice(0, 4)
				.map(row => row.slice(0, 70));
		const before = reading();
		term.type("My first answer");
		term.press("enter");
		expect((await sent).text).toBe("My first answer");
		await term.settle();
		expect(mode.composer.text()).toBe("");
		expect(reading()).toEqual(before);
		const arrow = term.screen().findIndex(row => row.includes("↓ │"));
		expect(arrow).toBeGreaterThanOrEqual(0);
		const row = term.screen()[arrow]!;
		const column = Bun.stringWidth(row.slice(0, row.indexOf("↓") + 1));
		term.feed(`\x1b[<0;${column};${arrow + 1}M\x1b[<0;${column};${arrow + 1}m`);
		await term.waitFor(rows => rows.some(row => row.includes("My first answer")));
		// At the end again, so the next message is followed.
		const next = mode.getUserInput();
		term.type("My second answer");
		term.press("enter");
		expect((await next).text).toBe("My second answer");
		await term.waitFor(rows => rows.some(row => row.includes("My second answer")));
	});

	it("brings a `!` command into view, because it can ask for input", async () => {
		pushIntoScrollback(() => {});
		cfgDisplaySplitToolDetails.set(mode.settings, true);
		term.resize(160, 12);
		const finish = Promise.withResolvers<void>();
		stubShell(() => finish.promise);
		await startRendered();
		mode.shell.scrollTranscript("start");
		await term.waitFor(rows => rows.some(row => row.includes("First reply.")));
		term.type("!ask-me");
		term.press("enter");
		await term.waitFor(rows => rows.some(row => row.includes("$ ask-me")));
		finish.resolve();
		await term.waitFor(rows => rows.some(row => row.includes("LIVE-OUT")));
	});

	it.each([
		["isStreaming", "!cd ..", "Wait for the current response"],
		["isBashRunning", "!echo hi", "A bash command is already running"],
	] as const)("shows why a `!` command was refused while %s", async (state, command, warning) => {
		pushIntoScrollback(() => {});
		cfgDisplaySplitToolDetails.set(mode.settings, true);
		term.resize(160, 12);
		await startRendered();
		mode.shell.scrollTranscript("start");
		await term.waitFor(rows => rows.some(row => row.includes("First reply.")));
		Object.defineProperty(session, state, { configurable: true, get: () => true });
		try {
			term.type(command);
			term.press("enter");
			await term.waitFor(rows => rows.some(row => row.includes(warning)), 2000);
		} finally {
			Reflect.deleteProperty(session, state);
		}
	});

	it("frames visible messages without split view or changes to saved text", async () => {
		cfgDisplayMessageFrames.set(mode.settings, true);
		session.sessionManager.appendMessage({ role: "user", content: "Original question", timestamp: 1 });
		appendToolCall("tool-only", 2);
		appendReply("Original reply", 3);
		await startRendered();
		expectText(chat(), ["→ User", "← Assistant", "Original question", "Original reply"], ["Following live"]);
		expect(chat().match(/← Assistant/g)).toHaveLength(1);
		expectText(JSON.stringify(session.sessionManager.getEntries()), ["Original reply"], ["→ User", "← Assistant"]);
	});

	it("copies a selected message without its time, name or visual line breaks, beside and above the text", async () => {
		const copied = vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue(undefined);
		cfgDisplayMessageFrames.set(mode.settings, true);
		cfgDisplaySplitToolDetails.set(mode.settings, true);
		term.resize(160, 32);
		const words = `Body contains │ and → on purpose, ${"then more words ".repeat(12)}until the end`;
		appendReply(words, 3);
		await startRendered();
		const drag = async (named: RegExp, right: number) => {
			await term.waitFor(rows => rows.some(row => named.test(row)) && rows.some(row => /\bend +│/.test(row)));
			const top = term.screen().findIndex(row => named.test(row)) + 1;
			const bottom = term.screen().findIndex(row => /\bend +│/.test(row)) + 1;
			expect(bottom).toBeGreaterThan(top);
			copied.mockClear();
			term.feed(`\x1b[<0;1;${top}M\x1b[<32;${right};${bottom}M\x1b[<0;${right};${bottom}m`);
			await term.settle();
			if (!copied.mock.calls.length) mode.shell.host!.copySelection();
			expect(copied.mock.calls.at(-1)?.[0].trim()).toBe(words);
		};
		await drag(/^ +╭ \d\d:\d\d  Trailcam ─/, 76);
		term.feed("\x1b[17~"); // F6 gives the chat the whole width.
		await drag(/^ +\d\d:\d\d  Trailcam +│ Body contains/, 130);
		expect(screen()).not.toMatch(/[╭╰]─.*Assistant/);
	});

	it("copies logical command ranges from a framed split after a drag, key copy and resize", async () => {
		const copied = vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue(undefined);
		cfgDisplayMessageFrames.set(mode.settings, true);
		cfgDisplaySplitToolDetails.set(mode.settings, true);
		const command = `printf '%s\\\\n'   BEGIN ${"x".repeat(123)}  END`;
		const body = `${command}\n\n\t  printf 'a\\\\b'  \\\n    finish`;
		appendCall("read", "context", { path: "context.txt" }, "Selection context", 1);
		appendReply(`\`\`\`sh\n${body}\n\`\`\``, 3);
		await startRendered();
		type Point = { x: number; y: number };
		const point = (needle: string, tail = false) => {
			const rows = term.screen();
			const y = rows.findIndex(row => row.includes(needle));
			expect(y).toBeGreaterThanOrEqual(0);
			return { x: rows[y]!.indexOf(needle) + (tail ? needle.length : 1), y: y + 1 };
		};
		const drag = async (start: Point, end: Point, text: string) => {
			copied.mockClear();
			term.feed(`\x1b[<0;${start.x};${start.y}M\x1b[<32;${end.x};${end.y}M\x1b[<0;${end.x};${end.y}m`);
			await term.settle();
			expect(copied.mock.calls.map(call => call[0])).toEqual([text]);
			term.feed("\x1bc"); // Alt+C, delivered to the app, not an emulator copy command.
			await term.settle();
			expect(copied.mock.calls.map(call => call[0])).toEqual([text, text]);
		};
		for (const width of [160, 141]) {
			term.resize(width, 32);
			await term.waitFor(
				rows =>
					dividerOf(rows) === dividerAt(width) &&
					rows.some(row => row.slice(dividerAt(width)).includes("Selection context")) &&
					rows.some(row => row.includes("finish")),
			);
			const first = point("printf '%s");
			const last = point("END", true);
			expect(last.y - first.y).toBeGreaterThan(1);
			await drag(first, { ...last, x: width - 1 }, command); // Release over the other pane.
			await drag(point("END"), point("BEGIN", true), command.slice(command.indexOf("BEGIN") + 4, -2));
			await drag(first, point("finish", true), body);
		}
	});

	it("copies the earlier viewport-tall reply in a resized split, only on a clean click", async () => {
		const copied = vi.spyOn(clipboard, "copyToClipboardWithDelivery").mockResolvedValue("native");
		cfgDisplayMessageFrames.set(mode.settings, true);
		cfgDisplaySplitToolDetails.set(mode.settings, true);
		cfgTuiCopyOnSelect.set(mode.settings, false);
		const source = `**Earlier reply**\n\n\`\`\`sh\n${"\tprintf 'one  two'  \n".repeat(40)}\n\`\`\`\n`;
		appendReply(source, 1);
		appendCall("read", "context", { path: "context.txt" }, "Selection context", 2);
		appendReply("**Later neighbor**", 4);
		await startRendered();
		const button = (last = false) => {
			const rows = term.screen();
			const at = last
				? rows.findLastIndex(row => /^\s*⧉ copy\b/.test(row))
				: rows.findIndex(row => /^\s*⧉ copy\b/.test(row));
			expect(at).toBeGreaterThan(0);
			return { x: rows[at]!.indexOf("⧉") + 1, y: at + 1 };
		};
		const report = (code: number, x: number, y: number, end = "M") => `\x1b[<${code};${x};${y}${end}`;
		for (const width of [160, 141, 79]) {
			term.resize(width, 32);
			await term.waitFor(
				rows => rows.some(row => row.includes("Later neighbor")) && dividerOf(rows) === dividerAt(width),
			);
			await term.settle();
			const { x, y } = button();
			const later = button(true);
			expect(y).toBeLessThan(later.y);
			const outside = width >= 140 ? width - 3 : 1;
			for (const [description, sequence] of [
				["release alone", report(0, x, y, "m")],
				["outside the action", report(0, outside, y) + report(0, outside, y, "m")],
				["modified click", report(16, x, y) + report(16, x, y, "m")],
				["release over a different reply", report(0, x, y) + report(0, later.x, later.y, "m")],
				[
					"drag back to the same cell",
					report(0, x, y) + report(32, x + 1, y + 1) + report(32, x, y) + report(0, x, y, "m"),
				],
			] as const) {
				term.feed(sequence);
				await term.settle();
				expect(copied.mock.calls, `${width}: ${description}`).toEqual([]);
			}
			term.feed(report(0, x, y));
			await term.settle();
			expect(copied).not.toHaveBeenCalled();
			term.feed(report(0, x, y, "m"));
			await term.settle();
			expect(
				copied.mock.calls.map(call => call[0]),
				`${width}: click at ${x},${y}`,
			).toEqual([source]);
			copied.mockClear();
		}
	});

	it("uses the inline transcript reader to copy an older reply without changing terminal history", async () => {
		const copied = vi.spyOn(clipboard, "copyToClipboardWithDelivery").mockResolvedValue("terminal");
		appendReply("**Earlier inline source**", 1);
		appendReply("Filler paragraph\n\n".repeat(48), 2);
		appendReply("Latest inline source", 3);
		await startRendered();
		await term.settle();
		expect(term.scrollback().join("\n")).toContain("Earlier inline source");
		expect(screen()).not.toContain("Earlier inline source");
		expect(term.scrollback().some(row => /^\s*\/copy\b/.test(row))).toBe(true);
		term.feed("\x1b/");
		await term.waitFor(rows => rows.some(row => row.includes("ctrl+enter keep")), 1200);
		term.type("Earlier inline source");
		await term.waitFor(rows => rows.some(row => /Earlier inline source.*?1/.test(row)), 1200);
		term.feed("\x1b[13;5u");
		await term.waitFor(
			rows =>
				rows.some(row => row.includes("Earlier inline source")) &&
				!rows.some(row => row.includes("ctrl+enter keep")),
			1200,
		);
		const rows = term.screen();
		const y = rows.findIndex(row => /^\s*⧉ copy\b/.test(row));
		expect(y).toBeGreaterThanOrEqual(0);
		const at = `${rows[y]!.indexOf("⧉") + 1};${y + 1}`;
		term.feed(`\x1b[<0;${at}M\x1b[<0;${at}m`);
		await term.waitFor(lines => lines.some(row => row.includes("Copy requested from terminal")));
		expect(copied.mock.calls.map(call => call[0])).toEqual(["**Earlier inline source**"]);
		term.press("escape");
		await term.settle();
		expect(term.scrollback().join("\n")).toContain("Earlier inline source");
		expect(screen()).not.toContain("Earlier inline source");
	});

	it("copies fresh inline text from the live viewport when inline mouse capture is enabled", async () => {
		const copied = vi.spyOn(clipboard, "copyToClipboardWithDelivery").mockResolvedValue("terminal");
		cfgTuiMouse.set(mode.settings, true);
		await start();
		const view = mode.presentAssistant();
		view.transient.set(true);
		view.message.set(assistant([{ type: "text", text: "**Live reply**" }], "stop", 1));
		await term.waitFor(rows => rows.some(row => /^\s*⧉ copy\b/.test(row)));
		const rows = term.screen();
		const y = rows.findIndex(row => /^\s*⧉ copy\b/.test(row));
		const at = `${rows[y]!.indexOf("⧉") + 1};${y + 1}`;
		term.feed(`\x1b[<0;${at}M`);
		await term.settle();
		expect(copied).not.toHaveBeenCalled();
		term.feed(`\x1b[<0;${at}m`);
		await term.settle();
		expect(copied.mock.calls.map(call => call[0])).toEqual(["**Live reply**"]);
	});

	it("keeps Copy scoped to the visible segment on either side of a tool call", async () => {
		const copied = vi.spyOn(clipboard, "copyToClipboardWithDelivery").mockResolvedValue("native");
		session.sessionManager.appendMessage(
			assistant(
				[
					{ type: "text", text: "**Before the tool**" },
					{ type: "toolCall", id: "middle", name: "bash", arguments: { command: "private input" } },
					{ type: "text", text: "*After the tool*" },
				],
				"toolUse",
				1,
			),
		);
		session.sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "middle",
			toolName: "bash",
			content: [{ type: "text", text: "Tool output" }],
			isError: false,
			timestamp: 2,
		});
		cfgDisplaySplitToolDetails.set(mode.settings, true);
		await startRendered();
		await term.waitFor(rows => rows.filter(row => /^\s*⧉ copy\b/.test(row)).length === 2);
		for (const [i, row] of term.screen().entries()) {
			if (!/^\s*⧉ copy\b/.test(row)) continue;
			const at = `${row.indexOf("⧉") + 1};${i + 1}`;
			term.feed(`\x1b[<0;${at}M\x1b[<0;${at}m`);
		}
		await term.settle();
		expect(copied.mock.calls.map(call => call[0])).toEqual(["**Before the tool**", "*After the tool*"]);
	});

	/** Terminal history then the viewport. */
	const buffer = () => term.text();
	/** The transcript's tool cards. */
	const toolCards = (): PendingTool[] =>
		mode.shell.transcript.blocks().flatMap(block => {
			const entry = mode.transcriptEntry(block);
			return entry?.kind === "tool" ? [entry.tool] : [];
		});
	/** Spy the host's scrollback replays (rebuilding terminal history). */
	const replays = () => vi.spyOn(mode.shell.host!, "replayHistory");

	it("restores the pending steer ahead of a draft when the native queue pill’s Edit is clicked", async () => {
		mode.compactionQueuedMessages = [{ text: "Check the release", mode: "steer" }];
		mode.updatePendingMessagesDisplay();
		mode.composer.setText("Unfinished draft");
		await using ui = await nativeShell(mode.shell);
		ui.click("row", "edit");
		expect(ui.node("editor").p.text).toBe("Check the release\n\nUnfinished draft");
		expect(mode.compactionQueuedMessages).toHaveLength(0);
	});

	it.each([
		[undefined, "Error"],
		["503 Backend unavailable\nBackend unavailable: try later", "Backend unavailable: try later"],
	] as const)("copies the failed card’s visible error for provider error %p", async (errorMessage, expected) => {
		const copied = vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue(undefined);
		mode.presentAssistant({ ...assistant([], "error", 10), ...(errorMessage ? { errorMessage } : {}) });
		await using ui = await nativeShell(mode.shell);
		ui.click("row", "copy-error");
		expect(copied).toHaveBeenCalledWith(expected);
	});

	it("copies a reply’s displayed narration and paragraphs, excluding private thinking", async () => {
		cfgDisplayMessageFrames.set(mode.settings, true);
		const copied = vi.spyOn(clipboard, "copyToClipboardWithDelivery").mockResolvedValue("native");
		const view = mode.presentAssistant(
			assistant(
				[
					{ type: "thinking", thinking: "Checking the config", narration: true },
					{ type: "thinking", thinking: "Private deliberation" },
					{ type: "text", text: "The config is valid." },
				],
				"stop",
				10,
			),
		);
		view.turnUsage.set({ elapsedMs: 50, input: 1, output: 2, cost: 0 });
		await using ui = await nativeShell(mode.shell);
		ui.click("button", "copy-answer");
		expect(copied.mock.calls.map(call => call[0])).toEqual(["Checking the config\n\nThe config is valid."]);
	});

	it.each([
		["native", "Copied to clipboard"],
		["unavailable", "Failed to copy: clipboard unavailable"],
	] as const)("reports the actual %s clipboard outcome", async (delivery, feedback) => {
		const done = Promise.withResolvers<typeof delivery>();
		vi.spyOn(clipboard, "copyToClipboardWithDelivery").mockReturnValue(done.promise);
		appendReply("Reply to copy", 1);
		cfgDisplaySplitToolDetails.set(mode.settings, true);
		await startRendered();
		await term.waitFor(rows => rows.some(row => row.includes("⧉ copy")));
		const rows = term.screen();
		const y = rows.findIndex(row => row.includes("⧉ copy"));
		const at = `${rows[y]!.indexOf("⧉") + 1};${y + 1}`;
		term.feed(`\x1b[<0;${at}M\x1b[<0;${at}m`);
		await term.settle();
		expect(screen()).not.toContain(feedback);
		done.resolve(delivery);
		await term.waitFor(lines => lines.some(row => row.includes(feedback)));
	});

	it("opens and folds a settled skill’s lazy prompt via its published native disclosure", async () => {
		mode.presentMessage({
			role: "custom",
			customType: "skill-prompt",
			display: true,
			details: { name: "review", path: "/skills/review/SKILL.md" },
			content: "Check the patch against the release.",
			timestamp: 10,
		});
		await using ui = await nativeShell(mode.shell);
		const prompt = ui.node("section", "prompt");
		expect(prompt.p.collapsed).toBe(true);
		expect(prompt.c).toHaveLength(0);
		ui.send({ ev: "toggle", sf: ui.sf, id: prompt.id, collapsed: false });
		expect(ui.node("md").p.text).toBe("Check the patch against the release.");
		expect(mode.toolOutputExpanded).toBe(false);
		ui.send({ ev: "toggle", sf: ui.sf, id: prompt.id, collapsed: true });
		expect(ui.node("section", "prompt").c).toHaveLength(0);
	});

	it("unfolds an extension’s compact skill row into the actual prompt, then folds it back", async () => {
		await installExtensions(presenter(() => ({ compact: { label: "Skill summary" } })));
		await mode.renderInitialMessages();
		mode.presentMessage({
			role: "custom",
			customType: "skill-prompt",
			display: true,
			details: { name: "review", path: "/skills/review/SKILL.md" },
			content: "The skill’s actual instructions",
			timestamp: 10,
		});
		await using ui = await nativeShell(mode.shell);
		const compact = ui.node("tool");
		expect(compact.p.collapsed).toBe(true);
		ui.send({ ev: "toggle", sf: ui.sf, id: compact.id, collapsed: false });
		expect(ui.node("md").p.text).toBe("The skill’s actual instructions");
		const prompt = ui.node("section", "prompt");
		ui.send({ ev: "toggle", sf: ui.sf, id: prompt.id, collapsed: true });
		expect(ui.node("tool").p.collapsed).toBe(true);
	});

	it("takes the first answer in load order, skips a suspended extension and draws a throwing presenter's block in full", async () => {
		// Regression guard: a later extension overriding an earlier one, a suspended extension still
		// presenting, or one throwing presenter blanking or crashing the transcript.
		let firstThrows = false;
		const { runner, extensions, errors } = await installExtensions(
			presenter(() => {
				if (firstThrows) throw new Error("presenter broke");
				return undefined;
			}),
			toolRows(),
			presenter(() => "hidden"),
		);
		appendToolCall("call1", 10);
		await startRendered();
		expectText(chat(), ["ROW-call1"], ["OUTPUT-call1"]);

		// The second extension suspended: the third one's answer applies.
		runner.setSuspendedExtensions(extension => extension === extensions[1]);
		await Promise.resolve();
		expectText(chat(), [], ["ROW-call1", "OUTPUT-call1"]);

		runner.setSuspendedExtensions(() => false);
		await Promise.resolve();
		expect(chat()).toContain("ROW-call1");

		// The first presenter throws: reported once, and its block is omp's full card.
		firstThrows = true;
		runner.getUIContext().refreshTranscript(["call1"]);
		runner.getUIContext().refreshTranscript(["call1"]);
		expectText(chat(), ["OUTPUT-call1"], ["ROW-call1"]);
		expect(errors.map(error => [error.event, error.error])).toEqual([["transcript_presenter", "presenter broke"]]);
	});

	it("draws a block in full and reports each presenter once when it answers something unknown", async () => {
		// Regression guard: a misspelt mode or an async presenter's Promise silently drawing in full,
		// a rejected one going unhandled, or a throwing getter in an answer escaping into the render.
		const brokenAnswer: TranscriptPresentation = {
			compact: {
				get label(): string {
					throw new Error("label broke");
				},
			},
		};
		const { runner, errors } = await installExtensions(
			presenter(block => (block.id === "call1" ? ("Hidden" as TranscriptPresentation) : undefined)),
			presenter(block => (block.id === "call3" ? brokenAnswer : undefined)),
			presenter((async () => {
				throw new Error("async broke");
			}) as unknown as (block: TranscriptBlock) => TranscriptPresentation),
		);
		appendToolCall("call1", 10);
		appendToolCall("call2", 20);
		appendToolCall("call3", 30);
		await startRendered();
		runner.getUIContext().refreshTranscript(["call1", "call2", "call3"]);
		// Any unhandled rejection surfaces once the event loop turns.
		await nextTick();
		for (const id of ["call1", "call2", "call3"]) expect(chat()).toContain(`OUTPUT-${id}`);
		const reported = new Map(errors.map(error => [error.extensionPath, error]));
		expect(errors).toHaveLength(3);
		expect(errors.every(error => error.event === "transcript_presenter")).toBe(true);
		expect(reported.get("/ext/0.ts")?.error).toContain('"Hidden"');
		expect(reported.get("/ext/1.ts")?.error).toBe("label broke");
		expect(reported.get("/ext/2.ts")?.error).toContain("Promise");
	});

	it("draws an expanded block in full whatever the presenters answer", async () => {
		// Regression guard: Ctrl+O failing to reveal a hidden or compact block's full card.
		await installExtensions(presenter(() => "hidden"));
		appendToolCall("call1", 10);
		await startRendered();
		expect(chat()).not.toContain("OUTPUT-call1");

		mode.setToolsExpanded(true);
		expect(chat()).toContain("OUTPUT-call1");
		mode.setToolsExpanded(false);
		expect(chat()).not.toContain("OUTPUT-call1");
	});

	it("draws compact tool rows in the presenter's span styles, packed with compact messages without blank rows", async () => {
		// Regression guard (#20512): a compact tool call's or read's label and rows losing their theme
		// tokens, or consecutive compact tool and message blocks each set off by a blank row.
		await installExtensions(
			presenter(block =>
				block.type === "toolCall"
					? {
							compact: {
								label: [{ t: `LABEL-${block.id}`, s: "success" }],
								rows: [[{ t: `ROW-${block.id}`, s: "error" }]],
							},
						}
					: block.type === "message"
						? { compact: { label: [{ t: `LABEL-${block.id}`, s: "success" }] } }
						: undefined,
			),
		);
		appendCall("read", "read1", { path: "/tmp/a.ts" }, "CONTENT", 10);
		appendToolCall("call1", 20);
		appendToolCall("call2", 30);
		appendCustom("advisor", { notes: [] }, 40);
		await startRendered();
		const raw = createTestTerminal(() => ({ main: mode.shell.transcript.nodes }), {
			columns: 120,
			rows: 200,
			theme: currentTheme(),
			separator: mode.shell.transcript.separator,
		});
		const rows = raw.rows();
		raw.dispose();
		const styled = rows.join("\n");
		const theme = currentTheme();
		for (const id of ["read1", "call1", "call2"]) {
			expect(styled).toContain(theme.style("success", `LABEL-${id}`));
			expect(styled).toContain(theme.style("error", `ROW-${id}`));
		}
		const plain = rows.map(row => Bun.stripANSI(row).trim());
		const first = plain.findIndex(row => row.includes("LABEL-read1"));
		const last = plain.findIndex(row => row.includes("LABEL-40"));
		expect(plain.slice(first, last + 1)).toEqual([
			"• LABEL-read1",
			"ROW-read1",
			"• LABEL-call1",
			"ROW-call1",
			"• LABEL-call2",
			"ROW-call2",
			"• LABEL-40",
		]);
	});

	it("asks again only the blocks refreshTranscript names", async () => {
		// Regression guard: a refresh re-asking (and possibly replaying) blocks it did not name, or
		// missing the ones it did, when the presenter's own state changed.
		const finished = new Set<string>();
		const { runner } = await installExtensions(toolRows(block => finished.has(block.id)));
		appendToolCall("call1", 10);
		appendToolCall("call2", 20);
		await startRendered();
		expectText(chat(), ["ROW-call1", "ROW-call2"]);

		finished.add("call1");
		finished.add("call2");
		runner.getUIContext().refreshTranscript(["call1"]);
		expectText(chat(), ["ROW-call2"], ["ROW-call1", "OUTPUT-call1"]);
	});

	it("draws a collab guest's transcript with stock cards, and the local presenters again after leaving", async () => {
		// Regression guard: the local session's presenters drawing the host's transcript, whose runs
		// they never see, or the restored local transcript staying stock after leaving.
		const asked: string[] = [];
		await installExtensions(
			presenter(block => {
				if (block.type !== "toolCall") return undefined;
				asked.push(block.id);
				return { compact: { label: `ROW-${block.id}` } };
			}),
		);
		appendToolCall("local1", 10);
		await startRendered();
		expect(chat()).toContain("ROW-local1");
		// The joined replica's file goes under the config root.
		vi.spyOn(piUtils, "getConfigRootDir").mockReturnValue(tempDir.path());
		installInMemoryRelay();
		const roomId = "transcript-presenter-guest";
		const roomKey = generateRoomKey();
		const hostSocket = new CollabSocket({
			wsUrl: `ws://localhost:8788/r/${roomId}`,
			role: "host",
			key: await importRoomKey(roomKey),
		});
		const hostOpen = Promise.withResolvers<void>();
		hostSocket.onOpen = () => hostOpen.resolve();
		hostSocket.onFrame = frame => {
			if (frame.t !== "hello") return;
			hostSocket.send({
				t: "welcome",
				proto: COLLAB_PROTO,
				header: { type: "session", id: "host-session", timestamp: "2026-11-03T00:00:00Z", cwd: "/tmp" },
				state: {
					isStreaming: false,
					queuedMessageCount: 0,
					sessionName: "host session",
					cwd: "/tmp",
					participants: [{ name: "Host", role: "host" }],
				},
				agents: [],
				entryCount: 0,
			} as CollabFrame);
		};
		hostSocket.connect();
		await hostOpen.promise;
		const guest = new CollabGuestLink(mode);
		try {
			const joined = guest.join(formatCollabLink("ws://localhost:8788", roomId, roomKey));
			// The guest claims the process before connecting; the local transcript keeps its drawing meanwhile.
			expect(chat()).toContain("ROW-local1");
			await joined;
			const card = mode.presentToolCall({
				name: "bash",
				args: { command: "echo host1" },
				tool: undefined,
				id: "host1",
				cwd: "/tmp",
			});
			card.setArgsComplete("host1");
			card.setExecutionStarted("host1");
			card.updateResult({ content: [{ type: "text", text: "OUTPUT-host1" }], isError: false }, false, "host1");
			expect(chat()).toContain("OUTPUT-host1");
			expect(asked).not.toContain("host1");

			await guest.leave("test");
			expect(chat()).toContain("ROW-local1");
		} finally {
			await guest.leave("test cleanup").catch(() => {});
			hostSocket.close();
			uninstallInMemoryRelay();
		}
	});

	it("draws a focused subagent's transcript with stock cards, and the main presenters again on return", async () => {
		// Regression guard: presenters (the main session's or the subagent's own) drawing a focused
		// subagent's transcript, whose runs the main session's settle never sees.
		await installExtensions(toolRows());
		appendToolCall("main1", 10);
		await startRendered();
		expect(chat()).toContain("ROW-main1");
		const childDir = path.join(tempDir.path(), "child");
		const child = new AgentSession({
			agent: new Agent({ initialState: { model: session.model!, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(childDir, childDir),
			settings: withUpstreamLook(Settings.isolated()),
			modelRegistry,
		});
		try {
			await installExtensionsOn(
				child,
				presenter(() => "hidden"),
			);
			appendToolCall("kid1", 10, child);
			// The view switches to the subagent, as focusing it does, and replays its transcript.
			Object.defineProperty(mode, "viewSession", { configurable: true, get: () => child });
			await mode.renderInitialMessages();
			expectText(chat(), ["OUTPUT-kid1"], ["ROW-kid1"]);

			// Focus returns to the main session.
			Reflect.deleteProperty(mode, "viewSession");
			await mode.renderInitialMessages();
			expect(chat()).toContain("ROW-main1");
		} finally {
			await child.dispose();
		}
	});

	it("repaints a changed block that is still on screen without replaying the scrollback", async () => {
		// Regression guard: every presenter change erasing and replaying native history (slow on long sessions).
		let hidden = false;
		const { runner } = await installExtensions(
			presenter(block => (block.type !== "toolCall" ? undefined : hidden ? "hidden" : "compact")),
		);
		appendToolCall("call1", 10);
		appendReply("Answer here.", 20);
		await startRendered();
		await term.waitFor(() => screen().includes("Answer here."));
		expect(screen()).toContain("echo call1");

		const resets = replays();
		hidden = true;
		runner.getUIContext().refreshTranscript(["call1"]);
		await term.waitFor(() => !screen().includes("echo call1"));
		expectText(screen(), ["Answer here."], ["echo call1"]);
		expect(resets).not.toHaveBeenCalled();
	});

	it("replays the scrollback once when a changed block already has rows in it, keeping earlier history", async () => {
		// Regression guard: a block hidden after it scrolled into terminal history staying there
		// forever, or the replay losing the history above it.
		let hidden = false;
		const { runner } = await installExtensions(toolRows(() => hidden));
		// A short screen, so the calls scroll into terminal history whatever the welcome banner's height.
		pushIntoScrollback(() => {
			appendToolCall("call1", 10);
			appendToolCall("call2", 12);
		});
		await startRendered();
		// Retirement to scrollback is spread over frames; wait until the calls reached it.
		await term.waitFor(() => screen().includes("Filler paragraph 19.") && buffer().includes("ROW-call1"));
		expect(screen()).not.toContain("ROW-call1");
		expect(buffer()).toContain("ROW-call1");

		const resets = replays();
		hidden = true;
		runner.getUIContext().refreshTranscript(["call1", "call2"]);
		await term.waitFor(() => !buffer().includes("ROW-call1"));
		expect(resets).toHaveBeenCalledTimes(1);
		expectText(buffer(), ["First reply.", "Filler paragraph 0."], ["ROW-call1", "ROW-call2"]);
	});

	it("replays a retired block whose late result changed its presentation before the refresh", async () => {
		// Regression guard: a late result marking the presentation stale, and the refresh then
		// comparing the new answer against itself, leaving the old compact row in scrollback.
		const { runner } = await installExtensions(toolRows(lateHidden));
		pushIntoScrollback(() => appendToolCall("call1", 10));
		await startRendered();
		await term.waitFor(() => screen().includes("Filler paragraph 19.") && buffer().includes("ROW-call1"));
		const tool = toolCards()[0];
		if (!tool) throw new Error("Expected the call's card");

		const resets = replays();
		tool.updateResult({ content: [{ type: "text", text: "LATE" }], isError: false }, false, "call1");
		await term.settle();
		// The late result already replayed; the refresh must not replay a second time.
		runner.getUIContext().refreshTranscript(["call1"]);
		await term.waitFor(() => !buffer().includes("ROW-call1"));
		expect(resets).toHaveBeenCalledTimes(1);
		expectText(buffer(), ["First reply."], ["ROW-call1"]);
	});

	it("replays once when a block split across scrollback and the screen draws its late result live", async () => {
		// Regression guard: a live frame drawing the block's new presentation, so the later refresh
		// saw nothing changed and its committed head stayed in scrollback.
		const rows = Array.from({ length: 20 }, (_, index) => `ROWLINE-${index}`);
		const { runner } = await installExtensions(
			presenter(block =>
				block.type !== "toolCall"
					? undefined
					: lateHidden(block)
						? "hidden"
						: { compact: { label: `ROW-${block.id}`, rows } },
			),
		);
		appendReply("First reply.", 1);
		appendToolCall("call1", 10);
		appendReply("Last reply.", 30);
		term.resize(120, 12);
		await startRendered();
		const card = () => toolCards()[0];
		// Retirement is spread over frames: wait until the card's head is committed (split), its tail live.
		await term.waitFor(() => {
			const shown = card();
			return (
				screen().includes("Last reply.") &&
				buffer().includes("ROW-call1") &&
				shown !== undefined &&
				mode.shell.transcript.retired(shown.block)
			);
		});
		const tool = card();
		if (!tool) throw new Error("Expected the call's card");
		expect(mode.shell.transcript.retired(tool.block)).toBe(true);
		expect(screen()).toContain("ROWLINE-19");

		const resets = replays();
		tool.updateResult({ content: [{ type: "text", text: "LATE" }], isError: false }, false, "call1");
		await term.waitFor(() => !buffer().includes("ROW-call1"));
		runner.getUIContext().refreshTranscript(["call1"]);
		await term.settle();
		expect(resets).toHaveBeenCalledTimes(1);
		expectText(buffer(), ["First reply."], ["ROW-call1"]);
	});

	it("replays once for late results that land on retired blocks in separate ticks before the next frame", async () => {
		// Regression guard: each background result landing on a block already in scrollback
		// replaying the whole transcript on its own.
		await installExtensions(toolRows(lateHidden));
		pushIntoScrollback(() => {
			for (const [index, id] of ["call1", "call2", "call3"].entries()) appendToolCall(id, 10 + index * 2);
		});
		await startRendered();
		await term.waitFor(() => screen().includes("Filler paragraph 19.") && buffer().includes("ROW-call3"));
		const tools = toolCards();
		expect(tools).toHaveLength(3);

		const resets = replays();
		// A 200 ms frame, so a loaded runner still lands all three results inside it.
		const interval = term.frame.frameInterval.peek();
		term.frame.frameInterval.set(200);
		try {
			// Drain any frame scheduled at the old interval before delivering the three results.
			await mode.shell.nextFrame();
			for (const [index, tool] of tools.entries()) {
				tool.updateResult({ content: [{ type: "text", text: "LATE" }], isError: false }, false, `call${index + 1}`);
				// The next result lands in a later event-loop turn, as background results do.
				await nextTick();
			}
			await term.waitFor(() => !buffer().includes("ROW-call"));
		} finally {
			term.frame.frameInterval.set(interval);
		}
		expect(resets).toHaveBeenCalledTimes(1);
		expect(buffer()).toContain("First reply.");
	});

	it("asks presenters only while the opt-in setting is on, redrawing the transcript when it flips", async () => {
		// Regression guard: an installed extension changing the transcript without the user opting in,
		// or flipping the setting leaving the old drawing on screen.
		await installExtensions(toolRows());
		cfgExtensionTranscriptPresenters.set(mode.settings, false);
		appendToolCall("call1", 10);
		await startRendered();
		expectText(chat(), ["OUTPUT-call1"], ["ROW-call1"]);

		cfgExtensionTranscriptPresenters.set(mode.settings, true);
		await Promise.resolve();
		expect(chat()).toContain("ROW-call1");
		cfgExtensionTranscriptPresenters.set(mode.settings, false);
		await Promise.resolve();
		expect(chat()).toContain("OUTPUT-call1");
	});

	it("restores omp's own drawing when the presenter is disposed", async () => {
		// Regression guard: an unloaded or toggled-off plugin leaving its compact rows behind.
		let dispose: (() => void) | undefined;
		await installExtensions(pi => {
			dispose = pi.registerTranscriptPresenter(block =>
				block.type === "toolCall" ? { compact: { label: `ROW-${block.id}` } } : undefined,
			);
		});
		appendToolCall("call1", 10);
		await startRendered();
		expect(chat()).toContain("ROW-call1");

		dispose!();
		expectText(chat(), ["OUTPUT-call1"], ["ROW-call1"]);
	});

	it("installs the presenter of an extension bound after startup", async () => {
		// Regression guard: `-e` and plugin extensions load deferred, after interactive mode
		// installed the presenters, and their presenter was never asked.
		const { runner } = await installExtensions();
		appendToolCall("call1", 10);
		await startRendered();
		expect(chat()).toContain("OUTPUT-call1");

		const deferred = await loadExtensionFromFactory(
			toolRows(),
			tempDir.path(),
			eventBus,
			new ExtensionRuntime(),
			"/ext/deferred.ts",
		);
		await runner.addExtensions([deferred]);
		expectText(chat(), ["ROW-call1"], ["OUTPUT-call1"]);
	});

	it("leaves the transcript alone when another session's runner registers a presenter", async () => {
		// Regression guard: an unfocused subagent binding its extensions re-asking (and replaying)
		// the viewed transcript although its presenter set did not change.
		let asked = 0;
		await installExtensions(
			presenter(block => {
				if (block.type !== "toolCall") return undefined;
				asked++;
				return { compact: { label: `ROW-${block.id}` } };
			}),
		);
		appendToolCall("call1", 10);
		await startRendered();
		expect(chat()).toContain("ROW-call1");
		const before = asked;
		const resets = replays();

		// A child session's extension, loaded through the same process-wide registry.
		await loadExtensionFromFactory(
			presenter(() => "hidden"),
			tempDir.path(),
			eventBus,
			new ExtensionRuntime(),
			"/ext/child.ts",
		);
		expect(asked).toBe(before);
		expect(resets).not.toHaveBeenCalled();
		expect(chat()).toContain("ROW-call1");
	});

	it("presents advisor, skill and background-job blocks as message blocks, full again when expanded", async () => {
		// Regression guard: non-tool cards staying full while every tool call is compact, or a
		// compact one that Ctrl+O cannot open.
		await installExtensions(
			presenter(block =>
				block.type === "message" && block.message.role === "custom"
					? { compact: { label: `MSG-${block.message.customType}` } }
					: undefined,
			),
		);
		appendCustom("advisor", { notes: [{ note: "ADVISOR-NOTE" }] }, 10);
		appendCustom("skill-prompt", { name: "demo-skill", path: "/skills/demo/SKILL.md", lineCount: 1 }, 20);
		appendCustom("async-result", { jobId: "bg-7", type: "bash", durationMs: 1200 }, 30);
		await startRendered();
		for (const type of ["advisor", "skill-prompt", "async-result"]) expect(chat()).toContain(`MSG-${type}`);
		expectText(chat(), [], ["ADVISOR-NOTE", "Background job completed"]);

		mode.setToolsExpanded(true);
		expectText(chat(), ["ADVISOR-NOTE", "Background job completed"], ["MSG-"]);
	});

	it("presents TTSR hits and todo reminders as event blocks, asking again when merged rules grow", async () => {
		// Regression guard: event notices mounted straight into the transcript, never asking presenters.
		await installExtensions(
			presenter(block => {
				if (block.type !== "event") return undefined;
				const { event } = block;
				return event.type === "ttsr_triggered"
					? { compact: { label: `EVT-ttsr-${event.rules.map(rule => rule.name).join("+")}` } }
					: "hidden";
			}),
		);
		await start();
		const controller = mode.eventController;
		const rule = (name: string, description: string): Rule => ({
			name,
			description,
			path: `/rules/${name}.md`,
			content: description,
			_source: { provider: "test", providerName: "test", path: `/rules/${name}.md`, level: "project" },
		});
		await controller.handleEvent({ type: "ttsr_triggered", rules: [rule("rule-a", "RULE-A-BODY")] });
		await controller.handleEvent({ type: "ttsr_triggered", rules: [rule("rule-b", "RULE-B-BODY")] });
		await controller.handleEvent({
			type: "todo_reminder",
			todos: [{ content: "OPEN-TODO", status: "pending" }],
			attempt: 1,
			maxAttempts: 3,
		});
		expect(chat()).toContain("EVT-ttsr-rule-a+rule-b");
		expect(chat()).not.toContain("RULE-A-BODY");
		expect(chat()).not.toContain("OPEN-TODO");

		mode.setToolsExpanded(true);
		expect(chat()).not.toContain("EVT-ttsr");
		expect(chat()).toContain("RULE-B-BODY");
		expect(chat()).toContain("OPEN-TODO");
	});

	/** Answer every `!` run with `LIVE-OUT` instead of running a shell, once `ready` (if any) resolves. */
	function stubShell(ready?: () => Promise<void>): void {
		vi.spyOn(bashExecutor, "executeBash").mockImplementation(async () => {
			await ready?.();
			const output = "LIVE-OUT";
			return {
				output,
				exitCode: 0,
				cancelled: false,
				truncated: false,
				totalLines: 1,
				totalBytes: 8,
				outputLines: 1,
				outputBytes: 8,
			};
		});
	}

	/** Run `command` as a `!` run while the agent streams: it waits outside the transcript. */
	async function runBashMidRun(command: string): Promise<void> {
		Object.defineProperty(session, "isStreaming", { configurable: true, get: () => true });
		try {
			await mode.handleBashCommand(command);
		} finally {
			Reflect.deleteProperty(session, "isStreaming");
		}
	}

	it("gives a live `!` run the id its resumed block gets", async () => {
		// Regression guard: a presenter keying its choice by block id losing it on resume, because the
		// live block and the recorded message disagree on the id.
		const ids: string[] = [];
		await installExtensions(pi => {
			pi.registerTranscriptPresenter(block => {
				if (block.type === "message" && block.message.role === "bashExecution") ids.push(block.id);
				return undefined;
			});
		});
		stubShell();
		await start();
		await mode.handleBashCommand("echo live");
		chat();
		const recorded = session.sessionManager
			.getEntries()
			.flatMap(entry => (entry.type === "message" && entry.message.role === "bashExecution" ? [entry.message] : []));
		expect(recorded).toHaveLength(1);
		const recordedId = String(recorded[0]!.timestamp);
		expect(ids.at(-1)).toBe(recordedId);

		ids.length = 0;
		await mode.renderInitialMessages();
		chat();
		expect(ids).toEqual([recordedId]);
	});

	it("asks a `!` run waiting outside the transcript again when refreshTranscript names it", async () => {
		// Regression guard: a refresh visiting only the transcript, so a `!` run queued mid-run kept
		// its old drawing and carried it into the transcript.
		let label = "BEFORE-ROW";
		let runId: string | undefined;
		const { runner } = await installExtensions(
			presenter(block => {
				if (block.type !== "message" || block.message.role !== "bashExecution") return undefined;
				runId = block.id;
				return { compact: { label } };
			}),
		);
		stubShell();
		await start();
		await runBashMidRun("echo live");
		const pending = () => renderRows(() => term.frame.pendingShellRuns.nodes).join("\n");
		expect(pending()).toContain("BEFORE-ROW");

		label = "AFTER-ROW";
		runner.getUIContext().refreshTranscript([runId!]);
		expect(pending()).toContain("AFTER-ROW");
		mode.flushPendingExecRuns();
		expectText(chat(), ["AFTER-ROW"], ["BEFORE-ROW"]);
	});

	it("draws a `!` run in full while every block is expanded, live and resumed", async () => {
		// Regression guard: Ctrl+O opening every block but a `!` run, which a presenter kept compact.
		await installExtensions(
			presenter(block =>
				block.type === "message" && block.message.role === "bashExecution"
					? { compact: { label: "RUN-ROW" } }
					: undefined,
			),
		);
		await start();
		mode.setToolsExpanded(true);
		await mode.handleBashCommand("echo live");
		expectText(chat(), ["$ echo live"], ["RUN-ROW"]);

		await mode.renderInitialMessages();
		expectText(chat(), ["$ echo live"], ["RUN-ROW"]);
	});

	it("replays a retired message block when the presenter's answer for it changes", async () => {
		// Regression guard: a message block's refresh comparing against an answer it never drew,
		// so `refreshTranscript` left its old compact row in scrollback.
		let hidden = false;
		const { runner } = await installExtensions(
			presenter(block =>
				block.type === "message" && block.message.role === "custom"
					? hidden
						? "hidden"
						: { compact: { label: "MSG-ROW" } }
					: undefined,
			),
		);
		pushIntoScrollback(() => appendCustom("advisor", { notes: [] }, 10));
		await startRendered();
		await term.waitFor(() => screen().includes("Filler paragraph 19.") && buffer().includes("MSG-ROW"));

		const resets = replays();
		hidden = true;
		runner.getUIContext().refreshTranscript(["10"]);
		expect(resets).toHaveBeenCalledTimes(1);
		await term.waitFor(() => !buffer().includes("MSG-ROW"));
		expectText(buffer(), ["First reply."], ["MSG-ROW"]);
	});

	it("draws a compact `!` run's command without its control sequences", async () => {
		// Regression guard: omp's own compact head writing a recorded command's escape sequences
		// (a terminal title, a bell) straight to the terminal.
		await installExtensions(
			presenter(block =>
				block.type === "message" && block.message.role === "bashExecution" ? "compact" : undefined,
			),
		);
		session.sessionManager.appendMessage({
			role: "bashExecution",
			command: "echo \x1b]0;PWNED\x07hi\tthere",
			output: "OUT",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			timestamp: 10,
		});
		await startRendered();
		const raw = createTestTerminal(() => ({ main: mode.shell.transcript.nodes }), { columns: 120, rows: 200 });
		const rows = raw.rows().join("\n");
		raw.dispose();
		expect(rows).not.toContain("\x07");
		expect(rows).not.toContain("\x1b]0;");
		expect(Bun.stripANSI(rows)).toContain("echo hi there");
		expect(Bun.stripANSI(rows)).not.toContain("OUT");
	});
});
