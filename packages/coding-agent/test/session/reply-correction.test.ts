import { expect, test } from "bun:test";
import type { AgentMessage } from "@thesiclab/trailcam-agent-core";
import { serializeConversation } from "@thesiclab/trailcam-agent-core/compaction/utils";
import type { AssistantMessage } from "@thesiclab/trailcam-ai";
import { preferredDialect } from "@thesiclab/trailcam-catalog/identity/dialect";
import { serializeConversation as snapcompact } from "@thesiclab/trailcam-snapcompact";
import { convertToLlm } from "../../src/session/messages";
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
const CORRECTED =
	"<system-notice>\nThe answer above is the corrected one, and it is the one the user has. Your earlier version, which a check caught, was withdrawn: do not rely on it or quote it as something you said.\n</system-notice>";
const REWRITTEN =
	"<system-notice>\nThe text above is your correction of your earlier answer, which a check caught. Rely on the text above, not on the earlier answer. The user sees both.\n</system-notice>";
const UNCHANGED =
	"<system-notice>\nNothing in your earlier answer, which a check caught, was corrected. That answer still stands as the real one, and the user sees it, with any text you wrote after it below.\n</system-notice>";
/** What the model is told right after `message`. */
const note = (message: AssistantMessage) => {
	const [, told] = convertToLlm([message]);
	return told && Array.isArray(told.content) && told.content[0]?.type === "text" ? told.content[0].text : undefined;
};
const text = (message: AssistantMessage) => message.content.flatMap(block => (block.type === "text" ? block.text : []));

test.each([
	["one line", pair("| 1 | wrong |", "| 1 | right |"), ORIGINAL.replace("wrong", "right")],
	[
		"two places",
		`${pair("| 1 | wrong |", "| 1 | right |")}\n\n${pair("The end.", "Done.")}`,
		ORIGINAL.replace("wrong", "right").replace("The end.", "Done."),
	],
	["a deleted ending", pair("\n\nThe end.", ""), ORIGINAL.replace("\n\nThe end.", "")],
	["a deleted table row", pair("| 2 | fine |", ""), ORIGINAL.replace("| 2 | fine |\n", "")],
	["a deleted first line", pair("| a | b |", ""), ORIGINAL.replace("| a | b |\n", "")],
	["a deleted last line", pair("The end.", ""), ORIGINAL.replace("\nThe end.", "")],
	["a deleted part of a line", pair(" end", ""), ORIGINAL.replace(" end", "")],
	["a deleted row with its line break", pair("\n| 2 | fine |", ""), ORIGINAL.replace("\n| 2 | fine |", "")],
	["a deleted line with the blank one above", pair("\nThe end.", ""), ORIGINAL.replace("\nThe end.", "")],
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
	expect(message.correction).toEqual({ rejectedReply: 1, caughtBy: "mine", outcome: "applied" });
	expect(note(message)).toBe(CORRECTED);
});

test.each([
	["text that is not there", pair("| 9 | wrong |", "x")],
	["text that is there twice", pair("fine", "good")],
	["one of two pairs that does not fit", `${pair("wrong", "right")}\n${pair("absent", "x")}`],
	["words around the pairs", `Here is the fix:\n${pair("wrong", "right")}`],
])("the agent's text stays as it is: %s", (_name, answer) => {
	const message = correct(answer);
	expect(text(message)).toEqual([answer]);
	expect(message.correction).toEqual({ rejectedReply: 1, caughtBy: "mine", outcome: "unchanged" });
	expect(note(message)).toBe(UNCHANGED);
});

test("a correction in another form counts instead of the answer the check caught", () => {
	const message = correct("Row 1 is right now.");
	expect(text(message)).toEqual(["Row 1 is right now."]);
	expect(note(message)).toBe(REWRITTEN);
});

test("only the finished answer to a check's request is taken as a correction", () => {
	const answer = pair("wrong", "right");
	const next: AgentMessage = { role: "user", content: "Never mind.", timestamp: 2.5 };
	for (const message of [
		correct(answer, { stopReason: "aborted" }),
		correct(answer, {}, [next]),
		correct(answer, {}, [], ""),
	]) {
		expect(text(message)).toEqual([answer]);
		expect(note(message)).toBeUndefined();
	}
});

test("a later answer in the same turn is not taken for the correction", () => {
	const applied = correct(pair("wrong", "right"));
	const later = correct("The background build passed.", { timestamp: 5 }, [applied]);
	expect(later.correction).toBeUndefined();
	expect(note(later)).toBeUndefined();
});

test("a correction cut off at the length limit leaves the original as the real answer", () => {
	for (const answer of [pair("wrong", "right"), "Row 1 is"])
		expect(note(correct(answer, { stopReason: "length" }))).toBe(UNCHANGED);
});

test("every summary format keeps the note after the answer it is about", () => {
	const converted = convertToLlm([correct(pair("wrong", "right"))]);
	const dialects = ["claude-sonnet-4-5", "gpt-5.4", "gemini-3-pro", "qwen3-max", "deepseek-v3", "glm-4.6"];
	for (const summary of [
		snapcompact(converted),
		...dialects.map(id => serializeConversation(converted, preferredDialect(id))),
	]) {
		expect(summary).toContain("| 1 | right |");
		expect(summary.indexOf("was withdrawn")).toBeGreaterThan(summary.indexOf("| 1 | right |"));
	}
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
