import { expect, test } from "bun:test";
import type { UserMessage } from "@thesiclab/trailcam-ai";
import type { SessionMessageEntry } from "../../src/session/session-entries";
import { learningSlices, toolLine } from "../../src/trailcam/essence/learning-slice";
import { separateRecallCorrections } from "../../src/trailcam/essence/recall-misses";

function user(id: string, content: string, fields?: Partial<UserMessage>): SessionMessageEntry {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: "",
		message: {
			role: "user",
			attribution: "user",
			content,
			timestamp: 0,
			...fields,
		},
	};
}

test("learning uses visible human text rather than expanded attachments, secret chips or hidden steers", () => {
	const branch = [
		user("before", "old conversation"),
		user("input", "expanded attachment or secret", {
			richText: [
				"Keep replies short",
				{ type: "paste", n: 1, content: "attachment body" },
				{ type: "secret", id: "credential-name" },
			],
		}),
		user("notice", "hidden continuation", { synthetic: true }),
		user("parent", "private parent steer", {
			parentIrc: { from: "parent", body: "private parent steer" },
		}),
	];
	expect([...learningSlices(branch, 1, 3)]).toEqual([
		{
			start: 1,
			end: 1,
			firstId: "input",
			lastId: "input",
			messages: [{ role: "user", text: "Keep replies short  " }],
		},
	]);
});

test("pastes, quoted examples, assistant replies, and tool lines are not recall corrections", () => {
	const phrase = "You should already know this.";
	const branch = [
		user("paste", phrase, { richText: [{ type: "paste", n: 1, content: phrase }] }),
		user("quote", `She said: “Here we go. ${phrase} Again.”`),
		user("example", `Example output. ${phrase}`),
		user("code", "```\n" + phrase + "\n```"),
		user("block", `> ${phrase}`),
		user("new", "You should remember this: my paperback covers are matte."),
		user("actual", phrase),
	];
	const [slice] = learningSlices(branch, 0, branch.length - 1);
	if (!slice || "reason" in slice) throw new Error("expected messages");
	const { topics, messages } = separateRecallCorrections([
		...slice.messages,
		{ role: "assistant", text: phrase },
		{ role: "assistant", text: `[tool] bash: ${phrase}` },
	]);
	expect(topics).toHaveLength(1);
	expect(messages.filter(m => m.role === "user").map(m => m.text)).toEqual([
		`She said: “Here we go. ${phrase} Again.”`,
		`Example output. ${phrase}`,
		"```\n" + phrase + "\n```",
		`> ${phrase}`,
		"You should remember this: my paperback covers are matte.",
	]);
});

test("oversized and JSON-escaped messages cannot swallow later eligible ranges", () => {
	const branch = [
		user("a", "a"),
		user("large", "漢".repeat(5500)),
		user("escaped", "\u0000".repeat(4200)),
		user("b", "b"),
	];
	const slices = [...learningSlices(branch, 0, 3)];
	expect(slices.map(s => [s.firstId, s.lastId, "reason" in s ? s.reason : s.messages.map(m => m.text)])).toEqual([
		["a", "a", ["a"]],
		["large", "large", "message_too_large"],
		["escaped", "escaped", "message_too_large"],
		["b", "b", ["b"]],
	]);
});

test("each tool call is one short line with secrets masked; results and tool-turn prose stay out", () => {
	const assistant = (id: string, stopReason: "toolUse" | "stop", content: unknown[]): SessionMessageEntry =>
		({
			type: "message",
			id,
			parentId: null,
			timestamp: "",
			message: { role: "assistant", stopReason, content, timestamp: 0 },
		}) as unknown as SessionMessageEntry;
	const result = {
		type: "message",
		id: "result",
		parentId: null,
		timestamp: "",
		message: { role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "OUTPUT" }] },
	} as unknown as SessionMessageEntry;
	const branch = [
		user("ask", "Check the oven log."),
		assistant("call", "toolUse", [
			{ type: "text", text: "Let me look." },
			{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "cat oven.log  # token=abc123secret" } },
			{ type: "toolCall", id: "c2", name: "read", arguments: { path: `/srv/${"x".repeat(300)}` } },
		]),
		result,
		assistant("reply", "stop", [{ type: "text", text: "The oven runs hot." }]),
	];
	const [slice] = [...learningSlices(branch, 0, 3)];
	if (!slice || "reason" in slice) throw new Error("expected messages");
	expect(slice.messages).toHaveLength(2);
	const lines = slice.messages[1].text.split("\n");
	expect(lines[0]).toBe("[tool] bash: cat oven.log # [redacted]");
	expect(lines[1]).toStartWith("[tool] read: /srv/xxx");
	expect(lines[1].length).toBe(163);
	expect(lines[2]).toBe("The oven runs hot.");
	expect(slice.messages[1].text).not.toContain("OUTPUT");
	expect(slice.messages[1].text).not.toContain("Let me look.");
});

test("tool lines never split a sword emoji at the 160-code-unit cutoff", () => {
	const prefix = "[tool] bash: ";
	const fits = "x".repeat(158 - prefix.length) + "🗡";
	expect(toolLine("bash", { command: `${fits}tail` })).toBe(`${prefix}${fits}...`);
	const straddles = "x" + fits;
	expect(toolLine("bash", { command: `${straddles}tail` })).toBe(`${prefix}x${fits.slice(0, -2)}...`);
});
