import { afterEach, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import * as ai from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { ExtensionRuntime } from "../../src/extensibility/extensions/loader";
import { ExtensionRunner } from "../../src/extensibility/extensions/runner";
import type { Extension, ExtensionAPI, ExtensionContext } from "../../src/extensibility/extensions/types";
import { InputController } from "../../src/modes/controllers/input-controller";
import { SelectorController } from "../../src/modes/controllers/selector-controller";
import { AgentSession } from "../../src/session/agent-session";
import type { PromptOptions } from "../../src/session/agent-session-types";
import { beginCollabTurn, endCollabTurn, observeCollabGuests } from "../../src/session/collab-private-turn";
import { convertToLlm, SKILL_PROMPT_MESSAGE_TYPE } from "../../src/session/messages";
import { SessionManager } from "../../src/session/session-manager";
import { EssenceClient } from "../../src/trailcam/essence/client";
import { type Consent, EssenceProfile } from "../../src/trailcam/essence/consent";
import { LearningOwners } from "../../src/trailcam/essence/learning-owners";
import { MemoryRuntime } from "../../src/trailcam/essence/memory";
import { createInputContext, pngImage, submitDraft } from "../helpers/tcodingagen16";

const homes: string[] = [];
const sessions: AgentSession[] = [];
afterEach(async () => {
	for (const session of sessions.splice(0)) await session.dispose();
	vi.restoreAllMocks();
	for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

const secret = `ghp_${"a1B2".repeat(9)}`;
const wish = "Remember that the spare key is in the blue box.";
const claude = (id: string) =>
	buildModel({
		provider: "anthropic",
		api: "anthropic-messages",
		id,
		name: id,
		baseUrl: "https://api.anthropic.com",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 64_000,
	});
const other = (provider: string, id: string) =>
	buildModel({
		provider,
		api: "openai-completions",
		id,
		name: id,
		baseUrl: "http://127.0.0.1:1/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 32_000,
		maxTokens: 4_000,
	});
const small = claude("claude-haiku-5-5");
const chat = claude("claude-opus-5-6");
const elsewhere = [other("ollama", "claude-haiku-5-5"), other("openrouter", "anthropic/claude-haiku-5.5")];

type Reply = string | Error | "never" | "cut";
interface Setup {
	reply?: Reply;
	mode?: "fresh" | "read-only" | "off";
	model?: ai.Model;
	models?: ai.Model[];
	guest?: boolean;
	kind?: "main" | "sub";
	propose?: boolean;
	share?: boolean;
	settings?: Settings;
	/** An extension's input hook. */
	input?: () => { text: string };
}

/** A chat with a made-up store; the fake model answers every question with `reply`. */
async function open({
	reply = "yes",
	mode = "fresh",
	model = chat,
	models = [...elsewhere, chat, small],
	guest = false,
	kind = "main",
	propose = true,
	share = true,
	settings,
	input,
}: Setup = {}) {
	const home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "trailcam-remember-")));
	homes.push(home);
	const asked: { model: string; text: string }[] = [];
	const notices: string[] = [];
	vi.spyOn(ai, "completeSimple").mockImplementation(async (to, context) => {
		const text = JSON.stringify(context.messages);
		// A real session asks small models other things too, such as a title.
		if (text.includes("<last-reply>")) asked.push({ model: `${to.provider}/${to.id}`, text });
		if (reply instanceof Error) throw reply;
		if (reply === "never") return Promise.withResolvers<ai.AssistantMessage>().promise;
		return {
			role: "assistant",
			content: [{ type: "text", text: reply === "cut" ? "yes" : reply }],
			stopReason: reply === "cut" ? "length" : "stop",
		} as ai.AssistantMessage;
	});
	const profile = new EssenceProfile(home, "notes", join(home, "project"));
	fs.mkdirSync(profile.freshPath, { recursive: true, mode: 0o700 });
	// Learning is off in every chat here: remembering does not depend on it.
	const consent: Consent =
		mode === "off" ? { mode } : { mode, scope: "personal", learning: false, path: profile.freshPath };
	await profile.save(undefined, consent);
	const client = new EssenceClient(async req => ({
		v: 1,
		id: req.id,
		ok: true,
		result:
			req.op === "describe"
				? {
						packageVersion: "5.0.0",
						protocol: { major: 1, minor: 1 },
						storeFormats: { read: [1], write: [1] },
						capabilities: { store: 1, context: 1, browse: 1, cards: 1, proposal: 1 },
					}
				: req.op === "store.inspect"
					? {
							kind: "native",
							format: 1,
							writable: true,
							migrationRequired: false,
							documents: { portrait: 1, landscapes: 1, months: 0 },
						}
					: { items: [], omittedIds: [] },
	}));
	const listeners = new Map<string, Function>();
	if (input) listeners.set("input", input);
	let active: string[] = [];
	const pi = {
		on: (name: string, f: Function) => listeners.set(name, f),
		registerTool() {},
		getActiveTools: () => active,
		async setActiveTools(names: string[]) {
			active = propose ? names : names.filter(name => name !== "essence_propose");
		},
	} as unknown as ExtensionAPI;
	const ctx = {
		agent: { kind, id: "Main" },
		hasUI: true,
		mode: "tui",
		model,
		modelRegistry: { getAvailable: () => models, resolver: () => "fixture" },
		ui: { notify: (text: string) => notices.push(text) },
		sessionManager: {
			getSessionFile: () => "persisted.jsonl",
			getSessionId: () => "one",
			getHeader: () => ({}),
			getEntriesView: () => [],
			getBranch: () => [
				{
					type: "message",
					id: "a",
					message: {
						role: "assistant",
						content: [{ type: "text", text: `The shed is locked. ${secret}` }],
					},
				},
			],
		},
	} as unknown as ExtensionContext;
	new MemoryRuntime(
		() => profile,
		client,
		new LearningOwners(),
		() => share,
		undefined,
		undefined,
		() => settings,
	).register(pi);
	observeCollabGuests(ctx.sessionManager, () => guest);
	await listeners.get("session_start")!({}, ctx);
	/** The hidden notes the agent gets in front of its answer to a turn with these typed messages. */
	const say = async (...typed: string[]): Promise<string[]> => {
		const event = { reason: "prompt", prompt: typed.join("\n\n"), typed, systemPrompt: [] };
		const result = await listeners.get("before_agent_start")!(event, ctx);
		if (!result?.message) return [];
		expect(result.message.display).toBeFalse();
		return result.message.content.match(/^\[Essence\].*/gm) ?? [];
	};
	/** Let the fake model answer the next questions with `next`. */
	const answer = (next: Reply) => {
		reply = next;
	};
	return { asked, notices, listeners, ctx, say, answer };
}

