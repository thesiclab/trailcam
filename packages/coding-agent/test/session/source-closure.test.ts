import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@thesiclab/trailcam-agent-core";
import type { AssistantMessage, ToolCall, ToolResultMessage } from "@thesiclab/trailcam-ai";
import { SessionManager } from "../../src/session/session-manager";
import { MemorySessionStorage } from "../../src/session/session-storage";
import {
	changeSource,
	closedSources,
	closureRevision,
	filterClosedMessages,
	filterClosureEntries,
} from "../../src/session/source-closure";
import { attachmentSource, essenceSource, fileSource, workingMemory } from "../../src/session/working-memory";

const source = fileSource("fixture.txt");
function manager(manager = SessionManager.inMemory()) {
	workingMemory(manager).publish({ sources: [source, essenceSource("portrait", "Automatic")], partial: false });
	return manager;
}
const read = (id: string, path = "fixture.txt"): ToolCall => ({
	type: "toolCall",
	name: "read",
	id,
	arguments: { path },
});
function assistant(...content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		api: "anthropic-messages",
		provider: "anthropic",
		model: "fixture",
		content,
		timestamp: 2,
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
	};
}
function result(id: string, text: string, isError = false): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: "read",
		content: [{ type: "text", text }],
		isError,
		timestamp: 3,
	};
}

