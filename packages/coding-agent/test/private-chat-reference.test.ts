import { expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import { completeSimple } from "@thesiclab/trailcam-ai";
import * as debug from "@thesiclab/trailcam-ai/utils/request-debug";
import { getBundledModel } from "@thesiclab/trailcam-catalog/models";
import { ModelRegistry } from "../src/config/model-registry";
import { connectOllamaAddress } from "../src/config/ollama-address";
import { Settings } from "../src/config/settings";
import { privateChatBaseUrl, setPrivateChatReference } from "../src/session/private-chat-reference";
import { textEvents } from "../../ai/test/helpers/tai10-anthropic";
import {
	createCompletedCodexSse,
	createCodexTestToken,
	createSseTestModel,
	sseResponse,
} from "../../ai/test/helpers/tai5";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

it.each(["anthropic", "openai-codex"] as const)(
	"keeps %s references on approved gateway chat requests",
	async provider => {
		const bodies: string[] = [];
		const anthropic = provider === "anthropic";
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				const body = await request.text();
				bodies.push(body);
				// A reply is history the owner already sees; these checks pin only the raw reference.
				const reply = "ok";
				return sseResponse(
					anthropic
						? textEvents(reply)
								.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
								.join("")
						: createCompletedCodexSse(reply),
				);
			},
		});
		const model = {
			...(anthropic ? getBundledModel("anthropic", "claude-sonnet-4-5") : createSseTestModel(server.url.origin)),
			baseUrl: server.url.origin,
			requestModelId: "approved-wire-alias",
			preferWebsockets: false,
		};
		await using kit = new LeanSessionKit("private-chat-", { keys: [provider] });
		const apiKey = anthropic ? "test-key" : createCodexTestToken();
		const session = await kit.start({
			model,
			getApiKey: async () => apiKey,
			settings: Settings.isolated({
				"retry.enabled": false,
				"compaction.keepRecentTokens": 1,
			}),
			cacheWarming: "off",
		});
		const sentinel = "private-reference-not-for-maintenance";
		const reference = {
			model: `${provider}/${model.id}`,
			wireModel: model.requestModelId,
			endpoint: new Bun.CryptoHasher("sha256").update(privateChatBaseUrl(model)!).digest("hex"),
			read: () => sentinel,
		};
		setPrivateChatReference(session.sessionManager, reference);
		const warming = spyOn(session, "startCacheWarming");
		const notices = spyOn(session, "emitNotice");
		try {
			const enabled = spyOn(debug, "isRequestDebugEnabled").mockReturnValue(true);
			const recorded = spyOn(debug, "createFetchRequestDebugSession");
			try {
				await session.prompt("hello");
				expect(recorded.mock.results.length).toBeGreaterThan(0);
				for (const call of recorded.mock.results) {
					if (call.type !== "return") throw new Error("Request dump failed");
					const log = await call.value;
					try {
						const dump = await Bun.file(log.requestPath).text();
						expect(dump).not.toContain(sentinel);
						expect(dump).toContain("[private chat request redacted]");
					} finally {
						await fs.rm(log.requestPath);
						await fs.rm(log.responsePath, { force: true });
					}
				}
			} finally {
				recorded.mockRestore();
				enabled.mockRestore();
			}
			expect(bodies.find(body => body.includes(sentinel))).toBeDefined();
			const dump = await session.dumpLlmRequestToTmpDir();
			try {
				expect(await Bun.file(dump!).text()).not.toContain(sentinel);
			} finally {
				await fs.rm(dump!);
			}
			expect(warming).not.toHaveBeenCalled();
			setPrivateChatReference(session.sessionManager, undefined);
			await session.prompt("public turn after closing the private reference");
			const [warmModel, context, options] = warming.mock.calls.at(-1)!;
			bodies.length = 0;
			await completeSimple(warmModel, context, {
				...options,
				apiKey,
				preferWebsockets: false,
				maxTokens: 1,
			});
			expect(bodies.length).toBeGreaterThan(0);
			expect(bodies.join("")).not.toContain(sentinel);
			if (anthropic) {
				await session.prompt("second turn before compaction");
				bodies.length = 0;
				await session.compact(undefined, { mode: "soft" });
				expect(bodies.length).toBeGreaterThan(0);
				expect(bodies.join("")).not.toContain(sentinel);
			}
			setPrivateChatReference(session.sessionManager, reference);
			session.agent.setModel({ ...model, requestModelId: "unapproved-wire-alias" });
			bodies.length = 0;
			await session.prompt("use the changed alias");
			expect(bodies.length).toBeGreaterThan(0);
			expect(bodies.join("")).not.toContain(sentinel);
			session.agent.setModel({
				...model,
				baseUrl: `${server.url.origin}/other`,
			});
			bodies.length = 0;
			await session.prompt("continue");
			expect(session.messages.at(-1)).toMatchObject({
				role: "assistant",
				stopReason: "stop",
			});
			expect(bodies.join("")).not.toContain(sentinel);
			expect(notices.mock.calls.some(([, message]) => message.startsWith("Private memory omitted:"))).toBe(true);
		} finally {
			warming.mockRestore();
			notices.mockRestore();
		}
	},
);

