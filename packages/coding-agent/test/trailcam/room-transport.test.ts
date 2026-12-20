import { createHash } from "node:crypto";
import { afterEach, expect, test } from "bun:test";
import { listenPeer, type RoomPeer, sendPeer } from "../../src/trailcam/room/transport";

const token = "synthetic-test-only-room-credential";
const tokenSha256 = createHash("sha256").update(token).digest("hex");
const headers = { "content-type": "application/json", "a2a-version": "1.0", authorization: `Bearer ${token}` };
const sockets: { stop(): void }[] = [];
afterEach(() => {
	for (const socket of sockets.splice(0)) socket.stop();
});

function openRoom(receive: Parameters<typeof listenPeer>[0]["receive"], isBusy?: () => boolean) {
	const room = listenPeer({ hostname: "127.0.0.1", port: 0, tokenSha256, name: "Local room", receive, isBusy });
	sockets.push(room);
	return room;
}

function servePeer(handler: (request: Request) => Response | Promise<Response>): RoomPeer {
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
	sockets.push({ stop: () => void server.stop(true) });
	return { url: new URL("/hermes-room/a2a", server.url).href };
}

function request(messageId: string, contextId?: string) {
	return {
		jsonrpc: "2.0",
		id: crypto.randomUUID(),
		method: "SendMessage",
		params: { message: { role: "ROLE_USER", messageId, contextId, parts: [{ text: "A question" }] } },
	};
}

function post(url: string, body: unknown) {
	return fetch(url, { method: "POST", headers, body: JSON.stringify(body), proxy: false });
}

test("an authenticated Hermes client discovers the room and gets its local answer on each turn", async () => {
	const delivered: { text: string; context: string }[] = [];
	const room = openRoom(async (text, context) => {
		delivered.push({ text, context });
		return `Local answer ${delivered.length}`;
	});
	const card = await fetch(new URL("/.well-known/agent-card.json", room.url), { headers, proxy: false });
	const { supportedInterfaces } = (await card.json()) as {
		supportedInterfaces: { protocolBinding: string; url: string }[];
	};
	const endpoint = supportedInterfaces.find(entry => entry.protocolBinding === "JSONRPC");
	if (!endpoint) throw new Error("No JSON-RPC interface advertised.");
	const first = (await (await post(endpoint.url, request("first"))).json()) as {
		result: { message: { contextId: string } };
	};
	const reply = first.result.message;
	expect(reply).toMatchObject({ role: "ROLE_AGENT", parts: [{ text: "Local answer 1" }] });
	expect(reply.contextId).toMatch(/^[A-Za-z0-9_-]+$/);
	const followup = request("second", reply.contextId);
	followup.params.message.parts[0].text = "Another question";
	const second = await (await post(endpoint.url, followup)).json();
	expect(second).toMatchObject({
		id: followup.id,
		result: { message: { role: "ROLE_AGENT", contextId: reply.contextId, parts: [{ text: "Local answer 2" }] } },
	});
	expect(delivered).toEqual([
		{ text: "A question", context: reply.contextId },
		{ text: "Another question", context: reply.contextId },
	]);
});

test("Trailcam sends v1 user text, keeps context, and reads completed Hermes artifacts and agent messages", async () => {
	const sent: unknown[] = [];
	const peer = servePeer(async incoming => {
		const rpc = (await incoming.json()) as { id: string };
		sent.push({ rpc, auth: incoming.headers.get("authorization"), version: incoming.headers.get("a2a-version") });
		const contextId = "ctx-hermes";
		const result =
			sent.length === 1
				? {
						task: {
							id: "task-hermes",
							contextId,
							status: {
								state: "TASK_STATE_COMPLETED",
								message: { role: "ROLE_AGENT", parts: [{ text: "Status" }] },
							},
							artifacts: [{ parts: [{ raw: "YWJj" }, { text: "Final answer" }] }],
						},
					}
				: { message: { role: "ROLE_AGENT", contextId, parts: [{ text: "Continued answer" }] } };
		return Response.json({ jsonrpc: "2.0", id: rpc.id, result });
	});
	const signal = AbortSignal.timeout(2000);
	const first = await sendPeer(peer, "Question", undefined, signal);
	expect(first).toEqual({ text: "Final answer", contextId: "ctx-hermes" });
	const second = await sendPeer(peer, "Follow-up", first.contextId, signal);
	expect(second).toEqual({ text: "Continued answer", contextId: "ctx-hermes" });
	expect(sent).toMatchObject([
		{
			auth: null,
			version: "1.0",
			rpc: { method: "SendMessage", params: { message: { role: "ROLE_USER", parts: [{ text: "Question" }] } } },
		},
		{ rpc: { params: { message: { contextId: "ctx-hermes", parts: [{ text: "Follow-up" }] } } } },
	]);
});

