import { timingSafeEqual } from "node:crypto";
import { isRecord } from "@oh-my-pi/pi-utils";

export type RoomPeer = { url: string; token: string };

const VERSION = "1.0";
const TEXT_TYPE = "text/plain";
export const MAX_TEXT_BYTES = 16 * 1024;
const MAX_BODY_BYTES = 128 * 1024;
const CALL_TIMEOUT_MS = 90_000;
const READ_TIMEOUT_MS = 5_000;
const MAX_MESSAGES = 4096;
const safeId = /^[A-Za-z0-9_-]{1,128}$/;
const bearerToken = /^[A-Za-z0-9._~+/-]{1,512}={0,2}$/;

function isLoopback(host: string): boolean {
	return host === "127.0.0.1" || host === "[::1]" || host === "::1";
}

function canShare(text: string, token: string): boolean {
	return Buffer.byteLength(text) <= MAX_TEXT_BYTES && text.trim().length > 0 && !text.includes(token);
}

function checkEndpoint(peer: RoomPeer): URL {
	if (!bearerToken.test(peer.token)) throw new Error("A valid Hermes A2A bearer token is required.");
	const endpoint = URL.parse(peer.url);
	if (
		!endpoint ||
		endpoint.username ||
		endpoint.password ||
		endpoint.search ||
		endpoint.hash ||
		endpoint.href.includes(peer.token) ||
		(endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && isLoopback(endpoint.hostname)))
	) {
		throw new Error(
			"Use an HTTPS or numeric loopback HTTP endpoint for Hermes A2A, without URL credentials or parameters.",
		);
	}
	return endpoint;
}

function message(role: "ROLE_USER" | "ROLE_AGENT", text: string, messageId: string, contextId?: string) {
	return { role, messageId, contextId, parts: [{ text, mediaType: TEXT_TYPE }] };
}

function textPart(part: unknown): part is { text: string } {
	return (
		isRecord(part) &&
		typeof part.text === "string" &&
		(part.mediaType === undefined || part.mediaType === TEXT_TYPE) &&
		!("data" in part || "raw" in part || "url" in part || "file" in part)
	);
}

function textParts(container: unknown): string {
	return isRecord(container) && Array.isArray(container.parts)
		? container.parts
				.filter(textPart)
				.map(part => part.text)
				.join("\n")
		: "";
}

function agentText(value: unknown): string {
	return isRecord(value) && value.role === "ROLE_AGENT" ? textParts(value) : "";
}

async function readJson(carrier: Request | Response, signal: AbortSignal): Promise<unknown> {
	if (!carrier.body) throw new Error("Missing A2A body.");
	const reader = carrier.body.getReader();
	const cancel = () => void reader.cancel().catch(() => undefined);
	const decoder = new TextDecoder("utf-8", { fatal: true });
	let size = 0;
	let text = "";
	let complete = false;
	signal.addEventListener("abort", cancel, { once: true });
	try {
		signal.throwIfAborted();
		while (true) {
			const { done, value } = await reader.read();
			signal.throwIfAborted();
			if (done) break;
			size += value.byteLength;
			if (size > MAX_BODY_BYTES) throw new Error("A2A body is too large.");
			text += decoder.decode(value, { stream: true });
		}
		complete = true;
		return JSON.parse(text + decoder.decode());
	} finally {
		signal.removeEventListener("abort", cancel);
		if (!complete) cancel();
		reader.releaseLock();
	}
}