it("completes an automatic model fallback without sending the private reference", async () => {
	const primary = "private-primary";
	const fallback = "private-fallback";
	const secret = "only the first destination may receive this";
	const calls: { model: string; private: boolean }[] = [];
	using server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const body = await request.text();
			const id = JSON.parse(body).model;
			calls.push({ model: id, private: body.includes(secret) });
			if (id === primary)
				return Response.json(
					{
						type: "error",
						error: { type: "overloaded_error", message: "Overloaded" },
					},
					{ status: 529, headers: { "retry-after": "120" } },
				);
			const events = textEvents("recovered");
			return sseResponse(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
		},
	});
	await using kit = new LeanSessionKit("private-fallback-", {
		keys: ["anthropic"],
	});
	kit.modelRegistry.registerProvider("anthropic", {
		api: "anthropic-messages",
		baseUrl: server.url.origin,
		apiKey: "test-key",
		models: [primary, fallback].map(id => ({
			id,
			name: id,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200000,
			maxTokens: 8192,
		})),
	});
	const model = kit.modelRegistry.find("anthropic", primary)!;
	const session = await kit.start({
		model,
		getApiKey: async () => "test-key",
		settings: Settings.isolated({
			"retry.enabled": true,
			"retry.maxRetries": 0,
			"retry.maxDelayMs": 1,
			"retry.modelFallback": true,
			"retry.fallbackChains": { default: [`anthropic/${fallback}`] },
		}),
		cacheWarming: "off",
	});
	setPrivateChatReference(session.sessionManager, {
		model: `anthropic/${primary}`,
		endpoint: new Bun.CryptoHasher("sha256").update(server.url.origin).digest("hex"),
		read: () => secret,
	});
	const notices: string[] = [];
	session.subscribe(event => {
		if (event.type === "notice") notices.push(event.message);
	});
	await session.prompt("answer");
	await session.waitForIdle();
	expect(calls).toContainEqual({ model: primary, private: true });
	expect(calls).toContainEqual({ model: fallback, private: false });
	expect(calls).not.toContainEqual({ model: fallback, private: true });
	expect(session.messages.at(-1)).toMatchObject({
		role: "assistant",
		stopReason: "stop",
		content: [{ type: "text", text: "recovered" }],
	});
	expect(notices.some(message => message.startsWith("Private memory omitted:"))).toBe(true);
});

