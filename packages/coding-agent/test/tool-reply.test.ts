import { expect, it } from "bun:test";
import type { ToolCall, ToolResultMessage } from "@thesiclab/trailcam-ai";
import { InternalUrlRouter } from "../src/internal-urls";
import { observeCollabGuests } from "../src/session/collab-private-turn";
import { convertToLlm } from "../src/session/messages";
import { SessionManager } from "../src/session/session-manager";
import { findToolExchange, toolCallReplyTarget } from "../src/session/transcript/tool-reply";
import type { ToolSession } from "../src/tools";
import { assistantMsg } from "./utilities";

const timestamp = Date.UTC(2026, 0, 1, 8, 7);
const call: ToolCall = { type: "toolCall", id: "call", name: "read", arguments: { path: "example.txt" } };
const result: ToolResultMessage = {
	role: "toolResult",
	toolName: "read",
	toolCallId: call.id,
	isError: false,
	content: [{ type: "text", text: "Output from the selected call" }],
	timestamp,
};

it("uses the existing agent-facing Reply marker for a completed tool exchange", () => {
	const manager = SessionManager.inMemory(import.meta.dir);
	manager.appendMessage({ ...assistantMsg(""), content: [call, { ...call, id: "neighbor" }] });
	const id = manager.appendMessage(result);
	manager.appendMessage({ ...result, toolCallId: "neighbor", content: [{ type: "text", text: "Wrong result" }] });
	const exchange = findToolExchange(manager.getBranchView(), { callId: call.id }, true)!;
	const [message] = convertToLlm([
		{ role: "user", content: "Explain this", timestamp, replyTo: toolCallReplyTarget(exchange) },
	]);
	expect(message).toMatchObject({
		content: `[reply to ${id} at 08:07: ${JSON.stringify('Tool: read\nArguments: {"path":"example.txt"}\nOutput:\nOutput from the selected call')}]\nExplain this`,
	});
});

it("bounds each excerpt, retains its spill link and reads the exact recorded result from history", async () => {
	const manager = SessionManager.inMemory(import.meta.dir);
	const args = { path: `${"a".repeat(3000)}END_OF_ARGUMENT` };
	const output = `first line\n${"b".repeat(6000)}\nEND_OF_OUTPUT`;
	manager.appendMessage({ ...assistantMsg(""), content: [{ ...call, arguments: args }] });
	const id = manager.appendMessage({
		...result,
		content: [{ type: "text", text: output }],
		details: { meta: { truncation: { artifactId: "12" } } },
	});
	const exchange = findToolExchange(manager.getBranchView(), { callId: call.id }, true)!;
	const { toolCall } = toolCallReplyTarget(exchange);
	const path = `history://current/tool/${id}`;
	expect(toolCall).toContain("Output:\nfirst line");
	expect(toolCall).toContain(path);
	expect(toolCall).toContain("local://12.log");
	expect(toolCall).not.toMatch(/END_OF_ARGUMENT|END_OF_OUTPUT/);
	const router = InternalUrlRouter.instance();
	const session = { sessionManager: manager, getSessionId: () => manager.getSessionId() } as ToolSession;
	expect((await router.resolve(path, { session })).content).toBe(
		`Tool: read\nArguments: ${JSON.stringify(args)}\nOutput:\n${output}`,
	);
	await expect(router.resolve(path, { session: { ...session, getSessionId: () => "another-session" } })).rejects.toThrow(
		"requires its owning session",
	);
});

it("keeps private call results out of shared history reads", async () => {
	const manager = SessionManager.inMemory(import.meta.dir);
	manager.appendMessage({ ...assistantMsg(""), content: [call] });
	const id = manager.appendMessage(result);
	manager.getEntry(id)!.privateTurn = "private-turn";
	const path = `history://current/tool/${id}`;
	const session = { sessionManager: manager, getSessionId: () => manager.getSessionId() } as ToolSession;
	const stop = observeCollabGuests(manager, () => true);
	try {
		expect(findToolExchange(manager.getBranchView(), { callId: call.id }, false)).toBeUndefined();
		await expect(InternalUrlRouter.instance().resolve(path, { session })).rejects.toThrow("no longer available");
	} finally {
		stop();
	}
});
