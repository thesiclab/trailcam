import { expect, test } from "bun:test";
import { RoomConversation } from "../../src/trailcam/room/conversation";
import type { RoomModelInput } from "../../src/trailcam/room/local";
import { listenPeer } from "../../src/trailcam/room/transport";

const inboundToken = "i".repeat(64);
const outboundToken = "o".repeat(64);

test("outbound rollover keeps recent text from only the addressed conversation", async () => {
	const delivered: { text: string; context: string }[] = [];
	const remote = listenPeer({
		hostname: "127.0.0.1",
		port: 0,
		name: "hermes",
		token: outboundToken,
		async receive(text, context) {
			delivered.push({ text, context });
			return "A reply from Hermes.";
		},
	});
	const rows: string[] = [];
	const room = new RoomConversation(
		{
			localAlias: "local",
			peerAlias: "hermes",
			listenPort: 8766,
			inboundToken,
			peer: { url: remote.url, token: outboundToken },
		},
		heading => rows.push(heading),
		async () => "NONE",
	);
	try {
		await room.send("both", "Shared lane only.");
		await room.receive("Inbound lane only.", "desktop", new AbortController().signal);
		for (let i = 0; i < 5; i++) await room.send("peer", `Direct lane message ${i}.`);
		await room.send("peer", "What about after that?");
		const direct = delivered.slice(1);
		expect(new Set(direct.slice(0, 5).map(item => item.context)).size).toBe(1);
		expect(direct[0]?.context).not.toBe(delivered[0]?.context);
		expect(direct[5]?.context).not.toBe(direct[4]?.context);
		expect(direct[5]?.text).toContain("Direct lane message 4.");
		expect(direct[5]?.text).not.toMatch(/Direct lane message 0|Shared lane only|Inbound lane only/);
		expect(rows.some(row => row.includes("turn limit"))).toBe(true);
		room.reset();
		await room.send("peer", "Clean slate.");
		expect(delivered.at(-1)?.context).not.toBe(direct[5]?.context);
		expect(delivered.at(-1)?.text).toBe("Clean slate.");
	} finally {
		room.close();
		remote.stop();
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
			inboundToken,
			peer: { url: "http://127.0.0.1:9900/", token: outboundToken },
		},
		(heading, text) => rows.push(`${heading}\n${text ?? ""}`),
		async (turn: RoomModelInput) => {
			input.push(JSON.stringify(turn));
			return turn.peerText?.startsWith("Old") ? release.promise : "New answer.";
		},
	);
	const signal = new AbortController().signal;
	const pending = room.receive(`Old question includes ${outboundToken}`, "desktop", signal);
	room.reset();
	release.resolve("Late answer.");
	await expect(pending).rejects.toThrow();
	expect(rows.join("\n")).not.toContain("Late answer.");
	expect(input[0]).toContain("[REDACTED]");
	expect(input[0]).not.toContain(outboundToken);
	await expect(room.receive("New question.", "desktop", signal)).resolves.toBe("New answer.");
	expect(input[1]).not.toContain("Old question");
	room.close();
});
