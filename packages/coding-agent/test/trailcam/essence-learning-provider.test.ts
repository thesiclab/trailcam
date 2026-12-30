import * as https from "node:https";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import * as attestation from "@thesiclab/trailcam-ai/providers/openai-codex-attestation";
import * as utils from "@thesiclab/trailcam-utils";
import { afterEach, beforeEach, expect, test, spyOn } from "bun:test";
import { buildModel } from "@thesiclab/trailcam-catalog/build";
import type { Api, Model } from "@thesiclab/trailcam-ai";
import {
	type LearningCall,
	runSynthesis,
	supportsSynthesisModel,
	unencryptedLan,
} from "../../src/trailcam/essence/learning-provider";

let server: Bun.Server<undefined>;
let bodies: string[];
let paths: string[];
let auths: (string | null)[];
let parts: object[];
let reply: (() => Response) | undefined;
const requestHash = "a".repeat(32);
const proposal = JSON.stringify({ schemaVersion: 2, requestHash, edits: [] });
beforeEach(() => {
	bodies = [];
	paths = [];
	auths = [];
	reply = undefined;
	parts = [{ delta: { content: proposal }, finish_reason: "stop" }];
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			const url = new URL(req.url);
			paths.push(url.pathname + url.search);
			auths.push(req.headers.get("authorization"));
			bodies.push(await req.text());
			if (reply) return reply();
			return new Response(
				parts
					.map(
						p =>
							`data: ${JSON.stringify({ id: "r", object: "chat.completion.chunk", model: "fixture", choices: [{ index: 0, ...p }] })}\n\n`,
					)
					.join("") + "data: [DONE]\n\n",
				{ headers: { "content-type": "text/event-stream" } },
			);
		},
	});
});
afterEach(() => server.stop(true));
function input() {
	const baseUrl = `${server.url.origin}/v1`;
	const model = buildModel({
		api: "openai-completions",
		id: "fixture",
		provider: "local-fixture",
		name: "Fixture",
		baseUrl,
		input: ["text"],
		reasoning: false,
		contextWindow: 16384,
		maxTokens: 4096,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	});
	return {
		model,
		call: {
			provider: model.provider,
			model: model.id,
			origin: server.url.origin,
			system: "System text",
			prompt: JSON.stringify({ requestHash, excerpt: "Selected excerpt" }),
			signal: new AbortController().signal,
		},
	};
}
test("preview is offline and byte-identical to the one authorized, tool-free POST", async () => {
	const { model, call } = input();
	const preview = await runSynthesis(model, "fixture", call);
	if (preview.kind !== "preview") throw new Error("expected preview");
	expect(bodies).toEqual([]);
	await expect(
		runSynthesis(model, "fixture", { ...call, route: preview.payload.route, claim: async () => false }),
	).rejects.toThrow("consent_changed");
	expect(bodies).toEqual([]);
	await expect(
		runSynthesis(model, "fixture", {
			...call,
			route: preview.payload.route,
			expected: preview.payload,
			claim: send => send(),
		}),
	).resolves.toEqual({ kind: "output", output: proposal });
	expect(bodies).toEqual([preview.payload.body]);
	const request = JSON.parse(bodies[0]);
	expect(request.tools ?? []).toEqual([]);
	expect(request.messages.map((m: { content: string }) => m.content)).toEqual(["System text", call.prompt]);
});

test("preview and dispatch escape raw characters only inside prepared JSON", async () => {
	const { model, call } = input();
	const excerpt = "café\u007f\u0085\u009f\u202a\u202e\u2066\u2069\\u0085";
	call.prompt = JSON.stringify({ requestHash, excerpt });
	const preview = await runSynthesis(model, "fixture", call);
	if (preview.kind !== "preview") throw new Error("expected preview");
	expect(preview.payload.endpoint).toBe(`${server.url.origin}/v1/chat/completions`);
	expect(preview.payload.route).toMatchObject({ endpoint: preview.payload.endpoint, wireModel: model.id });
	expect(bodies).toEqual([]);
	await runSynthesis(model, "fixture", {
		...call,
		route: preview.payload.route,
		expected: preview.payload,
		claim: send => send(),
	});
	expect(paths).toEqual(["/v1/chat/completions"]);
	expect(bodies).toEqual([preview.payload.body]);
	const [system, user] = JSON.parse(bodies[0]).messages;
	expect(system.content).toBe(call.system);
	expect(JSON.parse(user.content)).toEqual({ requestHash, excerpt });
	await expect(runSynthesis(model, "fixture", { ...call, system: "System\u0085text" })).rejects.toMatchObject({
		code: "unavailable",
		stage: "wire",
	});
	expect(bodies).toHaveLength(1);
});

