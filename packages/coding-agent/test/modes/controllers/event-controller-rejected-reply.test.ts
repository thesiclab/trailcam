/**
 * A reply a Stop check rejected leaves the transcript once its correction is drawn, live and on a
 * replay of the same messages; without a correction, or when it is unclear which reply was rejected,
 * the person keeps every reply.
 */
import { describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, UserMessage } from "@oh-my-pi/pi-ai";
import { cfgDisplaySmoothStreaming } from "../../../src/modes/settings";
import type { CustomMessage } from "../../../src/session/messages";
import type { SessionContext } from "../../../src/session/session-context";
import { transcriptText } from "../../helpers/mode-terminal";
import { assistantMessage, messageUpdate, useInteractiveMode } from "../../helpers/tcodingagen17";

let clock = 1;
const reply = (text: string, overrides: Partial<AssistantMessage> = {}) =>
	assistantMessage(text, { timestamp: clock++, ...overrides });
const prompt = (content: string): UserMessage => ({ role: "user", content, timestamp: clock++ });
const custom = (customType: string, display: boolean, extra: Partial<CustomMessage> = {}): CustomMessage => ({
	role: "custom",
	customType,
	content: "Feedback for the agent.",
	display,
	attribution: "agent",
	timestamp: clock++,
	...extra,
});
const rejection = (judged: AssistantMessage) =>
	custom("session-stop-continuation", false, { details: { rejectedReply: judged.timestamp } });
const hookRejection = (judged: AssistantMessage) =>
	custom("essence-hooks:stop", true, { details: { rejectedReply: judged.timestamp } });
const caught = (judged: AssistantMessage) =>
	custom("session-stop-continuation", false, { details: { rejectedReply: judged.timestamp, caughtBy: "my-check" } });
const fixes = (judged: AssistantMessage, outcome: "applied" | "unchanged" = "applied") => ({
	correction: { rejectedReply: judged.timestamp, caughtBy: "my-check", outcome },
});
const toolCall = (id = `call-${clock}`) =>
	reply("", {
		content: [{ type: "toolCall", id, name: "bash", arguments: { command: "true" } }],
		stopReason: "toolUse",
	});

const FIRST = "FIRST_REPLY";
const SECOND = "SECOND_REPLY";
const THIRD = "THIRD_REPLY";

