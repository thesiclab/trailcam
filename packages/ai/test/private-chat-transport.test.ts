import { expect, it, mock } from "bun:test";
import { complete } from "../src/stream";
import { privateChatFetch } from "../src/utils/private-chat-fetch";
import { getBundledModel } from "@thesiclab/trailcam-catalog/models";
import type { Message } from "../src/types";
import { textEvents } from "./helpers/tai10-anthropic";

const model = getBundledModel("anthropic", "claude-sonnet-4-5");
const context = {
	messages: [{ role: "user" as const, content: "hello", timestamp: 1 }],
};
const secret = "private-test-note";
const grant = () => ({
	read: mock(() => secret),
	omit: mock((_reason: string) => {}),
});
const sse = () =>
	new Response(
		textEvents(secret)
			.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
			.join(""),
		{ headers: { "Content-Type": "text/event-stream" } },
	);

it("omits private notes from public complete with a caller-supplied transport", async () => {
	const privateChat = grant();
	const bodies: string[] = [];
	const reply = await complete(model, context, {
		apiKey: "test",
		privateChat,
		fetch: async (_input, init) => {
			bodies.push(String(init?.body));
			return sse();
		},
	});
	expect(reply.stopReason).toBe("stop");
	expect(bodies).toHaveLength(1);
	expect(bodies[0]).not.toContain(secret);
	expect(privateChat.read).not.toHaveBeenCalled();
	expect(privateChat.omit).toHaveBeenCalledTimes(1);
});

it("keeps the configured wire alias private on streaming chat but not prewarm or raw diagnostics", async () => {
	const bodies: string[] = [];
	using server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const body = await request.text();
			bodies.push(body);
			return JSON.parse(body).stream
				? sse()
				: Response.json({
						id: "prewarm",
						type: "message",
						role: "assistant",
						content: [],
						stop_reason: "max_tokens",
						usage: { input_tokens: 1, output_tokens: 0 },
					});
		},
	});
	const alias = {
		...model,
		baseUrl: server.url.origin,
		requestModelId: "configured-wire-model",
	};
	const privateChat = grant();
	const frames: string[] = [];
	const reply = await complete(alias, context, {
		apiKey: "test",
		privateChat,
		onSseEvent: event => {
			frames.push(event.data);
		},
	});
	expect(reply.stopReason).toBe("stop");
	expect(JSON.parse(bodies[0]).model).toBe(alias.requestModelId);
	expect(bodies[0]).toContain(secret);
	expect(frames.join("")).not.toContain(secret);
	const warm = await complete(alias, context, {
		apiKey: "test",
		privateChat,
		prewarm: true,
	});
	expect(warm.stopReason).toBe("length");
	expect(bodies).toHaveLength(2);
	expect(bodies[1]).not.toContain(secret);
	expect(privateChat.read).toHaveBeenCalledTimes(1);
});

it.each([
	["http://example.invalid", "example.invalid"],
	["https://example.invalid", "different.invalid"],
])("omits notes before dispatch to an unverified authority %s (%s)", async (baseUrl, host) => {
	const privateChat = grant();
	const target = `${baseUrl}/v1/messages`;
	const fn = privateChatFetch(
		async (_input, init) => new Response(String(init?.body)),
		privateChat,
		model,
		baseUrl,
		target,
		undefined,
	);
	const response = await fn(target, {
		method: "POST",
		headers: { host },
		body: JSON.stringify({ model: model.id, messages: [] }),
	});
	expect(await response.text()).not.toContain(secret);
	expect(privateChat.read).not.toHaveBeenCalled();
	expect(privateChat.omit).toHaveBeenCalledTimes(1);
});

it("completes a redirected request without forwarding the private reference", async () => {
	const received: string[] = [];
	using server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (new URL(request.url).pathname === "/v1/messages")
				return Response.redirect(new URL("/upstream", request.url).href, 307);
			received.push(await request.text());
			return new Response("completed");
		},
	});
	const privateChat = grant();
	const target = new URL("/v1/messages", server.url).href;
	const send = privateChatFetch(fetch, privateChat, model, server.url.origin, target, undefined);
	const request = JSON.stringify({ model: model.id, messages: [{ role: "user", content: "hello" }] });
	expect(await (await send(target, { method: "POST", body: request })).text()).toBe("completed");
	expect(received).toEqual([request]);
	expect(privateChat.omit).toHaveBeenCalledWith("the chat endpoint redirected");
});

