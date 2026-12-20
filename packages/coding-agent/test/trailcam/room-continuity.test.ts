import { expect, test } from "bun:test";
import { RoomConversation } from "../../src/trailcam/room/conversation";
import type { RoomModelInput } from "../../src/trailcam/room/local";
import { MAX_TEXT_BYTES } from "../../src/trailcam/room/transport";

const inboundTokenSha256 = "a".repeat(64);
const injectedSecretRef = "$$SEC1$$";

test("an offline rollover preserves only the addressed recap until the next successful turn", async () => {
	const delivered: { text: string; context?: string }[] = [];
	let online = true;
	const rows: string[] = [];
	const room = new RoomConversation(
		{
			localAlias: "local",
			peerAlias: "hermes",
			listenPort: 8766,
			inboundTokenSha256,
			peer: { url: "http://127.0.0.1:15181/hermes-room/a2a" },
		},
		heading => rows.push(heading),
		async () => "NONE",
		async (_peer, text, context) => {
			delivered.push({ text, context });
			if (!online) throw new Error("Hermes is offline.");
			return { text: "A reply from Hermes." };
		},
	);
	try {
		await room.send("both", "Shared lane only.");
		await room.receive("Inbound lane only.", "desktop", new AbortController().signal);
		for (let i = 0; i < 5; i++) await room.send("peer", `Direct lane message ${i}.`);
		online = false;
		await room.send("peer", "Failed rollover message.");
		expect(delivered).toHaveLength(7);
		expect(rows.some(row => row.includes("offline"))).toBe(true);
		online = true;
		await room.send("peer", "What about after that?");
		const direct = delivered.slice(1);
		expect(new Set(direct.slice(0, 5).map(item => item.context)).size).toBe(1);
		expect(direct[0]?.context).not.toBe(delivered[0]?.context);
		expect(direct[5]?.context).not.toBe(direct[4]?.context);
		expect(direct[6]?.context).toBe(direct[5]?.context);
		expect(direct[5]?.text).toContain("Direct lane message 4.");
		expect(direct[6]?.text).toContain("Direct lane message 4.");
		expect(direct[6]?.text).toContain("What about after that?");
		expect(direct[6]?.text).not.toMatch(
			/Failed rollover message|Direct lane message 0|Shared lane only|Inbound lane only/,
		);
		await room.send("peer", "Same context after recovery.");
		expect(delivered.at(-1)).toEqual({ text: "Same context after recovery.", context: direct[6]?.context });
		expect(rows.some(row => row.includes("turn limit"))).toBe(true);
		room.reset();
		await room.send("peer", "Clean slate.");
		expect(delivered.at(-1)?.context).not.toBe(direct[5]?.context);
		expect(delivered.at(-1)?.text).toBe("Clean slate.");
	} finally {
		room.close();
	}
});

test("reset aborts an isolated reply and keeps late peer data out of new turns", async () => {
	const release = Promise.withResolvers<string>();
	const rows: string[] = [];
	const input: string[] = [];
	const room = new RoomConversation(
		{
			localAlias: "local",
			peerAlias: "hermes",
			listenPort: 8766,
			inboundTokenSha256,
			peer: { url: "http://127.0.0.1:15181/hermes-room/a2a" },
		},
		(heading, text) => rows.push(`${heading}\n${text ?? ""}`),
		async (turn: RoomModelInput) => {
			input.push(JSON.stringify(turn));
			return turn.peerText?.startsWith("Old") ? release.promise : "New answer.";
		},
	);
	const signal = new AbortController().signal;
	const pending = room.receive(`Old question includes ${injectedSecretRef}`, "desktop", signal);
	room.reset();
	release.resolve("Late answer.");
	await expect(pending).rejects.toThrow();
	expect(rows.join("\n")).not.toContain("Late answer.");
	expect(input[0]).toContain("[REDACTED]");
	expect(input[0]).not.toContain(injectedSecretRef);
	await expect(room.receive("New question.", "desktop", signal)).resolves.toBe("New answer.");
	expect(input[1]).not.toContain("Old question");
	room.close();
});

