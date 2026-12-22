import { afterEach, beforeEach, expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { Api, Model } from "@oh-my-pi/pi-ai";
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
const proposal = JSON.stringify({ schemaVersion: 1, requestHash, edits: [] });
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
	await expect(runSynthesis(model, "fixture", { ...call, prompt: prompt(33_000) })).rejects.toMatchObject({
		code: "unavailable",
		stage: "prepare",
	});
	await expect(
		runSynthesis({ ...model, contextWindow: 1_000_000 }, "fixture", {
			...call,
			schemaVersion: 2,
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
					schemaVersion: 1,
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
							content: kind === "invalid" ? "not JSON" : kind === "oversize" ? "x".repeat(33000) : proposal,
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
	const preview = await runSynthesis(model, "minted-1", { ...call, commandKey: true });
	if (preview.kind !== "preview") throw new Error("expected preview");
	const authorized = {
		...call,
		commandKey: true,
		route: preview.payload.route,
		claim: (send: () => Promise<Response>) => send(),
	};
	await expect(runSynthesis(model, "minted-2", authorized)).resolves.toEqual({ kind: "output", output: proposal });
	expect(auths).toEqual(["Bearer minted-2"]);
	await expect(
		runSynthesis(
			{ ...model, headers: { ...model.headers, "OpenAI-Organization": "other-tenant" } },
			"minted-2",
			authorized,
		),
	).rejects.toThrow("unavailable");
	// A literal key stays bound by value.
	await expect(runSynthesis(model, "minted-2", { ...authorized, commandKey: false })).rejects.toThrow("unavailable");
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
		schemaVersion: 1,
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
		output: JSON.stringify({ schemaVersion: 1, requestHash, edits: [{ append: "Status line \ue0a0 main" }] }),
	});
	expect(bodies).toEqual([preview.payload.body]);
});
