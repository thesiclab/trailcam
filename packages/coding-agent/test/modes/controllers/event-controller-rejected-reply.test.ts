/**
 * A reply a Stop check rejected leaves the transcript once its correction is drawn, live and on a
 * replay of the same messages; without a correction the person keeps the original.
 */
import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type { SessionContext } from "../../../src/session/session-context";
import { transcriptText } from "../../helpers/mode-terminal";
import { assistantMessage, useInteractiveMode } from "../../helpers/tcodingagen17";

let clock = 1;
const reply = (text: string, overrides: Partial<AssistantMessage> = {}) =>
	assistantMessage(text, { timestamp: clock++, ...overrides });
const prompt = (content: string): AgentMessage => ({ role: "user", content, timestamp: clock++ });
const custom = (customType: string, display: boolean, details?: unknown): AgentMessage => ({
	role: "custom",
	customType,
	content: "Feedback for the agent.",
	display,
	details,
	attribution: "agent",
	timestamp: clock++,
});
const rejection = () => custom("session-stop-continuation", false, { rejected: true });

const FIRST = "FIRST_REPLY";
const SECOND = "SECOND_REPLY";
const THIRD = "THIRD_REPLY";

const cases: { name: string; messages: () => AgentMessage[]; shown: string[]; hidden: string[] }[] = [
	{
		name: "shows only the correction",
		messages: () => [prompt("go"), reply(FIRST), rejection(), reply(SECOND)],
		shown: [SECOND],
		hidden: [FIRST],
	},
	{
		name: "shows only the correction an imported Stop hook asked for",
		messages: () => [prompt("go"), reply(FIRST), custom("essence-hooks:stop", true), reply(SECOND)],
		shown: [SECOND],
		hidden: [FIRST],
	},
	{
		name: "shows only the last of two corrections",
		messages: () => [prompt("go"), reply(FIRST), rejection(), reply(SECOND), rejection(), reply(THIRD)],
		shown: [THIRD],
		hidden: [FIRST, SECOND],
	},
	{
		name: "keeps the original when the correction is interrupted, also after the next prompt",
		messages: () => [
			prompt("go"),
			reply(FIRST),
			rejection(),
			reply("partial", { stopReason: "aborted", errorMessage: "Interrupted by user" }),
			prompt("next"),
			reply(SECOND),
		],
		shown: [FIRST, SECOND],
		hidden: [],
	},
	{
		name: "keeps the original when the correction fails",
		messages: () => [
			prompt("go"),
			reply(FIRST),
			rejection(),
			reply("", { content: [], stopReason: "error", errorMessage: "overloaded" }),
			prompt("next"),
			reply(SECOND),
		],
		shown: [FIRST, SECOND],
		hidden: [],
	},
	{
		name: "keeps the original while the agent has only run tools",
		messages: () => [
			prompt("go"),
			reply(FIRST),
			rejection(),
			reply("", {
				content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "true" } }],
				stopReason: "toolUse",
			}),
		],
		shown: [FIRST],
		hidden: [],
	},
	{
		name: "keeps a reply a hook only asked to continue from",
		messages: () => [
			prompt("go"),
			reply(FIRST),
			custom("session-stop-continuation", false, { rejected: false }),
			reply(SECOND),
		],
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

	it.each(cases)("live: $name", async ({ messages, shown, hidden }) => {
		fixture.mode.initialChatRendered = true;
		await fixture.send({ type: "agent_start" });
		for (const message of messages()) {
			if (message.role === "assistant")
				await fixture.send({ type: "message_start", message: { ...message, content: [] } });
			else await fixture.send({ type: "message_start", message });
			await fixture.send({ type: "message_end", message });
		}
		expectShown(shown, hidden);
	});

	it.each(cases)("replayed: $name", ({ messages, shown, hidden }) => {
		fixture.mode.renderSessionContext({ messages: messages() } as SessionContext);
		expectShown(shown, hidden);
	});

	it("hides a reply rejected before a rebuild once its correction arrives live", async () => {
		fixture.mode.renderSessionContext({ messages: [prompt("go"), reply(FIRST), rejection()] } as SessionContext);
		expectShown([FIRST], []);
		fixture.mode.initialChatRendered = true;
		const correction = reply(SECOND);
		await fixture.send(
			{ type: "message_start", message: { ...correction, content: [] } },
			{ type: "message_end", message: correction },
		);
		expectShown([SECOND], [FIRST]);
	});
});