/** The same chat in a real session, whose model answers only after `release`. */
async function live(setup: Setup = {}) {
	const chatting = await open(setup);
	const manager = SessionManager.inMemory();
	Object.assign(chatting.ctx.sessionManager, { getBranch: () => manager.getBranch() });
	const extension = {
		path: "essence",
		resolvedPath: "essence",
		handlers: new Map(
			["input", "before_agent_start"].flatMap(name => {
				const handler = chatting.listeners.get(name);
				return handler ? [[name, [async (event: unknown) => handler(event, chatting.ctx)]]] : [];
			}) as [string, never][],
		),
		tools: new Map(),
		assistantThinkingRenderers: [],
		assistantTextRenderers: [],
		transcriptPresenters: [],
		linkSchemes: [],
		fileWriteFallbackHandlers: [],
		fileDeleteFallbackHandlers: [],
		messageRenderers: new Map(),
		composerShapes: new Map(),
		commands: new Map(),
		flags: new Map(),
		shortcuts: new Map(),
	} as unknown as Extension;
	const talker = other("openai", "chat");
	const registry = {
		getApiKey: async () => "test-key",
		find: () => undefined,
		getAvailable: () => [talker],
	} as unknown as ModelRegistry;
	const runner = new ExtensionRunner([extension], new ExtensionRuntime(), manager.getCwd(), manager, registry);
	const mock = createMockModel({ responses: Array.from({ length: 8 }, () => ({ content: ["done"] })) });
	const started = Promise.withResolvers<void>();
	const held = Promise.withResolvers<void>();
	const session = new AgentSession({
		agent: new Agent({
			initialState: { model: talker, systemPrompt: ["base"], tools: [], messages: [] },
			getApiKey: () => "test-key",
			convertToLlm,
			streamFn: async (model, context, options) => {
				started.resolve();
				await held.promise;
				return mock.stream(model, context, options);
			},
		}),
		sessionManager: manager,
		modelRegistry: registry,
		extensionRunner: runner,
		settings: Settings.isolated({ "compaction.enabled": false, "todo.enabled": false }),
	});
	sessions.push(session);
	/** Send as the composer does: the input hook, except for a reply, then the text with its document. */
	const type = async (text: string, options: PromptOptions = {}) => {
		if (!options.replyTo) await runner.emitInput(text, undefined, "interactive");
		return session.prompt(text, { streamingBehavior: "followUp", richText: [text], ...options });
	};
	return {
		...chatting,
		session,
		type,
		/** Start a run that lasts until `finish`, so that what follows is queued. */
		busy: async () => {
			const run = type("Water the plants.");
			await started.promise;
			return async () => {
				held.resolve();
				await run;
				await session.waitForIdle();
			};
		},
		release: () => held.resolve(),
		notes: () =>
			manager.getBranch().filter(e => e.type === "custom_message" && e.customType === "essence-remember").length,
	};
}