const cases: { name: string; messages: () => AgentMessage[]; shown: string[]; hidden: string[] }[] = [
	{
		name: "shows only the correction",
		messages: () => {
			const first = reply(FIRST);
			return [prompt("go"), first, rejection(first), reply(SECOND)];
		},
		shown: [SECOND],
		hidden: [FIRST],
	},
	{
		name: "shows only the correction an imported Stop hook asked for",
		messages: () => {
			const first = reply(FIRST);
			return [prompt("go"), first, hookRejection(first), reply(SECOND)];
		},
		shown: [SECOND],
		hidden: [FIRST],
	},
	{
		name: "shows only the last of two corrections",
		messages: () => {
			const first = reply(FIRST);
			const second = reply(SECOND);
			return [prompt("go"), first, rejection(first), second, rejection(second), reply(THIRD)];
		},
		shown: [THIRD],
		hidden: [FIRST, SECOND],
	},
	{
		name: "keeps the answer to a later prompt when a slow hook rejects the reply before it",
		messages: () => {
			const first = reply(FIRST);
			return [prompt("one"), first, prompt("two"), reply(SECOND), hookRejection(first), reply(THIRD)];
		},
		shown: [SECOND, THIRD],
		hidden: [FIRST],
	},
	{
		name: "keeps every reply when the rejection does not say which one it judged",
		messages: () => [prompt("go"), reply(FIRST), custom("essence-hooks:stop", true), reply(SECOND)],
		shown: [FIRST, SECOND],
		hidden: [],
	},
	{
		name: "keeps every reply when the judged one is not in the transcript",
		messages: () => [prompt("go"), reply(FIRST), hookRejection(reply("elsewhere")), reply(SECOND)],
		shown: [FIRST, SECOND],
		hidden: [],
	},
	{
		name: "keeps every reply when the next answer may be to a prompt sent before the rejection",
		messages: () => {
			const first = reply(FIRST);
			return [prompt("one"), first, prompt("two"), hookRejection(first), reply(SECOND)];
		},
		shown: [FIRST, SECOND],
		hidden: [],
	},
	{
		name: "keeps the original when the correction is interrupted, also after the next prompt",
		messages: () => {
			const first = reply(FIRST);
			const partial = reply("partial", { stopReason: "aborted", errorMessage: "Interrupted by user" });
			return [prompt("go"), first, rejection(first), partial, prompt("next"), reply(SECOND)];
		},
		shown: [FIRST, SECOND],
		hidden: [],
	},
	{
		name: "keeps the original when the correction fails",
		messages: () => {
			const first = reply(FIRST);
			const failed = reply("", { content: [], stopReason: "error", errorMessage: "overloaded" });
			return [prompt("go"), first, rejection(first), failed, prompt("next"), reply(SECOND)];
		},
		shown: [FIRST, SECOND],
		hidden: [],
	},
	{
		name: "keeps the original while the agent has only run tools",
		messages: () => {
			const first = reply(FIRST);
			return [prompt("go"), first, rejection(first), toolCall()];
		},
		shown: [FIRST],
		hidden: [],
	},
	{
		name: "shows only the correction when a row the agent never sees lands before it",
		messages: () => {
			const first = reply(FIRST);
			const row = custom("fleet-sent", true, { excludeFromContext: true });
			return [prompt("go"), first, rejection(first), row, reply(SECOND)];
		},
		shown: [SECOND],
		hidden: [FIRST],
	},
	{
		name: "keeps a reply a hook only asked to continue from",
		messages: () => [prompt("go"), reply(FIRST), custom("session-stop-continuation", false), reply(SECOND)],
		shown: [FIRST, SECOND],
		hidden: [],
	},
	{
		name: "shows only the corrected answer when the replacements fitted",
		messages: () => {
			const first = reply(FIRST);
			return [prompt("go"), first, caught(first), reply(SECOND, fixes(first))];
		},
		shown: [SECOND],
		hidden: [FIRST],
	},
	{
		name: "shows one answer when an agent message arrives during the correction",
		messages: () => {
			const first = reply(FIRST);
			const note = custom("note", true);
			return [prompt("go"), first, caught(first), toolCall(), note, reply(SECOND, fixes(first))];
		},
		shown: [SECOND],
		hidden: [FIRST],
	},
	{
		name: "keeps the original above the agent's text when the replacements did not fit",
		messages: () => {
			const first = reply(FIRST);
			return [prompt("go"), first, caught(first), reply(SECOND, fixes(first, "unchanged"))];
		},
		shown: [FIRST, SECOND],
		hidden: [],
	},
	{
		name: "keeps ordinary replies",
		messages: () => [prompt("go"), reply(FIRST), prompt("next"), reply(SECOND)],
		shown: [FIRST, SECOND],
		hidden: [],
	},
];

