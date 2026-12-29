import { afterEach, expect, test } from "bun:test";
import type { AgentMessage } from "@thesiclab/trailcam-agent-core";
import { BRIDGE_PREFIX, BridgeServer, parseListen } from "../../src/trailcam/bridge";

const token = "secret-token";
let server: BridgeServer | undefined;
const sent: string[] = [];

afterEach(() => {
	server?.stop();
	server = undefined;
	sent.length = 0;
});

function open(send: (text: string) => Promise<void> = async text => void sent.push(text)): BridgeServer {
	server = new BridgeServer({ hostname: "127.0.0.1", port: 0, token, name: "Mabus", send });
	return server;
}

const user = (text: string, synthetic = false) => ({ role: "user", content: text, synthetic }) as AgentMessage;
const assistant = { role: "assistant", content: [] } as unknown as AgentMessage;
const auth = { authorization: `Bearer ${token}` };

function chat(s: BridgeServer, body: unknown): Promise<Response> {
	return fetch(`${s.url}v1/chat/completions`, {
		method: "POST",
		headers: { ...auth, "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

/** The streamed content of an SSE chat completion, and whether it ended with [DONE]. */
async function streamed(response: Response): Promise<{ content: string; done: boolean }> {
	let content = "";
	let done = false;
	for (const line of (await response.text()).split("\n")) {
		if (!line.startsWith("data: ")) continue;
		const data = line.slice(6);
		if (data === "[DONE]") done = true;
		else content += JSON.parse(data).choices[0].delta.content ?? "";
	}
	return { content, done };
}

test("every request needs the bearer token", async () => {
	const s = open();
	expect((await fetch(`${s.url}v1/models`)).status).toBe(401);
	expect((await fetch(`${s.url}v1/models`, { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
	expect((await chat(s, {})).status).toBe(400);
	expect(sent).toEqual([]);
});

test("lists one model under the configured name", async () => {
	const s = open();
	const body = (await (await fetch(`${s.url}v1/models`, { headers: auth })).json()) as { data: { id: string }[] };
	expect(body.data.map(m => m.id)).toEqual(["Mabus"]);
});

test("sends only the newest user message, marked, and streams the session's reply", async () => {
	const s = open();
	const response = await chat(s, {
		model: "Mabus",
		stream: true,
		messages: [
			{ role: "user", content: "old question" },
			{ role: "assistant", content: "old answer" },
			{ role: "user", content: [{ type: "text", text: "hello there" }] },
		],
	});
	expect(response.headers.get("content-type")).toBe("text/event-stream");
	expect(sent).toEqual([`${BRIDGE_PREFIX}hello there`]);

	s.messageStart(user(sent[0]));
	s.messageStart(assistant);
	s.textDelta("Hi ");
	s.textDelta("Dan.");
	s.messageStart(assistant); // after a tool call
	s.textDelta("Done.");
	s.messageStart(user("continue", true)); // synthetic: same reply
	s.agentEnd(true, false); // continuation scheduled: still open
	s.textDelta(" More.");
	s.agentEnd(false, false);

	expect(await streamed(response)).toEqual({ content: "Hi Dan.\n\nDone. More.", done: true });
});

test("queued requests get their own replies in order; a terminal message ends the previous reply", async () => {
	const s = open();
	const first = await chat(s, { stream: true, messages: [{ role: "user", content: "one" }] });
	const second = await chat(s, { stream: true, messages: [{ role: "user", content: "two" }] });
	expect(sent).toEqual([`${BRIDGE_PREFIX}one`, `${BRIDGE_PREFIX}two`]);

	s.textDelta("ignored: no bridge message running");
	s.messageStart(user(`${BRIDGE_PREFIX}one`));
	s.textDelta("reply one");
	s.messageStart(user("typed in the terminal"));
	s.textDelta("terminal reply");
	s.messageStart(user(`${BRIDGE_PREFIX}two`));
	s.textDelta("reply two");
	s.agentEnd(undefined, undefined);

	expect((await streamed(first)).content).toBe("reply one");
	expect((await streamed(second)).content).toBe("reply two");
});

test("a message the session drops is an error, and the queue stays aligned", async () => {
	let drop = true;
	const kept = Promise.withResolvers<void>();
	const s = open(async text => {
		if (drop) throw new Error("dropped");
		sent.push(text);
		kept.resolve();
	});
	expect((await chat(s, { messages: [{ role: "user", content: "lost" }] })).status).toBe(503);
	drop = false;
	const response = chat(s, { messages: [{ role: "user", content: "kept" }] });
	await kept.promise;
	s.messageStart(user(`${BRIDGE_PREFIX}kept`));
	s.textDelta("ok");
	s.agentEnd(false, false);
	const body = (await (await response).json()) as { choices: { message: { content: string } }[] };
	expect(body.choices[0].message.content).toBe("ok");
	expect((await chat(s, { messages: [{ role: "assistant", content: "x" }] })).status).toBe(400);
});

test("parses listen addresses", () => {
	expect(parseListen("0.0.0.0:8765")).toEqual({ hostname: "0.0.0.0", port: 8765 });
	expect(parseListen("[::]:9000")).toEqual({ hostname: "::", port: 9000 });
	expect(parseListen("8765")).toBeUndefined();
	expect(parseListen("host:70000")).toBeUndefined();
});