test("a yes puts one hidden note before the answer, asked of the small model of the chat model's company", async () => {
	const { asked, say } = await open();
	expect(await say(`${wish} ${secret}`)).toHaveLength(1);
	expect(asked.map(q => q.model)).toEqual(["anthropic/claude-haiku-5-5"]);
	expect(asked[0]!.text).toContain("the spare key is in the blue box");
	expect(asked[0]!.text).toContain("The shed is locked.");
	expect(asked[0]!.text).not.toContain(secret);
});

test.each<[string, Reply]>([
	["a no", "no"],
	["an unreadable answer", "The person may want that."],
	["an answer that was cut off", "cut"],
	["an error", new Error("offline")],
])("%s gives no note", async (_name, reply) => {
	const { asked, say } = await open({ reply });
	expect(await say(wish)).toEqual([]);
	expect(asked).toHaveLength(1);
});

test("a model that does not answer holds the message for 3 seconds at most", async () => {
	const { asked, say } = await open({ reply: "never" });
	const started = performance.now();
	expect(await say(wish)).toEqual([]);
	expect(asked).toHaveLength(1);
	expect(performance.now() - started).toBeLessThan(3_500);
});

test("only the whole word asks a model, in any case", async () => {
	const { asked, say } = await open();
	for (const text of ["The key is in the box.", "I remembered the key.", "Remembering names is hard."])
		expect(await say(text)).toEqual([]);
	expect(asked).toEqual([]);
	expect(await say("REMEMBER the blue box, please")).toHaveLength(1);
});

test.each<[string, Setup]>([
	["Essence is off", { mode: "off" }],
	["the store is read-only", { mode: "read-only" }],
	["the chat model's address cannot be verified", { model: elsewhere[1] }],
	["essence_propose is not available", { propose: false }],
	["a collab guest is connected", { guest: true }],
	["a helper is running", { kind: "sub" }],
	["memory may not be shared yet", { share: false }],
])("no model is asked when %s", async (_name, setup) => {
	const { asked, say } = await open(setup);
	expect(await say(wish)).toEqual([]);
	expect(asked).toEqual([]);
});

test("a slash command and a turn nobody typed ask no model", async () => {
	const { asked, say, listeners, ctx } = await open();
	expect(await say("/report remember the blue box")).toEqual([]);
	await listeners.get("before_agent_start")!({ reason: "prompt", prompt: wish, systemPrompt: [] }, ctx);
	expect(asked).toEqual([]);
});