test("the room refuses missing or wrong credentials, duplicate message IDs, attachments and other operations", async () => {
	const delivered: string[] = [];
	const room = openRoom(async text => {
		delivered.push(text);
		return "Room answer";
	});
	const unauthenticated = await fetch(new URL("/.well-known/agent-card.json", room.url), { proxy: false });
	expect(unauthenticated.status).toBe(401);
	const invalid = await fetch(room.url, {
		method: "POST",
		headers: { ...headers, authorization: "Bearer wrong-token" },
		body: JSON.stringify(request("valid")),
		proxy: false,
	});
	expect(invalid.status).toBe(401);
	expect(await invalid.text()).not.toContain(token);
	const unsupported = await post(room.url, { ...request("valid"), method: "SendStreamingMessage" });
	expect(await unsupported.json()).toMatchObject({ error: { code: -32601 } });
	const attachment = request("valid");
	Object.assign(attachment.params.message.parts[0], { url: "https://example.invalid/private" });
	expect(await (await post(room.url, attachment)).json()).toMatchObject({ error: { code: -32602 } });
	expect(await (await post(room.url, request("valid"))).json()).toMatchObject({
		result: { message: { role: "ROLE_AGENT" } },
	});
	const duplicate = await (await post(room.url, request("valid", "different-context"))).json();
	expect(duplicate).toMatchObject({ error: { message: expect.stringContaining("not delivered again") } });
	expect(delivered).toEqual(["A question"]);
});

test("an outbound exchange refuses reverse delivery without consuming the message ID", async () => {
	const delivered: string[] = [];
	let outboundBusy = true;
	const room = openRoom(
		async text => {
			delivered.push(text);
			return "Local answer";
		},
		() => outboundBusy,
	);
	const turn = request("reverse-turn");

	expect(await (await post(room.url, turn)).json()).toMatchObject({
		id: turn.id,
		error: { message: expect.stringContaining("busy with another exchange") },
	});
	expect(delivered).toEqual([]);

	outboundBusy = false;
	expect(await (await post(room.url, turn)).json()).toMatchObject({
		id: turn.id,
		result: { message: { parts: [{ text: "Local answer" }] } },
	});
	expect(await (await post(room.url, turn)).json()).toMatchObject({
		id: turn.id,
		error: { message: expect.stringContaining("not delivered again") },
	});
	expect(delivered).toEqual(["A question"]);
});

test("closing the client cancels the active room turn", async () => {
	const started = Promise.withResolvers<void>();
	const stopped = Promise.withResolvers<void>();
	const room = openRoom(async (_text, _context, signal) => {
		signal.addEventListener("abort", () => stopped.resolve(), { once: true });
		started.resolve();
		await stopped.promise;
		throw signal.reason;
	});
	const abort = new AbortController();
	const call = fetch(room.url, {
		method: "POST",
		headers,
		body: JSON.stringify(request("cancel-test")),
		signal: abort.signal,
		proxy: false,
	}).catch(() => undefined);
	await started.promise;
	abort.abort(new Error(token));
	expect(await call).toBeUndefined();
	await stopped.promise;
});