const peerQuestion = "Which of these should we use?";
const peerQuestionSuffix = `\nQUESTION: ${peerQuestion}`;
for (const openingBytes of [13_000, MAX_TEXT_BYTES - Buffer.byteLength(peerQuestionSuffix)]) {
	test(`Hermes's question retains its ${openingBytes}-byte opening and the current user prompt`, async () => {
		const prompt = `${"Compare the choices. ".repeat(20)}Use the cheaper one.`;
		const choice = "A is dearer; B is cheaper.";
		const placeholder = "$$SEC1$$";
		const tail = ` ${choice} ${placeholder}`;
		const opening = "Comparison. ".padEnd(openingBytes - tail.length, "Comparison. ") + tail;
		const calls: string[] = [];
		const inputs: RoomModelInput[] = [];
		const room = new RoomConversation(
			{
				localAlias: "local",
				peerAlias: "hermes",
				listenPort: 8766,
				inboundTokenSha256,
				peer: { url: "http://127.0.0.1:15181/hermes-room/a2a" },
			},
			() => {},
			async input => {
				inputs.push(structuredClone(input));
				return input.peerOpening?.endsWith(`${choice} [REDACTED]`) && input.sharedPrompt === prompt
					? "Use B."
					: "Not enough context.";
			},
			async (_peer, text) => {
				calls.push(text);
				return { text: calls.length === 1 ? opening + peerQuestionSuffix : "B it is.\nQUESTION: Why?" };
			},
		);
		try {
			await room.send("both", prompt);
			expect(calls).toHaveLength(2);
			expect(calls[1]).toEndWith("Use B.");
			expect(inputs).toEqual([
				{
					purpose: "peer-question",
					history: [],
					sharedPrompt: prompt,
					peerText: peerQuestion,
					peerOpening: opening.replace(placeholder, "[REDACTED]"),
				},
			]);
		} finally {
			room.close();
		}
	});
}

test("an answer to a local question reaches the isolated model with the full exchange, not its recap", async () => {
	const prompt = `${"Pick a deployment plan. ".repeat(20)}Avoid downtime.`;
	const opening = `${"There are two deployment plans. ".repeat(15)}Only green can be rolled back.`;
	const question = `${"Check the regional deployment restrictions. ".repeat(12)}Can green run in the west?`;
	const answer = `${"The rollout policy permits exceptions. ".repeat(12)}Yes. ${injectedSecretRef}`;
	const calls: string[] = [];
	const rows: string[] = [];
	const inputs: RoomModelInput[] = [];
	const room = new RoomConversation(
		{
			localAlias: "local",
			peerAlias: "hermes",
			listenPort: 8766,
			inboundTokenSha256,
			peer: { url: "http://127.0.0.1:15181/hermes-room/a2a" },
		},
		(_heading, text) => {
			if (text) rows.push(text);
		},
		async input => {
			inputs.push(structuredClone(input));
			if (input.purpose === "inbound") return "Private to the other room lane.";
			if (input.purpose === "choose-question") {
				return input.sharedPrompt === prompt ? `QUESTION: ${question}` : "NONE";
			}
			return input.localQuestion?.endsWith("Can green run in the west?") &&
				input.peerOpening?.endsWith("Only green can be rolled back.") &&
				input.peerText?.endsWith("Yes. [REDACTED]")
				? "Deploy green in the west."
				: "Not enough context.";
		},
		async (_peer, text) => {
			calls.push(text);
			return { text: calls.length === 1 ? "Earlier Hermes reply." : calls.length === 2 ? opening : answer };
		},
	);
	try {
		const earlier = "Earlier user prompt.";
		await room.send("both", earlier);
		await room.receive("Other room lane.", "desktop", new AbortController().signal);
		await room.send("both", prompt);
		expect(calls).toHaveLength(3);
		expect(calls[2]).toEndWith(question);
		expect(rows.at(-1)).toBe("Deploy green in the west.");
		expect(inputs.at(-1)).toEqual({
			purpose: "peer-answer",
			history: [
				{ from: "you", text: earlier },
				{ from: "hermes", text: "Earlier Hermes reply." },
			],
			sharedPrompt: prompt,
			peerText: answer.replace(injectedSecretRef, "[REDACTED]"),
			peerOpening: opening,
			localQuestion: question,
		});
	} finally {
		room.close();
	}
});