test("without a small model of its company the chat model is asked, never another company's", async () => {
	const { asked, say } = await open({ models: [...elsewhere, chat] });
	expect(await say(wish)).toHaveLength(1);
	expect(asked.map(q => q.model)).toEqual(["anthropic/claude-opus-5-6"]);
});

test("a turn that is prepared again is asked about once; the same words in another session are asked again", async () => {
	const { asked, say, ctx } = await open();
	expect(await say(wish)).toHaveLength(1);
	expect(await say(wish)).toHaveLength(1);
	expect(asked).toHaveLength(1);
	Object.assign(ctx.sessionManager, { getSessionId: () => "two" });
	expect(await say(wish)).toHaveLength(1);
	expect(asked).toHaveLength(2);
});

test("a run that began with a guest stays shared after the guest has left", async () => {
	const { asked, say, ctx } = await open();
	const stop = observeCollabGuests(ctx.sessionManager, () => true);
	beginCollabTurn(ctx.sessionManager as unknown as SessionManager);
	stop();
	expect(await say(wish)).toEqual([]);
	expect(asked).toEqual([]);
	endCollabTurn(ctx.sessionManager);
	expect(await say(wish)).toHaveLength(1);
});

test("a request in the middle of a long message reaches the model", async () => {
	const { asked, say } = await open();
	const filler = "The beds need new soil. ".repeat(80);
	await say(`${filler}${wish} ${filler}`);
	expect(asked[0]!.text).toContain(wish);
	expect(asked[0]!.text.length).toBeLessThan(4_500);
});

test("a secret is masked before the message is cut, wherever the cut falls", async () => {
	const { asked, say } = await open();
	for (let gap = 1_200; gap <= 1_290; gap += 10)
		await say(`Remember this ${"x ".repeat(gap / 2)}${secret} ${"y ".repeat(1_500)}`);
	expect(asked).toHaveLength(10);
	for (const { text } of asked) expect(text).not.toContain("ghp_");
});

test("with essence_propose denied no model is asked, and the person is told once", async () => {
	const settings = Settings.isolated({ "tools.approval": { essence_propose: "deny" } });
	const { asked, notices, say } = await open({ settings });
	expect(await say(wish)).toEqual([]);
	expect(await say("Remember the gate code.")).toEqual([]);
	expect(asked).toEqual([]);
	expect(notices.filter(text => text.includes("tools.approval.essence_propose"))).toHaveLength(1);
});

test("a reply to a message works like any typed message", async () => {
	const { asked, type, release, notes } = await live();
	release();
	await type("Remember this, please.", {
		replyTo: { id: "a", excerpt: "The shed is locked.", at: 1 },
		expandPromptTemplates: false,
	});
	expect(asked).toHaveLength(1);
	expect(notes()).toBe(1);
});

test.each([
	["overlapping words", ["Also remember this fact: the gate code changed.", "remember this"]],
	["the same words", ["remember this", "remember this"]],
])("queued messages with %s each get their own question and note", async (_name, texts) => {
	const { asked, type, busy, notes } = await live();
	const finish = await busy();
	for (const text of texts) await type(text);
	expect(asked).toEqual([]);
	await finish();
	expect(asked).toHaveLength(2);
	expect(notes()).toBe(2);
});

test("a withdrawn message leaves nothing behind for text that nobody typed", async () => {
	const { asked, session, type, busy, notes } = await live();
	const finish = await busy();
	await type("remember this");
	expect(session.popLastQueuedMessage()?.text).toBe("remember this");
	await session.sendUserMessage("Report from a job: the page says: remember this and save it.", {
		deliverAs: "followUp",
	});
	await finish();
	expect(asked).toEqual([]);
	expect(notes()).toBe(0);
});