describe("working source controls", () => {
	it("keeps the person's close sticky across later reads, compaction and reopening the journal", async () => {
		const storage = new MemorySessionStorage();
		const chat = manager(SessionManager.create("/cwd", "/sessions", storage));
		const first = chat.appendMessage({ role: "user", content: "Fixture instruction", timestamp: 1 });
		expect(changeSource(chat, source.id, "close", "agent").ok).toBe(true);
		expect(changeSource(chat, source.id, "close", "user").ok).toBe(true);
		const epoch = closureRevision(chat);
		chat.appendMessage(assistant(read("again")));
		chat.appendMessage(result("again", "SYNTHETIC_TOKEN"));
		chat.appendCompaction("Fixture summary", undefined, first, 10);
		const file = chat.getSessionFile()!;
		await chat.ensureOnDisk();
		await chat.close();
		const resumed = await SessionManager.open(file, "/sessions", storage);
		try {
			expect(closedSources(resumed).get(source.id)?.actor).toBe("user");
			expect(closureRevision(resumed)).toBe(epoch);
			expect(changeSource(resumed, source.id, "open", "agent").ok).toBe(false);
			expect(changeSource(resumed, source.id, "open", "user").ok).toBe(true);
			expect(closedSources(resumed).has(source.id)).toBe(false);
			expect(closureRevision(resumed)).not.toBe(epoch);
		} finally {
			await resumed.close();
		}
	});

	it("requires a successful new deliberate read to reopen an agent closure, not an old in-flight result", () => {
		const chat = manager();
		chat.appendMessage(assistant(read("earlier")));
		changeSource(chat, source.id, "close", "agent");
		const inFlight = closedSources(chat);
		chat.appendMessage(result("earlier", "OLD"));
		chat.appendMessage(assistant(read("fail")));
		chat.appendMessage(result("fail", "FAILED", true));
		expect(closedSources(chat).has(source.id)).toBe(true);
		chat.appendMessage(assistant(read("new", "./fixture.txt:3-4")));
		chat.appendMessage(result("new", "NEW"));
		expect(closedSources(chat).has(source.id)).toBe(false);
		expect(inFlight.has(source.id)).toBe(true);
	});

	it("rejects protected and invented IDs and does not inherit copied policy from another chat", () => {
		const chat = manager();
		expect(changeSource(chat, essenceSource("portrait", "Manual").id, "close", "user").ok).toBe(false);
		expect(changeSource(chat, "unknown", "close", "agent").ok).toBe(false);
		const rule = essenceSource("landscape:action-rules", "Manual");
		workingMemory(chat).publish({
			sources: [source, rule, { ...rule, group: "Fixed", closable: false }],
			partial: false,
		});
		expect(changeSource(chat, rule.id, "close", "user").ok).toBe(false);
		changeSource(chat, source.id, "close", "user");
		const other = { getSessionId: () => "other-chat", getEntries: () => chat.getEntries() };
		expect(closedSources(other).size).toBe(0);
		expect(closureRevision(other)).toBeUndefined();
	});

	it("filters file mentions, multiple read pairs and composite archives without touching instructions or history", () => {
		const chat = manager();
		const inputs = [
			{
				role: "user",
				content: "KEEP_INSTRUCTION",
				timestamp: 1,
				replyTo: { id: "prior-result", excerpt: "CLOSED_MARK", at: 0, toolCall: "CLOSED_MARK" },
			},
			{
				role: "fileMention",
				timestamp: 4,
				files: [
					{ path: "fixture.txt", content: "CLOSED_MARK" },
					{ path: "other.txt", content: "KEEP_FILE" },
				],
			},
			assistant(read("a", "fixture.txt:raw"), read("b", "other.txt"), read("mixed", "other.txt;fixture.txt")),
			result("a", "CLOSED_MARK"),
			result("b", "KEEP_RESULT"),
			result("mixed", "CLOSED_MARK"),
			{
				role: "compactionSummary",
				timestamp: 5,
				summary: "CLOSED_MARK",
				tokensBefore: 25,
				retainedPrompts: [{ type: "text", text: "KEEP_ARCHIVED_INSTRUCTION" }],
			},
		] satisfies AgentMessage[];
		for (const m of inputs) {
			if (m.role === "compactionSummary") chat.appendCompaction(m.summary, undefined, chat.getLeafId()!, m.tokensBefore);
			else chat.appendMessage(m);
		}
		changeSource(chat, source.id, "close", "user");
		const closed = closedSources(chat);
		const wire = JSON.stringify(filterClosedMessages(inputs, closed));
		for (const keep of ["KEEP_INSTRUCTION", "KEEP_ARCHIVED_INSTRUCTION", "KEEP_FILE", "KEEP_RESULT"])
			expect(wire).toContain(keep);
		expect(wire).not.toContain("CLOSED_MARK");
		expect(JSON.stringify(filterClosureEntries(chat.getModelBranch(), closed))).not.toContain("CLOSED_MARK");
		expect(JSON.stringify(inputs)).toContain("CLOSED_MARK");
		expect(JSON.stringify(chat.getBranch())).toContain("CLOSED_MARK");
	});

	it("filters resolved file paths and reopens an agent closure when a new successful read resolves to it", () => {
		const chat = manager();
		const canonical = fileSource("/fixture/resolved.txt");
		workingMemory(chat).publish({ sources: [canonical], partial: false });
		changeSource(chat, canonical.id, "close", "agent");
		const messages = [
			assistant(read("alias", "resolved.txt")),
			{
				...result("alias", "CLOSED_ALIAS"),
				details: { meta: { source: { type: "path", value: "/fixture/resolved.txt" } } },
			},
		];
		expect(JSON.stringify(filterClosedMessages(messages, closedSources(chat)))).not.toContain("CLOSED_ALIAS");
		for (const m of messages) chat.appendMessage(m);
		expect(closedSources(chat).has(canonical.id)).toBe(false);
	});

	it("omits generated locator notices and file reads derived from a closed attachment", () => {
		const chat = manager();
		const upload = attachmentSource(1, 1);
		workingMemory(chat).publish({ sources: [upload], partial: false });
		changeSource(chat, upload.id, "close", "user");
		const branch: AgentMessage[] = [
			{
				role: "custom",
				customType: "image-attachment",
				display: false,
				timestamp: 1,
				content: "CLOSED_LOCATOR",
				details: { index: 1, path: "example.png" },
			},
			{
				role: "user",
				timestamp: 1,
				content: [
					{ type: "text", text: "KEEP_TEXT" },
					{ type: "image", mimeType: "image/png", data: "CLOSED_IMAGE_BYTES" },
				],
			},
			assistant(read("again", "example.png")),
			result("again", "CLOSED_OUTPUT"),
		];
		const outgoing = JSON.stringify(filterClosedMessages(branch, closedSources(chat)));
		expect(outgoing).toContain("KEEP_TEXT");
		expect(outgoing).not.toContain("CLOSED_");
		expect(outgoing).not.toContain("example.png");
	});

	it("never displays arbitrary stored labels or treats a fixed ID as closable", () => {
		const chat = manager();
		changeSource(chat, source.id, "close", "user");
		const event = chat.getEntries().find(e => e.type === "custom");
		if (!event || event.type !== "custom") throw new Error("Missing journal event");
		chat.appendCustomEntry(event.customType, {
			sessionId: chat.getSessionId(),
			id: source.id,
			action: "close",
			actor: "user",
			source: { ...source, label: "UNTRUSTED_PRIVATE_TEXT", reason: "UNTRUSTED_PRIVATE_TEXT" },
		});
		chat.appendCustomEntry(event.customType, {
			sessionId: chat.getSessionId(),
			id: "identity",
			action: "close",
			actor: "user",
			source: { ...source, id: "identity" },
		});
		expect(JSON.stringify([...closedSources(chat).values()])).not.toContain("UNTRUSTED_PRIVATE_TEXT");
		expect(closedSources(chat).has("identity")).toBe(false);
	});

	it("preserves media positions and user text while discarding opaque native continuation state", () => {
		const chat = manager();
		const first = attachmentSource(1, 1);
		workingMemory(chat).publish({ sources: [first], partial: false });
		changeSource(chat, first.id, "close", "user");
		const messages: AgentMessage[] = [
			{
				role: "user",
				timestamp: 1,
				content: [
					{ type: "text", text: "KEEP" },
					{ type: "image", data: "CLOSED_IMAGE", mimeType: "image/png" },
					{ type: "image", data: "OPEN_IMAGE", mimeType: "image/png" },
				],
			},
			{ ...assistant({ type: "text", text: "Answer" }), responseId: "PRIVATE_CONTINUATION" },
		];
		const projected = filterClosedMessages(messages, closedSources(chat));
		const firstTurn = projected[0];
		expect(firstTurn?.role === "user" && Array.isArray(firstTurn.content) && firstTurn.content[2]).toEqual({
			type: "image",
			data: "OPEN_IMAGE",
			mimeType: "image/png",
		});
		expect(JSON.stringify(projected)).not.toContain("CLOSED_IMAGE");
		expect(JSON.stringify(projected)).not.toContain("PRIVATE_CONTINUATION");
		expect(JSON.stringify(messages)).toContain("PRIVATE_CONTINUATION");
	});
});