/** Send one blocking A2A v1 request to the paired endpoint, without discovery, redirects or retries. */
export async function sendPeer(
	peer: RoomPeer,
	text: string,
	contextId: string | undefined,
	signal: AbortSignal,
): Promise<{ text: string; contextId?: string }> {
	const endpoint = checkEndpoint(peer);
	if (!canShare(text, peer.token))
		throw new Error("The room message is empty, too long, or contains the pairing token.");
	if (contextId !== undefined && (!safeId.test(contextId) || contextId.includes(peer.token))) {
		throw new Error("Invalid Hermes A2A context ID.");
	}
	const id = crypto.randomUUID();
	const deadline = AbortSignal.timeout(CALL_TIMEOUT_MS);
	const call = AbortSignal.any([signal, deadline]);
	function checkCancellation(): void {
		if (signal.aborted) throw new Error("Hermes A2A request canceled locally; the peer may still be working.");
		if (deadline.aborted) throw new Error("Hermes A2A request timed out; the peer may still be working.");
	}
	checkCancellation();
	let response: Response;
	try {
		response = await fetch(endpoint, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"a2a-version": VERSION,
				authorization: `Bearer ${peer.token}`,
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id,
				method: "SendMessage",
				params: { message: message("ROLE_USER", text, id, contextId), configuration: { historyLength: 0 } },
			}),
			signal: call,
			redirect: "manual",
			proxy: false,
			keepalive: false,
			tls: { rejectUnauthorized: true },
		});
	} catch {
		checkCancellation();
		throw new Error("Hermes is offline or its A2A endpoint is unreachable.");
	}
	checkCancellation();
	if (!response.ok) {
		void response.body?.cancel().catch(() => undefined);
		if (response.status === 401 || response.status === 403) throw new Error("Hermes rejected the A2A credential.");
		if (response.status >= 300 && response.status < 400) throw new Error("Hermes A2A redirects are not allowed.");
		throw new Error(`Hermes A2A request failed (HTTP ${response.status}).`);
	}
	let envelope: unknown;
	try {
		envelope = await readJson(response, call);
	} catch {
		checkCancellation();
		throw new Error("Hermes returned an invalid or oversized A2A response.");
	}
	checkCancellation();
	if (!isRecord(envelope) || envelope.jsonrpc !== "2.0" || envelope.id !== id) {
		throw new Error("Hermes did not return a matching A2A response.");
	}
	if (isRecord(envelope.error)) {
		if (envelope.error.code === -32601) throw new Error("The peer does not support A2A SendMessage.");
		throw new Error("Hermes returned an A2A error.");
	}
	const result = envelope.result;
	if (!isRecord(result) || "task" in result === "message" in result) {
		throw new Error("Hermes did not return an A2A task or message.");
	}
	const reply = result.task ?? result.message;
	if (!isRecord(reply)) throw new Error("Hermes returned an invalid A2A reply.");
	let answer: string;
	if ("task" in result) {
		const status = reply.status;
		if (!isRecord(status)) throw new Error("Hermes returned an invalid A2A task status.");
		const state = status.state;
		if (state === "TASK_STATE_FAILED" || state === "TASK_STATE_CANCELED" || state === "TASK_STATE_REJECTED") {
			throw new Error("Hermes did not complete the A2A task; it failed, was canceled, or was rejected.");
		}
		if (state !== "TASK_STATE_COMPLETED") {
			throw new Error("Hermes returned an unfinished A2A task, not a final reply.");
		}
		answer =
			(Array.isArray(reply.artifacts) ? reply.artifacts.map(textParts).filter(Boolean).join("\n\n") : "") ||
			agentText(status.message);
	} else {
		answer = agentText(reply);
	}
	if (!canShare(answer, peer.token)) throw new Error("Hermes did not return a shareable text reply.");
	const next = reply.contextId;
	if (next !== undefined && (typeof next !== "string" || !safeId.test(next) || next.includes(peer.token))) {
		throw new Error("Hermes returned an invalid A2A context ID.");
	}
	return { text: answer, contextId: next ?? contextId };
}

function rpcError(id: string | number | null, code: number, message: string): Response {
	return Response.json({ jsonrpc: "2.0", id, error: { code, message } });
}

async function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
	const { promise, reject } = Promise.withResolvers<never>();
	const cancel = () => reject(signal.reason);
	signal.addEventListener("abort", cancel, { once: true });
	if (signal.aborted) cancel();
	try {
		return await Promise.race([promise, work]);
	} finally {
		signal.removeEventListener("abort", cancel);
	}
}