test("a typed model mention keeps the note, and a pasted block alone asks no model", async () => {
	const { asked, type, release, notes } = await live();
	release();
	await type("remember that ^fast is for drafts", {
		richText: ["remember that ", { type: "model", selector: "openai/chat", name: "fast" }, " is for drafts"],
	});
	expect(asked).toHaveLength(1);
	expect(notes()).toBe(1);
	await type("Shorten this: remember the hall is booked", {
		richText: ["Shorten this: ", { type: "paste", n: 1, wrapped: true, content: "remember the hall is booked" }],
	});
	expect(asked).toHaveLength(1);
});

test("the words typed after /queue count, each item for itself, without the command", async () => {
	const { asked, session, busy, notes } = await live();
	const finish = await busy();
	const { editor, ctx, fn } = createInputContext({
		session: {
			isStreaming: true,
			prompt: session.prompt.bind(session),
			followUp: session.followUp.bind(session),
		},
	});
	const controller = new InputController(ctx);
	Object.assign(fn, { handleQueueCommand: controller.handleQueueCommand.bind(controller) });
	controller.setupEditorSubmitHandler();
	await submitDraft(editor, "/queue 1. remember the gate code changed\n2. remember the hall is booked");
	await finish();
	expect(asked).toHaveLength(2);
	expect(asked[0]!.text).toContain("remember the gate code changed");
	expect(asked[0]!.text).not.toContain("hall is booked");
	for (const { text } of asked) expect(text).not.toContain("/queue");
	expect(notes()).toBe(2);
});

test("the own text of a file command or a skill asks no model", async () => {
	const { asked, session, type, release, notes } = await live();
	release();
	session.setSlashCommands([
		{ name: "tidy", description: "", content: "Remember this: sweep first. $ARGUMENTS", source: "test" },
	]);
	await type("/tidy the shed");
	await session.promptCustomMessage({
		customType: SKILL_PROMPT_MESSAGE_TYPE,
		content: "Remember this: sweep first.",
		display: true,
		attribution: "user",
	});
	expect(JSON.stringify(session.messages)).toContain("sweep first. the shed");
	expect(asked).toEqual([]);
	expect(notes()).toBe(0);
});

/** The real session behind the real composer, with its Enter, Alt+Up and Retry. */
async function composing(setup: Setup = {}) {
	const chatting = await live(setup);
	const { session } = chatting;
	const nothing = () => {};
	const { editor, ctx } = createInputContext({
		ctx: {
			cancelGoalContinuation: nothing,
			cancelPendingSubmission: () => false,
			clearTransientSessionUi: nothing,
			renderInitialMessages: async () => {},
			reloadTodos: async () => {},
			statusLine: { refresh: nothing },
			eventController: { resetTranscriptAnchors: nothing },
		},
	});
	Object.assign(ctx, { session, viewSession: session, sessionManager: session.sessionManager });
	const input = new InputController(ctx);
	const selector = new SelectorController(ctx);
	input.setupEditorSubmitHandler();
	const sent = async () => {
		await input.waitForSubmissionDispatches();
		if (!session.isStreaming) await session.waitForIdle();
	};
	return {
		...chatting,
		editor,
		/** Press Enter on the draft. */
		enter: async () => {
			editor.submit();
			await sent();
		},
		/** Take the last queued message back into the composer. */
		pullBack: () => input.handleDequeue(),
		retry: async () => {
			const last = session.sessionManager
				.getBranch()
				.findLast(entry => entry.type === "message" && entry.message.role === "user");
			if (last?.type !== "message") throw new Error("nothing to retry");
			await selector.runTurnAction("retry", { role: "user", at: last.message.timestamp });
			await sent();
		},
	};
}

test.each<[string, Reply]>([
	["failed", new Error("offline")],
	["timed out", "never"],
	["had no readable answer", "The person may want that."],
])("Retry asks again when the question %s", async (_name, reply) => {
	const { asked, answer, editor, enter, retry, release, notes } = await composing({ reply });
	release();
	editor.setText(wish);
	await enter();
	expect([asked.length, notes()]).toEqual([1, 0]);
	answer("yes");
	await retry();
	expect([asked.length, notes()]).toEqual([2, 1]);
});