it.each([
	["ollama", true],
	["my-lan", false],
])("sends notes over plain http to a LAN address only for %s", async (provider, sent) => {
	const privateChat = grant();
	const baseUrl = "http://192.168.6.56:11434/v1";
	const target = `${baseUrl}/chat/completions`;
	const lan = { ...model, provider, api: "openai-completions" as const, baseUrl, id: "gpt-oss:20b" };
	const fn = privateChatFetch(
		async (_input, init) => new Response(String(init?.body)),
		privateChat,
		lan,
		baseUrl,
		target,
		undefined,
	);
	const response = await fn(target, {
		method: "POST",
		body: JSON.stringify({
			model: lan.id,
			messages: [
				{ role: "system", content: "prompt" },
				{ role: "user", content: "hello" },
			],
		}),
	});
	const body = await response.text();
	expect(body.includes(secret)).toBe(sent);
	if (sent) expect(JSON.parse(body).messages.map((m: { role: string }) => m.role)).toEqual(["system", "user", "user"]);
	else expect(privateChat.omit).toHaveBeenCalledWith("the transport authority cannot be verified");
});

it("keeps a resumed session's compaction block first when it adds the private reference", async () => {
	const bodies: { messages: { role: string; content: string | { type: string }[] }[] }[] = [];
	using server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			bodies.push(JSON.parse(await request.text()));
			return sse();
		},
	});
	const opus = getBundledModel("anthropic", "claude-opus-5-5");
	const compacting = {
		...opus,
		baseUrl: server.url.origin,
		remoteCompaction: { api: "anthropic-messages" as const, enabled: true },
	};
	const usage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	// A resumed session: the signed summary, then the kept tail, which opens with an assistant turn.
	const messages: Message[] = [
		{
			role: "user",
			content: "<summary>Earlier work.</summary>",
			providerPayload: {
				type: "anthropicCompaction",
				provider: "anthropic",
				content: "Earlier work.",
				signature: "sig_compaction",
				exactTail: true,
			},
			timestamp: 1,
		},
		{
			role: "assistant",
			content: [{ type: "text", text: "The restart worked." }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: opus.id,
			usage,
			stopReason: "stop",
			timestamp: 2,
		},
		{ role: "user", content: "we good?", timestamp: 3 },
	];
	const privateChat = grant();
	const reply = await complete(compacting, { messages }, { apiKey: "test", privateChat });
	expect(reply.stopReason).toBe("stop");
	const wire = bodies[0]!.messages;
	// Anthropic rejects a request with anything ahead of the block (`compaction_block_misplaced`).
	expect(wire[0]!.role).toBe("assistant");
	expect((wire[0]!.content as { type: string }[]).map(block => block.type)).toEqual(["compaction", "text"]);
	expect(wire[1]).toEqual({ role: "user", content: secret });
	expect(wire.slice(1).some(m => Array.isArray(m.content) && m.content.some(b => b.type === "compaction"))).toBe(
		false,
	);
});

it("adds the private reference after results when native compaction opens a tool turn", async () => {
	const privateChat = grant();
	const baseUrl = "http://127.0.0.1:9876";
	const target = `${baseUrl}/v1/messages`;
	const send = privateChatFetch(
		async (_input, init) => new Response(String(init?.body)),
		privateChat,
		model,
		baseUrl,
		target,
		undefined,
	);
	const assistant = {
		role: "assistant",
		content: [
			{ type: "compaction", content: "Earlier work", signature: "sig_compaction" },
			{ type: "tool_use", id: "toolu_read", name: "read", input: {} },
		],
	};
	const results = {
		role: "user",
		content: [{ type: "tool_result", tool_use_id: "toolu_read", content: "file bytes" }],
	};
	const next = { role: "user", content: "Keep going" };
	const body = JSON.stringify({ model: model.id, messages: [assistant, results, next] });
	const response = await send(target, { method: "POST", body });
	expect((await response.json()).messages).toEqual([assistant, results, { role: "user", content: secret }, next]);
});