test("stopping the listener aborts the pending local turn", async () => {
	const started = Promise.withResolvers<AbortSignal>();
	const room = openRoom(async (_text, _context, signal) => {
		const stopped = Promise.withResolvers<void>();
		signal.addEventListener("abort", () => stopped.resolve(), { once: true });
		started.resolve(signal);
		await stopped.promise;
		throw signal.reason;
	});
	const pending = post(room.url, request("stop-test")).catch(() => undefined);
	const signal = await started.promise;
	room.stop();
	expect(signal.aborted).toBe(true);
	await pending;
});

test("redirects, remote plaintext and offline endpoints are not retried", async () => {
	let wrongRequests = 0;
	const wrong = servePeer(() => {
		++wrongRequests;
		return new Response();
	});
	let attempts = 0;
	const redirect = servePeer(() => {
		++attempts;
		return Response.redirect(wrong.url, 307);
	});
	const signal = AbortSignal.timeout(2000);
	await expect(sendPeer(redirect, "Question", undefined, signal)).rejects.toThrow("redirects are not allowed");
	await expect(sendPeer({ ...wrong, url: "http://example.invalid" }, "Question", undefined, signal)).rejects.toThrow(
		"numeric loopback",
	);
	const offline = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
	const url = new URL("/hermes-room/a2a", offline.url).href;
	await offline.stop(true);
	await expect(sendPeer({ url }, "Question", undefined, signal)).rejects.toThrow("offline");
	expect(attempts).toBe(1);
	expect(wrongRequests).toBe(0);
});

test.each([
	["TASK_STATE_WORKING", "unfinished"],
	["TASK_STATE_INPUT_REQUIRED", "unfinished"],
	["TASK_STATE_FAILED", "failed"],
	["TASK_STATE_CANCELED", "canceled"],
])("a %s task never becomes a reply, even with artifacts", async (state, expected) => {
	const peer = servePeer(async incoming => {
		const { id } = (await incoming.json()) as { id: string };
		return Response.json({
			jsonrpc: "2.0",
			id,
			result: { task: { status: { state }, artifacts: [{ parts: [{ text: token }] }] } },
		});
	});
	await expect(sendPeer(peer, "Question", undefined, AbortSignal.timeout(2000))).rejects.toThrow(expected);
});

test("peer errors and non-agent replies cannot echo a credential or impersonate a reply", async () => {
	const signal = AbortSignal.timeout(2000);
	const wrong = servePeer(() => new Response(token, { status: 401 }));
	await expect(sendPeer(wrong, "Question", undefined, signal)).rejects.toThrow("Hermes rejected the A2A credential.");
	const unsupported = servePeer(async incoming => {
		const { id } = (await incoming.json()) as { id: string };
		return Response.json({ jsonrpc: "2.0", id, error: { code: -32601, message: token } });
	});
	await expect(sendPeer(unsupported, "Question", undefined, signal)).rejects.toThrow(
		"does not support A2A SendMessage",
	);
	for (const [role, text] of [
		["ROLE_USER", "A fake answer"],
		["ROLE_AGENT", ""],
	]) {
		const peer = servePeer(async incoming => {
			const { id } = (await incoming.json()) as { id: string };
			return Response.json({ jsonrpc: "2.0", id, result: { message: { role, parts: [{ text }] } } });
		});
		await expect(sendPeer(peer, "Question", undefined, signal)).rejects.toThrow(
			"did not return a shareable text reply",
		);
	}
});

test("oversized wire replies and overlong UTF-8 input never become room turns", async () => {
	const oversized = servePeer(() => new Response("x".repeat(130 * 1024)));
	await expect(sendPeer(oversized, "Question", undefined, AbortSignal.timeout(2000))).rejects.toThrow("oversized");
	const room = openRoom(async () => "This must not be delivered");
	const long = request("too-long");
	long.params.message.parts[0].text = "🚀".repeat(4097);
	const reply = await (await post(room.url, long)).json();
	expect(reply).toMatchObject({ error: { code: -32602 } });
});
