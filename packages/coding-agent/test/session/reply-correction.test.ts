import { expect, test } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { applyCorrection, correctionRequest } from "../../src/session/reply-correction";
import { assistantMessage } from "../helpers/tcodingagen17";

const ORIGINAL = "| a | b |\n|---|---|\n| 1 | wrong |\n| 2 | fine |\n| 3 | fine |\n\nThe end.";
const pair = (old: string, next: string) => `<old>\n${old}\n</old>\n<new>\n${next}\n</new>`;

/** The agent's `answer` after a check sent ORIGINAL back. */
function correct(answer: string, over: Partial<AssistantMessage> = {}, after: AgentMessage[] = [], caughtBy = "mine") {
	const message = assistantMessage(answer, { timestamp: 3, ...over });
	const history = [
		{ role: "user", content: "Table?", timestamp: 0 },
		assistantMessage(ORIGINAL, { timestamp: 1 }),
		{
			role: "custom",
			customType: "session-stop-continuation",
			content: correctionRequest("Row 1 is wrong.", true),
			display: false,
			details: { rejectedReply: 1, ...(caughtBy && { caughtBy }) },
			timestamp: 2,
		},
		...after,
	] as AgentMessage[];
	applyCorrection(message, history);
	return message;
}
const text = (message: AssistantMessage) => message.content.flatMap(block => (block.type === "text" ? block.text : []));

test.each([
	["one line", pair("| 1 | wrong |", "| 1 | right |"), ORIGINAL.replace("wrong", "right")],
	[
		"two places",
		`${pair("| 1 | wrong |", "| 1 | right |")}\n\n${pair("The end.", "Done.")}`,
		ORIGINAL.replace("wrong", "right").replace("The end.", "Done."),
	],
	["a deleted line", pair("\n\nThe end.", ""), ORIGINAL.replace("\n\nThe end.", "")],
	["pairs in a code fence", `\`\`\`xml\n${pair("wrong", "right")}\n\`\`\``, ORIGINAL.replace("wrong", "right")],
	[
		"a reply marker before the pairs",
		`<reply-to id="a1"/>\n${pair("wrong", "right")}`,
		ORIGINAL.replace("wrong", "right"),
	],
	["text with $& in it", pair("wrong", "$& $1"), ORIGINAL.replace("wrong", () => "$& $1")],
])("replacements give the full corrected answer: %s", (_name, answer, full) => {
	const message = correct(answer);
	expect(text(message)).toEqual([full]);
	expect(message.correctedReply).toEqual({ rejectedReply: 1, caughtBy: "mine" });
});

test.each([
	["text that is not there", pair("| 9 | wrong |", "x")],
	["text that is there twice", pair("fine", "good")],
	["one of two pairs that does not fit", `${pair("wrong", "right")}\n${pair("absent", "x")}`],
	["a whole new answer", "Row 1 is right now."],
	["words around the pairs", `Here is the fix:\n${pair("wrong", "right")}`],
])("the agent's text stays as it is: %s", (_name, answer) => {
	const message = correct(answer);
	expect(text(message)).toEqual([answer]);
	expect(message.correctedReply).toBeUndefined();
});

test("only the finished answer to a check's request is taken as a correction", () => {
	const answer = pair("wrong", "right");
	const next: AgentMessage = { role: "user", content: "Never mind.", timestamp: 2.5 };
	for (const message of [
		correct(answer, { stopReason: "aborted" }),
		correct(answer, {}, [next]),
		correct(answer, {}, [], ""),
	])
		expect(text(message)).toEqual([answer]);
});

test("the provider's own copy of the answer gets the corrected text, or is dropped", () => {
	const answer = pair("wrong", "right");
	const payload = (parts: string[]) =>
		({
			type: "openaiResponsesHistory",
			items: [{ type: "message", content: parts.map(part => ({ type: "output_text", text: part })) }],
		}) as unknown as AssistantMessage["providerPayload"];
	const full = ORIGINAL.replace("wrong", "right");
	expect(correct(answer, { providerPayload: payload([answer]) }).providerPayload).toEqual(payload([full]));
	expect(correct(answer, { providerPayload: payload([answer, "more"]) }).providerPayload).toBeUndefined();
});