test("prepared bytes and expanded wire bytes have separate limits", async () => {
	const { model, call } = input();
	const prompt = (size: number) => JSON.stringify({ requestHash, excerpt: "\u0085".repeat(size) });
	const preview = await runSynthesis(model, "fixture", { ...call, prompt: prompt(20_000) });
	if (preview.kind !== "preview") throw new Error("expected preview");
	expect(Buffer.byteLength(preview.payload.body)).toBeGreaterThan(65_536);
	await expect(runSynthesis(model, "fixture", { ...call, prompt: prompt(100_000) })).rejects.toMatchObject({
		code: "unavailable",
		stage: "prepare",
	});
	await expect(
		runSynthesis({ ...model, contextWindow: 1_000_000 }, "fixture", {
			...call,
			prompt: prompt(80_000),
		}),
	).rejects.toMatchObject({ code: "unavailable", stage: "wire" });
	expect(bodies).toEqual([]);
});

test("an otherwise valid empty response for another request is rejected", async () => {
	const { model, call } = input();
	parts = [
		{
			delta: {
				content: JSON.stringify({
					schemaVersion: 2,
					requestHash: "b".repeat(32),
					edits: [],
				}),
			},
			finish_reason: "stop",
		},
	];
	await expect(runSynthesis(model, "fixture", await dispatch(model, call))).rejects.toMatchObject({
		code: "invalid_output",
		outputFailure: "invalid_output:request_hash",
	});
});
test.each([
	["tool", "invalid_output:content"],
	["invalid", "invalid_output:non_json"],
	["oversize", "invalid_output:size"],
	["length", "invalid_output:finish_reason"],
])("terminates %s response without interpreting it", async (kind, outputFailure) => {
	const { model, call } = input();
	parts =
		kind === "tool"
			? [
					{
						delta: {
							tool_calls: [
								{
									index: 0,
									id: "call",
									type: "function",
									function: { name: "write", arguments: "{}" },
								},
							],
						},
						finish_reason: "tool_calls",
					},
				]
			: [
					{
						delta: {
							content: kind === "invalid" ? "not JSON" : kind === "oversize" ? "x".repeat(66_000) : proposal,
						},
						finish_reason: kind === "length" ? "length" : "stop",
					},
				];
	await expect(runSynthesis(model, "fixture", await dispatch(model, call))).rejects.toMatchObject({
		code: "invalid_output",
		outputFailure,
	});
	expect(bodies.length).toBe(1);
});

async function dispatch(model: Model<Api>, call: LearningCall): Promise<LearningCall> {
	const preview = await runSynthesis(model, "fixture", call);
	if (preview.kind !== "preview") throw new Error("expected preview");
	return { ...call, route: preview.payload.route, claim: send => send() };
}

test("same-origin changes to path, tenant, wire model or fallback fail before any POST", async () => {
	const { model, call } = input();
	const authorized = await dispatch(model, call);
	for (const changed of [
		{ ...model, baseUrl: `${server.url.origin}/other/v1` },
		{ ...model, headers: { ...model.headers, "OpenAI-Organization": "other-tenant" } },
		{ ...model, requestModelId: "other-model" },
		{ ...model, compat: { ...model.compat, extraBody: { fallbacks: ["other-model"] } } },
	]) {
		await expect(runSynthesis(changed, "fixture", authorized)).rejects.toThrow("unavailable");
	}
	expect(bodies).toEqual([]);
});

test("Anthropic OAuth authorizes the beta path and sends the previewed bytes", async () => {
	const { model: fixture, call } = input();
	const model = buildModel({ ...fixture, api: "anthropic-messages", compat: undefined, isOAuth: true });
	reply = () => new Response(null, { status: 400 });
	const preview = await runSynthesis(model, "fixture", call);
	if (preview.kind !== "preview") throw new Error("expected preview");
	expect(preview.payload.endpoint).toBe(`${server.url.origin}/v1/messages?beta=true`);
	expect(bodies).toEqual([]);
	await expect(
		runSynthesis(model, "fixture", {
			...call,
			route: preview.payload.route,
			expected: preview.payload,
			claim: send => send(),
		}),
	).rejects.toThrow("provider_failure");
	expect(bodies).toEqual([preview.payload.body]);
	expect(paths).toEqual(["/v1/messages?beta=true"]);
});