it.each([
	["ollama", "openai-completions", true],
	["ollama", "openai-responses", true],
	["my-lan", "openai-completions", false],
] as const)("%s over %s at a user-entered LAN address gets the reference: %p", async (provider, api, sent) => {
	const secret = "ollama-private-reference";
	const bodies: string[] = [];
	using server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			bodies.push(await request.text());
			if (api === "openai-responses") return sseResponse(createCompletedCodexSse("ok"));
			const chunk = (delta: object, finish_reason: string | null) =>
				`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
			return sseResponse(`${chunk({ content: "ok" }, null)}${chunk({}, "stop")}data: [DONE]\n\n`);
		},
	});
	// models.yml `ollama` provider as /login writes it (OLLAMA_HOST / OLLAMA_BASE_URL make the same provider).
	const baseUrl = `${server.url.origin}/v1`;
	await using kit = new LeanSessionKit("private-ollama-", { keys: [provider] });
	kit.modelRegistry.registerProvider(provider, {
		api,
		baseUrl,
		apiKey: "none",
		models: [
			{
				id: "gpt-oss:20b",
				name: "gpt-oss:20b",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 32000,
				maxTokens: 4096,
			},
		],
	});
	const model = kit.modelRegistry.find(provider, "gpt-oss:20b")!;
	expect(privateChatBaseUrl(model)).toBe(sent ? baseUrl : undefined);
	const session = await kit.start({
		model,
		getApiKey: async () => "none",
		settings: Settings.isolated({ "retry.enabled": false }),
		cacheWarming: "off",
	});
	setPrivateChatReference(session.sessionManager, {
		model: `${provider}/${model.id}`,
		endpoint: new Bun.CryptoHasher("sha256").update(baseUrl).digest("hex"),
		read: () => secret,
	});
	await session.prompt("hello");
	await session.waitForIdle();
	expect(bodies.length).toBeGreaterThan(0);
	expect(bodies.some(body => body.includes(secret))).toBe(sent);
});

// Only the routes a real Ollama serves; anything else is Ollama's plain 404 (#233).
it.each(["the models.yml entry /login writes", "OLLAMA_HOST"] as const)(
	"a chat turn reaches Ollama set by %s, with the private reference",
	async config => {
		const secret = "ollama-private-reference";
		const missed: string[] = [];
		const bodies: string[] = [];
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				const { pathname } = new URL(request.url);
				if (pathname === "/api/tags")
					return Response.json({ models: [{ name: "gpt-oss:20b", model: "gpt-oss:20b" }] });
				if (pathname === "/api/show") return Response.json({ capabilities: ["completion", "tools"] });
				if (pathname === "/v1/responses") {
					bodies.push(await request.text());
					return sseResponse(createCompletedCodexSse("ok"));
				}
				missed.push(`${request.method} ${pathname}`);
				return new Response("404 page not found", { status: 404 });
			},
		});
		const saved = [
			["OLLAMA_HOST", Bun.env.OLLAMA_HOST],
			["OLLAMA_BASE_URL", Bun.env.OLLAMA_BASE_URL],
		] as const;
		using _env = {
			[Symbol.dispose]() {
				for (const [key, value] of saved) {
					if (value === undefined) delete Bun.env[key];
					else Bun.env[key] = value;
				}
			},
		};
		delete Bun.env.OLLAMA_BASE_URL;
		if (config === "OLLAMA_HOST") Bun.env.OLLAMA_HOST = server.url.host;
		else delete Bun.env.OLLAMA_HOST;
		await using kit = new LeanSessionKit("private-ollama-route-", {
			keys: ["ollama"],
			registry: (authStorage, modelsPath) => new ModelRegistry(authStorage, modelsPath, { fetch }),
		});
		if (config !== "OLLAMA_HOST") {
			const answers = [server.url.host, ""];
			await connectOllamaAddress(kit.dir.join("models.yml"), { onPrompt: async () => answers.shift() ?? "" });
		}
		await kit.modelRegistry.refresh("online");
		const model = kit.modelRegistry.find("ollama", "gpt-oss:20b")!;
		expect(model.baseUrl).toBe(`${server.url.origin}/v1`);
		const session = await kit.start({
			model,
			getApiKey: async () => "none",
			settings: Settings.isolated({ "retry.enabled": false }),
			cacheWarming: "off",
		});
		setPrivateChatReference(session.sessionManager, {
			model: `ollama/${model.id}`,
			endpoint: new Bun.CryptoHasher("sha256").update(privateChatBaseUrl(model)!).digest("hex"),
			read: () => secret,
		});
		await session.prompt("hello");
		await session.waitForIdle();
		expect(missed).toEqual([]);
		expect(bodies.length).toBeGreaterThan(0);
		expect(bodies.some(body => body.includes(secret))).toBe(true);
	},
);
