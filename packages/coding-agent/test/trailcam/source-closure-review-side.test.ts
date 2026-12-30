import { expect, test } from "bun:test";
import type { AgentMessage } from "@thesiclab/trailcam-agent-core";
import { textEvents } from "../../../ai/test/helpers/tai10-anthropic";
import { sseResponse } from "../../../ai/test/helpers/tai5";
import { runBtwTurn } from "../../src/session/btw-turn";
import { convertToLlm } from "../../src/session/messages";
import { SessionManager } from "../../src/session/session-manager";
import { changeSource, closedSources, filterClosedMessages } from "../../src/session/source-closure";
import {
	attachmentSource,
	essenceSource,
	fileSource,
	requestReceipt,
	workingMemory,
} from "../../src/session/working-memory";
import { id, RequestFixture } from "./fixtures/working-memory-request";

test("a user closure excludes its synthetic source ID from fresh conversions without changing the input", () => {
	const manager = SessionManager.inMemory();
	const closed = fileSource("closed.txt"),
		open = fileSource("open.txt");
	workingMemory(manager).publish({ partial: false, sources: [closed, open] });
	expect(changeSource(manager, closed.id, "close", "user").ok).toBe(true);
	const messages: AgentMessage[] = [
		{
			role: "fileMention",
			timestamp: 1,
			files: [
				{ path: "closed.txt", content: "synthetic A" },
				{ path: "open.txt", content: "synthetic B" },
			],
		},
	];
	for (let attempt = 0; attempt < 2; attempt++) {
		const projected = filterClosedMessages(messages, closedSources(manager));
		const ids = projected.flatMap(m => (m.role === "fileMention" ? m.files.map(f => fileSource(f.path).id) : []));
		expect(ids).toEqual([open.id]);
	}
	expect(messages[0]).toMatchObject({ files: [{ path: "closed.txt" }, { path: "open.txt" }] });
});

// Each handoff needs uncompacted input. Use an independent chat for each policy state,
// rather than asking to compact an already compacted branch a second time.
for (const kind of ["btw", "handoff"] as const) {
	test.each(["close", "reopen"] as const)(
		`${kind} dispatches after %s, without another main turn`,
		async action => {
			await using f = new RequestFixture();
			await f.init();
			const { manager, session } = await f.chat();
			await session.prompt("Plan the harvest.");
			expect(f.bodies).toHaveLength(1);
			const source = essenceSource(id.match, "Automatic");
			expect(changeSource(manager, source.id, "close", "user").ok).toBe(true);
			if (action === "reopen") expect(changeSource(manager, source.id, "open", "user").ok).toBe(true);
			const prompt = `Ordinary ${kind} question.`;
			if (kind === "btw") {
				await runBtwTurn(session, {
					question: prompt,
					conversationKey: "fixture",
					signal: AbortSignal.timeout(4000),
					onTextDelta() {},
				});
			} else {
				const events = textEvents("## Goal\nContinue the synthetic task.");
				f.replies.push(() =>
					sseResponse(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("")),
				);
				await session.compact(prompt, { mode: "handoff", signal: AbortSignal.timeout(4000) });
			}
			expect(f.bodies).toHaveLength(2);
			expect(f.bodies[1]).toContain(prompt);
			expect(closedSources(manager).has(source.id)).toBe(action === "close");
		},
		30_000,
	);
}

test("interleaved main and side conversions keep their own admission revisions", async () => {
	await using f = new RequestFixture();
	await f.init();
	const { manager, session } = await f.chat();
	const source = fileSource("fixture-id");
	workingMemory(manager).publish({ sources: [source], partial: false });
	const messages: AgentMessage[] = [{ role: "user", content: "Question.", timestamp: 1 }];
	const old = {};
	const earlier = await session.convertMessagesToLlm(messages, undefined, session.model, old);
	expect(changeSource(manager, source.id, "close", "user").ok).toBe(true);
	await session.prompt("An ordinary main turn.");
	expect(f.bodies).toHaveLength(1);
	const fresh = {};
	const current = await session.convertMessagesToLlm(messages, undefined, session.model, fresh);
	await expect(session.agent.buildSideRequestContext(earlier, undefined, undefined, old)).rejects.toThrow(
		"Working memory changed",
	);
	const context = await session.agent.buildSideRequestContext(current, undefined, undefined, fresh);
	expect(context.messages.filter(m => m.role === "user").map(m => m.timestamp)).toContain(1);
	expect(closedSources(manager).get(source.id)?.actor).toBe("user");
}, 30_000);

test("an unrecognized synthetic attachment on a final payload makes its receipt partial without inventing a source", () => {
	const messages = convertToLlm([{ role: "user", timestamp: 50, content: "Ordinary fixture question." }]);
	const receipt = requestReceipt(
		{ messages },
		{
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: "Ordinary fixture question." },
						{ type: "image", source: { type: "base64", media_type: "image/png", data: "YWJj" } },
					],
				},
			],
		},
	);
	expect(receipt.sources.map(s => s.id)).not.toContain(attachmentSource(50, 1).id);
	expect(receipt.partial).toBe(true);
});