test("only the verified Claude account and tenant survive bearer refresh on the exact issuer route", async () => {
	const { model: fixture, call: template } = input();
	const model = buildModel({
		...fixture,
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		compat: undefined,
		isOAuth: true,
	});
	const call = { ...template, provider: model.provider, origin: model.baseUrl };
	const first = { apiKey: "fixture-token-before", anthropicPrincipal: "a".repeat(64) };
	const next = { ...first, apiKey: "fixture-token-after" };
	const granted = await runSynthesis(model, first, call);
	if (granted.kind !== "preview") throw new Error("expected offline preview");
	const scoped = { ...call, route: granted.payload.route };
	await expect(runSynthesis(model, next, scoped)).resolves.toMatchObject({
		kind: "preview",
		payload: { route: scoped.route },
	});
	expect(JSON.stringify(granted.payload)).not.toContain(first.apiKey);
	expect(JSON.stringify(granted.payload)).not.toContain(first.anthropicPrincipal);
	for (const credential of [
		next.apiKey,
		{ ...next, anthropicPrincipal: "b".repeat(64) },
		{ apiKey: next.apiKey, commandKey: true as const },
	]) {
		await expect(runSynthesis(model, credential, scoped)).rejects.toMatchObject({ code: "unavailable" });
	}
	for (const changed of [
		{ ...model, headers: { "x-tenant": "other" } },
		{ ...model, requestModelId: "other" },
		{ ...model, baseUrl: `${model.baseUrl}/other` },
	]) {
		await expect(runSynthesis(changed, next, scoped)).rejects.toMatchObject({ code: "unavailable" });
	}
	const legacy = await runSynthesis(model, first.apiKey, call);
	if (legacy.kind !== "preview") throw new Error("expected offline preview");
	const oldGrant = { ...call, route: legacy.payload.route };
	await expect(runSynthesis(model, first, oldGrant)).resolves.toMatchObject({ kind: "preview" });
	await expect(runSynthesis(model, next, oldGrant)).rejects.toMatchObject({ code: "unavailable" });
	const proxy = { ...model, baseUrl: server.url.origin };
	const proxyCall = { ...call, origin: proxy.baseUrl };
	const proxyGrant = await runSynthesis(proxy, first, proxyCall);
	if (proxyGrant.kind !== "preview") throw new Error("expected offline preview");
	await expect(runSynthesis(proxy, next, { ...proxyCall, route: proxyGrant.payload.route })).rejects.toMatchObject({
		code: "unavailable",
	});
	expect(bodies).toEqual([]);
});