/** Serve a minimal text-only A2A interface to one authenticated peer on loopback. */
export function listenPeer(options: {
	hostname: string;
	port: number;
	token: string;
	name: string;
	isBusy?: () => boolean;
	receive: (text: string, contextId: string, signal: AbortSignal) => Promise<string>;
}): { url: string; stop(): void } {
	const { hostname, port, token, name, isBusy, receive } = options;
	if (!isLoopback(hostname)) throw new Error("The room A2A listener must bind to a numeric loopback address.");
	if (!bearerToken.test(token) || name.includes(token)) throw new Error("A valid room A2A bearer token is required.");
	const expected = Buffer.from(`Bearer ${token}`);
	const lifetime = new AbortController();
	// Do not evict old IDs while this room is open: a resend must never become another turn.
	const delivered = new Set<string>();
	let busy = false;
	const release = () => {
		busy = false;
	};
	const server = Bun.serve({
		hostname: hostname === "[::1]" ? "::1" : hostname,
		port,
		development: false,
		maxRequestBodySize: MAX_BODY_BYTES,
		async fetch(request, server) {
			const auth = Buffer.from(request.headers.get("authorization") ?? "");
			if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) {
				return new Response(null, { status: 401, headers: { "www-authenticate": "Bearer" } });
			}
			if (request.headers.has("origin")) return new Response(null, { status: 403 });
			const { pathname } = new URL(request.url);
			if (request.method === "GET" && pathname === "/.well-known/agent-card.json") {
				return Response.json({
					name,
					version: "1.0.0",
					description: "An opt-in Trailcam terminal room for text conversations.",
					supportedInterfaces: [{ url: server.url.href, protocolBinding: "JSONRPC", protocolVersion: VERSION }],
					capabilities: { streaming: false, pushNotifications: false, extendedAgentCard: false },
					defaultInputModes: [TEXT_TYPE],
					defaultOutputModes: [TEXT_TYPE],
					skills: [
						{
							id: "room",
							name: "Terminal room",
							description: "Ask the local agent a text question.",
							tags: ["chat"],
						},
					],
					securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: "bearer" } } },
					securityRequirements: [{ schemes: { bearer: { list: [] } } }],
				});
			}
			if (request.method !== "POST" || pathname !== "/") return new Response(null, { status: 404 });
			const type = request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
			if (type !== "application/json" && type !== "application/a2a+json") return new Response(null, { status: 415 });
			if (busy) return new Response(null, { status: 429 });
			busy = true;
			const connected = AbortSignal.any([lifetime.signal, request.signal]);
			let work: Promise<string> | undefined;
			try {
				let rpc: unknown;
				try {
					rpc = await readJson(request, AbortSignal.any([connected, AbortSignal.timeout(READ_TIMEOUT_MS)]));
				} catch {
					return rpcError(null, -32700, "Invalid or oversized A2A request body.");
				}
				if (!isRecord(rpc) || rpc.jsonrpc !== "2.0" || typeof rpc.method !== "string") {
					return rpcError(null, -32600, "Invalid A2A request.");
				}
				const requestId = rpc.id;
				if (
					(typeof requestId !== "string" || requestId.length > 128 || requestId.includes(token)) &&
					(typeof requestId !== "number" || !Number.isSafeInteger(requestId))
				) {
					return rpcError(null, -32600, "A valid request ID is required.");
				}
				if (rpc.method !== "SendMessage") return rpcError(requestId, -32601, "Only A2A SendMessage is supported.");
				const params = rpc.params;
				const input = isRecord(params) ? params.message : undefined;
				const config = isRecord(params) && isRecord(params.configuration) ? params.configuration : undefined;
				if (config?.returnImmediately === true || config?.taskPushNotificationConfig !== undefined) {
					return rpcError(requestId, -32602, "Only synchronous A2A messages without callbacks are supported.");
				}
				if (
					!isRecord(input) ||
					input.role !== "ROLE_USER" ||
					typeof input.messageId !== "string" ||
					!safeId.test(input.messageId) ||
					input.taskId !== undefined ||
					!Array.isArray(input.parts) ||
					!input.parts.every(textPart)
				) {
					return rpcError(requestId, -32602, "Expected a new text-only user message with a message ID.");
				}
				const text = textParts(input);
				const context = input.contextId === undefined ? crypto.randomUUID() : input.contextId;
				if (
					!canShare(text, token) ||
					typeof context !== "string" ||
					!safeId.test(context) ||
					context.includes(token)
				) {
					return rpcError(requestId, -32602, "Invalid A2A message text or context ID.");
				}
				if (delivered.has(input.messageId))
					return rpcError(requestId, -32050, "Duplicate A2A message; not delivered again.");
				if (delivered.size >= MAX_MESSAGES)
					return rpcError(requestId, -32051, "Room message limit reached; reopen the room.");
				if (connected.aborted) return rpcError(requestId, -32052, "Room request canceled.");
				if (isBusy?.())
					return rpcError(requestId, -32054, "The room is busy with another exchange. Try again when it is free.");
				delivered.add(input.messageId);
				const deadline = AbortSignal.timeout(CALL_TIMEOUT_MS);
				const signal = AbortSignal.any([connected, deadline]);
				server.timeout(request, 0); // The deadline now bounds the reply, not the socket's keep-alive timer.
				try {
					work = receive(text, context, signal);
					const answer = await abortable(work, signal);
					if (canShare(answer, token)) {
						return Response.json({
							jsonrpc: "2.0",
							id: requestId,
							result: { message: message("ROLE_AGENT", answer, crypto.randomUUID(), context) },
						});
					}
				} catch {
					if (deadline.aborted) return rpcError(requestId, -32053, "The local agent did not reply in time.");
					if (connected.aborted) return rpcError(requestId, -32052, "Room request canceled.");
				}
				return rpcError(requestId, -32603, "The local agent did not return a shareable text reply.");
			} finally {
				// If the model has not stopped yet, do not admit another turn on disconnect or timeout.
				if (work) void work.then(release, release);
				else release();
			}
		},
	});
	return {
		url: server.url.href,
		stop() {
			lifetime.abort();
			void server.stop(true);
		},
	};
}