describe("a reply a Stop check rejected", () => {
	const fixture = useInteractiveMode({ initialized: true });

	const expectShown = (shown: string[], hidden: string[]) => {
		const text = transcriptText(fixture.mode.shell);
		expect(shown.filter(reply => !text.includes(reply))).toEqual([]);
		expect(hidden.filter(reply => text.includes(reply))).toEqual([]);
	};
	const deliver = async (message: AgentMessage) =>
		fixture.send(
			{ type: "message_start", message: message.role === "assistant" ? { ...message, content: [] } : message },
			{ type: "message_end", message },
		);

	it.each(cases)("live: $name", async ({ messages, shown, hidden }) => {
		fixture.mode.initialChatRendered = true;
		await fixture.send({ type: "agent_start" });
		for (const message of messages()) await deliver(message);
		expectShown(shown, hidden);
	});

	it.each(cases)("replayed: $name", ({ messages, shown, hidden }) => {
		fixture.mode.renderSessionContext({ messages: messages() } as SessionContext);
		expectShown(shown, hidden);
	});

	it.each(["live", "replayed"])("keeps the caught answer in the tool details, with its check (%s)", async how => {
		const { mode } = fixture;
		Object.defineProperty(mode, "splitToolDetails", { get: () => true });
		const cards = vi.spyOn(mode, "presentToolCall");
		const first = reply(FIRST);
		const messages = [prompt("go"), first, caught(first), reply(SECOND, fixes(first))];
		if (how === "live") {
			mode.initialChatRendered = true;
			for (const message of messages) await deliver(message);
		} else mode.renderSessionContext({ messages } as SessionContext);
		expect(cards.mock.calls.map(([spec]) => spec)).toMatchObject([
			{ name: "caught answer", args: { by: "my-check" } },
		]);
		const { call } = cards.mock.results[0]!.value as ReturnType<typeof mode.presentToolCall>;
		expect(call!.facts.result()).toMatchObject({ content: [{ type: "text", text: FIRST }] });
		expectShown([SECOND], []);
	});

	it("does not draw replacements while they stream", async () => {
		cfgDisplaySmoothStreaming.override(fixture.session.settings, false);
		fixture.mode.initialChatRendered = true;
		const first = reply(FIRST);
		for (const message of [prompt("go"), first, caught(first)]) await deliver(message);
		const partial = reply("<old>FRAGMENT");
		await fixture.send({ type: "message_start", message: { ...partial, content: [] } }, messageUpdate(partial));
		expectShown([FIRST], ["FRAGMENT"]);
	});

	it("draws the answer to a new turn while it streams when the correction never came", async () => {
		cfgDisplaySmoothStreaming.override(fixture.session.settings, false);
		fixture.mode.initialChatRendered = true;
		const first = reply(FIRST);
		const failed = reply("", { content: [], stopReason: "error", errorMessage: "overloaded" });
		const ended = custom("reply-correction-ended", false);
		for (const message of [prompt("go"), first, caught(first), failed, ended, custom("async-result", true)])
			await deliver(message);
		const partial = reply(SECOND);
		await fixture.send({ type: "message_start", message: { ...partial, content: [] } }, messageUpdate(partial));
		expectShown([FIRST, SECOND], []);
	});

	it("shows the same replies live and replayed when an agent message arrives during the correction", async () => {
		const first = reply(FIRST);
		const note = custom("irc:incoming", true, { details: { id: "irc-1", from: "Peer", message: "note" } });
		const messages = [prompt("go"), first, hookRejection(first), toolCall(), note, reply(SECOND)];
		fixture.mode.initialChatRendered = true;
		await fixture.send({ type: "agent_start" });
		for (const message of messages) {
			// The card is drawn on arrival; the message itself follows at the agent's next step.
			if (message === note) await fixture.send({ type: "irc_message", message });
			await deliver(message);
		}
		expectShown([FIRST, SECOND], []);
		fixture.mode.shell.transcript.clear();
		fixture.mode.renderSessionContext({ messages } as SessionContext);
		expectShown([FIRST, SECOND], []);
	});

	it("hides a reply rejected before a rebuild once its correction arrives live", async () => {
		const first = reply(FIRST);
		fixture.mode.renderSessionContext({ messages: [prompt("go"), first, rejection(first)] } as SessionContext);
		expectShown([FIRST], []);
		fixture.mode.initialChatRendered = true;
		await deliver(reply(SECOND));
		expectShown([SECOND], [FIRST]);
	});

	it.each(["live", "replayed"])("shows the original again when a rewind cuts its correction (%s)", async how => {
		const { mode, session } = fixture;
		const { sessionManager } = session;
		const first = reply(FIRST);
		const second = reply(SECOND);
		const hook = hookRejection(first);
		const id = "call-rewound";
		const call = toolCall(id);
		const result = {
			role: "toolResult",
			toolCallId: id,
			toolName: "bash",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: clock++,
		} as const;
		const before = [prompt("go"), first] as const;
		for (const message of before) sessionManager.appendMessage(message);
		sessionManager.appendCustomMessageEntry(
			hook.customType,
			hook.content,
			hook.display,
			hook.details,
			"agent",
			hook.timestamp,
		);
		sessionManager.appendMessage(call);
		const target = sessionManager.appendMessage({ ...result, content: [...result.content] });
		sessionManager.appendMessage(second);
		if (how === "live") {
			mode.initialChatRendered = true;
			await fixture.send({ type: "agent_start" });
			for (const message of [...before, hook, call]) await deliver(message);
			await fixture.send(
				{ type: "tool_execution_start", toolCallId: id, toolName: "bash", args: { command: "true" } },
				{ type: "tool_execution_end", toolCallId: id, toolName: "bash", result, isError: false },
			);
			await deliver(second);
			await fixture.send({ type: "agent_end", messages: [second] });
		} else await mode.renderInitialMessages();
		expectShown([SECOND], [FIRST]);

		await session.navigateTree(target, { summarize: false });
		// As a `/tree` rewind does: cut in place, else replay.
		if (!mode.truncateTranscriptFromMessage(second)) await mode.renderInitialMessages({ clearTerminalHistory: true });
		expectShown([FIRST], [SECOND]);
	});
});