test.each(["encoded", "oversize", "stalled"])(
	"refuses a %s raw HTTP response before accepting a proposal",
	async kind => {
		const { model, call } = input();
		const authorized = await dispatch(model, call);
		const controller = new AbortController();
		const started = Promise.withResolvers<void>();
		reply = () => {
			const looksComplete = `data: ${JSON.stringify({ id: "r", object: "chat.completion.chunk", model: "fixture", choices: [{ index: 0, delta: { content: proposal }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;
			const headers: Record<string, string> = { "content-type": "text/event-stream" };
			if (kind === "encoded") {
				headers["content-encoding"] = "gzip";
				return new Response(Bun.gzipSync(looksComplete), { headers });
			}
			return new Response(
				new ReadableStream({
					start(stream) {
						stream.enqueue(new TextEncoder().encode(looksComplete));
						if (kind === "oversize") {
							stream.enqueue(new Uint8Array(256 * 1024));
							stream.close();
						} else started.resolve();
					},
				}),
				{ headers },
			);
		};
		const pending = runSynthesis(model, "fixture", { ...authorized, signal: controller.signal });
		if (kind === "stalled") {
			await started.promise;
			controller.abort();
		}
		if (kind === "stalled") await expect(pending).rejects.toThrow("provider_failure");
		else
			await expect(pending).rejects.toMatchObject({
				code: "invalid_output",
				outputFailure: kind === "encoded" ? "invalid_output:encoding" : "invalid_output:size",
			});
		expect(bodies).toHaveLength(1);
	},
);

test("a command-backed key re-minted after consent keeps the route; other header changes still refuse", async () => {
	const { model, call } = input();
	const preview = await runSynthesis(model, { apiKey: "minted-1", commandKey: true }, call);
	if (preview.kind !== "preview") throw new Error("expected preview");
	const authorized = {
		...call,
		route: preview.payload.route,
		claim: (send: () => Promise<Response>) => send(),
	};
	await expect(runSynthesis(model, { apiKey: "minted-2", commandKey: true }, authorized)).resolves.toEqual({
		kind: "output",
		output: proposal,
	});
	expect(auths).toEqual(["Bearer minted-2"]);
	await expect(
		runSynthesis(
			{ ...model, headers: { ...model.headers, "OpenAI-Organization": "other-tenant" } },
			{ apiKey: "minted-2", commandKey: true },
			authorized,
		),
	).rejects.toThrow("unavailable");
	// A literal key stays bound by value.
	await expect(runSynthesis(model, "minted-2", authorized)).rejects.toThrow("unavailable");
	expect(bodies).toHaveLength(1);
});

test("plain http is accepted only for loopback and private LAN addresses, never through a router", () => {
	const { model } = input();
	const at = (baseUrl: string, extra: Partial<Model<Api>> = {}) => ({ ...model, baseUrl, ...extra }) as Model<Api>;
	const lan = [
		"http://192.168.6.56:11434/v1",
		"http://10.0.0.2/v1",
		"http://172.16.0.1/v1",
		"http://172.31.255.254/v1",
		"http://169.254.1.1/v1",
		"http://[fd00::1]:11434/v1",
		"http://[fe80::1]/v1",
		"http://gpu-box.local:11434/v1",
	];
	for (const url of lan) {
		expect(supportsSynthesisModel(at(url))).toBeTrue();
		expect(unencryptedLan(url)).toBeTrue();
	}
	for (const url of ["http://127.0.0.1:11434/v1", "http://localhost/v1", "https://api.example.com/v1"]) {
		expect(supportsSynthesisModel(at(url))).toBeTrue();
		expect(unencryptedLan(url)).toBeFalse();
	}
	for (const url of [
		"http://8.8.8.8/v1",
		"http://172.32.0.1/v1",
		"http://192.169.0.1/v1",
		"http://example.com/v1",
		"http://local/v1",
		"http://[2001:db8::1]/v1",
		"http://user:pw@192.168.1.2/v1",
	])
		expect(supportsSynthesisModel(at(url))).toBeFalse();
	for (const compat of [{ isOpenRouterHost: true }, { extraBody: { fallbacks: ["other"] } }])
		expect(
			supportsSynthesisModel(
				at("http://192.168.1.2/v1", { compat: { ...model.compat, ...compat } as Model<Api>["compat"] }),
			),
		).toBeFalse();
	expect(supportsSynthesisModel(at("http://192.168.1.2/v1", { resolveHeaders: async () => ({}) }))).toBeFalse();
});

test("a Trailcam upgrade that changes only the User-Agent keeps the learning route", async () => {
	const { model, call } = input();
	const before = await runSynthesis({ ...model, headers: { "User-Agent": "trailcam/19.6.1" } }, "fixture", call);
	if (before.kind !== "preview") throw new Error("expected preview");
	const upgraded = { ...model, headers: { "User-Agent": "trailcam/19.8.2" } };
	await expect(
		runSynthesis(upgraded, "fixture", { ...call, route: before.payload.route, claim: send => send() }),
	).resolves.toEqual({ kind: "output", output: proposal });
	const tenant = { ...upgraded, headers: { ...upgraded.headers, "OpenAI-Organization": "other-tenant" } };
	await expect(
		runSynthesis(tenant, "fixture", { ...call, route: before.payload.route, claim: send => send() }),
	).rejects.toMatchObject({ code: "unavailable", stage: "route" });
	expect(bodies).toHaveLength(1);
});

test("a model that does not finish in time fails with its own timeout stage", async () => {
	const { model, call } = input();
	reply = () => new Response(new ReadableStream({}), { headers: { "content-type": "text/event-stream" } });
	await expect(
		runSynthesis(model, "fixture", { ...(await dispatch(model, call)), timeoutMs: 200 }),
	).rejects.toMatchObject({ code: "provider_failure", stage: "timeout" });
	expect(bodies).toHaveLength(1);
});

test("a prompt over the model's context window is refused before anything is sent", async () => {
	const { model, call } = input();
	const prompt = JSON.stringify({ requestHash, excerpt: "word ".repeat(13_000) });
	await expect(runSynthesis(model, "fixture", { ...call, prompt })).rejects.toMatchObject({
		code: "unavailable",
		stage: "context",
	});
	await expect(
		runSynthesis({ ...model, contextWindow: 32_768 }, "fixture", { ...call, prompt }),
	).resolves.toMatchObject({ kind: "preview" });
	expect(bodies).toEqual([]);
});

test("a Claude model is offered for learning and its glyph-encoded request and answer round-trip", async () => {
	const { model: fixture, call } = input();
	const model = buildModel({
		...fixture,
		api: "anthropic-messages",
		provider: "anthropic",
		id: "claude-opus-5-5",
		compat: undefined,
		isOAuth: true,
	});
	expect(model.requiresGlyphTokenization).toBeTrue();
	expect(supportsSynthesisModel(model)).toBeTrue();
	const answer = JSON.stringify({
		schemaVersion: 2,
		requestHash,
		edits: [{ append: "Status line \u27e6Ue0a0\u27e7 main" }],
	});
	reply = () =>
		new Response(
			[
				{
					type: "message_start",
					message: {
						id: "m",
						type: "message",
						role: "assistant",
						model: model.id,
						content: [],
						stop_reason: null,
						usage: { input_tokens: 1, output_tokens: 0 },
					},
				},
				{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
				{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: answer } },
				{ type: "content_block_stop", index: 0 },
				{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
				{ type: "message_stop" },
			]
				.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
				.join(""),
			{ headers: { "content-type": "text/event-stream" } },
		);
	const glyphCall = {
		...call,
		provider: model.provider,
		model: model.id,
		prompt: JSON.stringify({ requestHash, excerpt: "Status line \ue0a0 main" }),
	};
	const preview = await runSynthesis(model, "fixture", glyphCall);
	if (preview.kind !== "preview") throw new Error("expected preview");
	// The preview is the wire body: the private-use character travels as its token, never raw.
	expect(preview.payload.body).toContain("\u27e6Ue0a0\u27e7");
	expect(preview.payload.body).not.toContain("\ue0a0");
	await expect(
		runSynthesis(model, "fixture", {
			...glyphCall,
			route: preview.payload.route,
			expected: preview.payload,
			claim: send => send(),
		}),
	).resolves.toEqual({
		kind: "output",
		output: JSON.stringify({ schemaVersion: 2, requestHash, edits: [{ append: "Status line \ue0a0 main" }] }),
	});
	expect(bodies).toEqual([preview.payload.body]);
});

// Only the final socket and the device service are fakes. The normal Codex SSE client
// builds headers/JSON, requests its proof, and consumes the synthetic provider response.
test("ChatGPT reviews the actual bytes offline and attests only a granted single POST", async () => {
	const { model: fixture, call: base } = input();
	const model = buildModel({
		...fixture,
		api: "openai-codex-responses",
		provider: "openai-codex",
		baseUrl: "https://chatgpt.com/backend-api",
		compat: undefined,
	});
	const call = {
		...base,
		provider: model.provider,
		origin: "https://chatgpt.com",
		prompt: JSON.stringify({ requestHash, excerpt: "synthetic".repeat(300) }),
	};
	const account = "test-account";
	const apiKey = `fixture.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: account } })).toString("base64url")}.synthetic`;
	const login = { apiKey, codexAccountId: account };
	const steps: string[] = [];
	const wire: { url: string; headers: Headers; body: string }[] = [];
	const msg = { id: "msg_1", type: "message", role: "assistant" };
	const sse = [
		{ type: "response.output_item.added", output_index: 0, item: { ...msg, status: "in_progress", content: [] } },
		{ type: "response.output_text.delta", item_id: msg.id, output_index: 0, delta: proposal },
		{
			type: "response.output_item.done",
			output_index: 0,
			item: { ...msg, status: "completed", content: [{ type: "output_text", text: proposal }] },
		},
		{
			type: "response.completed",
			response: { id: "r", status: "completed", usage: { input_tokens: 10, output_tokens: 10 } },
		},
	]
		.map(e => `data: ${JSON.stringify(e)}\n\n`)
		.join("");
	let status = 200,
		empty = false;
	const socket = spyOn(https, "request").mockImplementation(((
		url: URL,
		init: { headers: Record<string, string> },
		reply: (res: Readable) => void,
	) =>
		Object.assign(new EventEmitter(), {
			end(bytes: Uint8Array) {
				steps.push("post");
				wire.push({ url: url.href, headers: new Headers(init.headers), body: Buffer.from(bytes).toString() });
				reply(
					Object.assign(Readable.from(empty ? [] : [Buffer.from(sse)]), {
						complete: true,
						headers: { "content-type": "text/event-stream" },
						statusCode: status,
					}),
				);
			},
			destroy() {},
		})) as unknown as typeof https.request);
	const install = spyOn(utils, "getInstallId").mockReturnValue("00000000-0000-4000-8000-000000000000");
	const proof = spyOn(attestation, "getCodexAttestationHeader").mockImplementation(async id => {
		expect(id).toBe(account);
		steps.push("proof");
		return "synthetic-device-check";
	});
	const network = spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected network"));
	const noProxy = process.env.NO_PROXY,
		debug = process.env.PI_CODEX_DEBUG;
	process.env.NO_PROXY = "chatgpt.com";
	try {
		for (const off of ["0", "false"]) {
			process.env.PI_CODEX_DEBUG = off;
			expect(supportsSynthesisModel(model)).toBe(true);
		}
		const first = await runSynthesis(model, login, call);
		if (first.kind !== "preview") throw new Error("expected preview");
		const route = first.payload.route;
		await expect(
			runSynthesis(model, login, { ...call, route, prompt: JSON.stringify({ requestHash: "b".repeat(32) }) }),
		).resolves.toMatchObject({ kind: "preview" });
		expect(JSON.stringify(first.payload)).not.toContain(apiKey);
		const input = JSON.parse(first.payload.body);
		expect(input.input.map((i: { role: string }) => i.role)).toEqual(["developer", "user"]);
		expect(input.tools ?? []).toEqual([]);
		expect(input.store).toBe(false);
		expect(input.client_metadata.turn_id).toBeTruthy();
		const admitted: LearningCall = {
			...call,
			route,
			expected: first.payload,
			claim: async (send, phase) => {
				steps.push(phase ?? "claim");
				return send();
			},
		};
		for (const changed of [apiKey, { ...login, apiKey: apiKey + "changed" }, { ...login, codexAccountId: "other" }])
			await expect(runSynthesis(model, changed, admitted)).rejects.toMatchObject({ code: "unavailable" });
		for (const changed of [
			{ ...model, baseUrl: model.baseUrl + "/other" },
			{ ...model, headers: { "x-route": "other" } },
			{ ...model, provider: "alias" },
			{ ...model, requestModelId: "other" },
			{ ...model, accountAccess: { other: {} } },
		])
			await expect(runSynthesis(changed, login, admitted)).rejects.toMatchObject({ code: "unavailable" });
		await expect(
			runSynthesis(model, login, { ...admitted, prompt: JSON.stringify({ requestHash, changed: true }) }),
		).rejects.toMatchObject({ code: "conflict" });
		await expect(runSynthesis(model, login, { ...admitted, claim: async () => false })).rejects.toMatchObject({
			code: "consent_changed",
		});
		expect(steps).toEqual([]);
		await expect(runSynthesis(model, login, admitted)).resolves.toEqual({ kind: "output", output: proposal });
		expect(steps).toEqual(["device-check", "proof", "claim", "post"]);
		expect(wire[0]?.url).toBe("https://chatgpt.com/backend-api/codex/responses");
		expect(wire[0]?.body).toBe(first.payload.body);
		expect(wire[0]?.headers.get("authorization")).toBe(`Bearer ${apiKey}`);
		expect(wire[0]?.headers.get("chatgpt-account-id")).toBe(account);
		expect(wire[0]?.headers.get("x-oai-attestation")).toBe("synthetic-device-check");
		await expect(
			runSynthesis(model, login, {
				...admitted,
				claim: async (send, phase) => (phase === "device-check" ? send() : false),
			}),
		).rejects.toMatchObject({ code: "consent_changed" });
		expect(wire).toHaveLength(1);
		status = 429;
		await expect(runSynthesis(model, login, admitted)).rejects.toMatchObject({ code: "provider_failure" });
		expect(wire).toHaveLength(2);
		status = 200;
		empty = true;
		steps.length = 0;
		await expect(runSynthesis(model, login, admitted)).rejects.toMatchObject({ code: "provider_failure" });
		expect(steps).toEqual(["device-check", "proof", "claim", "post"]);
		expect(network).not.toHaveBeenCalled();
	} finally {
		socket.mockRestore();
		proof.mockRestore();
		install.mockRestore();
		network.mockRestore();
		if (debug === undefined) delete process.env.PI_CODEX_DEBUG;
		else process.env.PI_CODEX_DEBUG = debug;
		if (noProxy === undefined) delete process.env.NO_PROXY;
		else process.env.NO_PROXY = noProxy;
	}
});