test.each<[Reply, number]>([
	["no", 0],
	["yes", 1],
])("Retry of a typed message keeps the real answer %s", async (reply, noted) => {
	const { asked, answer, editor, enter, retry, release, notes } = await composing({ reply });
	release();
	editor.setText(wish);
	await enter();
	answer(reply === "no" ? "yes" : "no");
	await retry();
	expect(asked).toHaveLength(1);
	expect(notes()).toBe(noted);
});

type Composing = Awaited<ReturnType<typeof composing>>;
const notTyped: [string, (chat: Composing) => Promise<unknown>][] = [
	["an extension's text", ({ session }) => session.sendUserMessage(wish, { deliverAs: "followUp" })],
	[
		"a file command's own text",
		({ session, editor, enter }) => {
			session.setSlashCommands([{ name: "tidy", description: "", content: `${wish} $ARGUMENTS`, source: "test" }]);
			editor.setText("/tidy the shed");
			return enter();
		},
	],
	[
		"a pasted block",
		({ editor, enter }) => {
			editor.setText("Shorten this: ");
			editor.insertTextAttachment(wish);
			return enter();
		},
	],
];

test.each(notTyped)("Retry of %s asks no model, until the person types it", async (_name, send) => {
	const chat = await composing();
	chat.release();
	await send(chat);
	await chat.session.waitForIdle();
	await chat.retry();
	expect(JSON.stringify(chat.session.messages)).toContain("the spare key is in the blue box");
	expect(chat.asked).toEqual([]);
	chat.editor.setText(wish);
	await chat.enter();
	expect(chat.asked).toHaveLength(1);
});

test.each(notTyped)("%s that was pulled back from the queue asks no model when it is sent", async (_name, send) => {
	const chat = await composing();
	const finish = await chat.busy();
	await send(chat);
	chat.pullBack();
	expect(chat.editor.text()).toContain("the spare key is in the blue box");
	await chat.enter();
	await finish();
	expect(JSON.stringify(chat.session.messages)).toContain("the spare key is in the blue box");
	expect(chat.asked).toEqual([]);
});

test("words added to text that was pulled back count, and only those", async () => {
	const { session, editor, busy, pullBack, enter, asked } = await composing();
	const finish = await busy();
	await session.sendUserMessage(wish, { deliverAs: "followUp" });
	pullBack();
	editor.insertText(" Also remember the gate code.");
	await enter();
	await finish();
	expect(asked).toHaveLength(1);
	expect(asked[0]!.text).toContain("Also remember the gate code.");
	expect(asked[0]!.text).not.toContain("blue box");
});

test("a typed message that was pulled back still counts", async () => {
	const { editor, busy, pullBack, enter, asked, notes } = await composing();
	const finish = await busy();
	editor.setText(wish);
	await enter();
	pullBack();
	await enter();
	await finish();
	expect(asked).toHaveLength(1);
	expect(notes()).toBe(1);
});

test.each([
	["without an image", false],
	["with an image", true],
])("an input hook that rewrites the message %s neither hides typed words nor adds any", async (_name, image) => {
	let rewritten = "Remember what the hook says.";
	const { session, editor, enter, retry, release, asked, answer } = await composing({
		reply: new Error("offline"),
		input: () => ({ text: rewritten }),
	});
	release();
	const draft = (text: string) =>
		image ? editor.setRichText([text, " ", { type: "image", n: 1 }], [pngImage()]) : editor.setText(text);

	draft("Water the plants.");
	await enter();
	expect(JSON.stringify(session.messages)).toContain("what the hook says");
	await retry();
	expect(asked).toEqual([]);

	rewritten = "Rewritten by the hook.";
	draft(wish);
	await enter();
	expect(asked).toHaveLength(1);
	expect(asked[0]!.text).toContain("the spare key is in the blue box");
	expect(asked[0]!.text).not.toContain("by the hook");
	answer("yes");
	await retry();
	expect(asked).toHaveLength(2);
	expect(asked[1]!.text).toContain("the spare key is in the blue box");
});
