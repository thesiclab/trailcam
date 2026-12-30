import * as http from "node:http";
import * as https from "node:https";
import type { PeekedApiKey } from "@thesiclab/trailcam-ai/auth-storage";
import { getCustomApi } from "@thesiclab/trailcam-ai/api-registry";
import type { Api, FetchImpl, Model } from "@thesiclab/trailcam-ai";
import { Tokenizer } from "@thesiclab/trailcam-agent-core";
import { CODEX_BASE_URL, getCodexAccountId, OPENAI_HEADERS } from "@thesiclab/trailcam-catalog/wire/codex";
import { CODEX_DEBUG, resolveCodexResponsesUrl } from "@thesiclab/trailcam-ai/providers/openai-codex-responses";
import { getProxyForUrl } from "@thesiclab/trailcam-ai/utils/proxy";
import { getProviderHooks } from "@thesiclab/trailcam-ai/provider-hooks";
import { getProviderDefinition } from "@thesiclab/trailcam-ai/registry";
import { stream } from "@thesiclab/trailcam-ai/stream";
import { isRequestDebugEnabled } from "@thesiclab/trailcam-ai/utils/request-debug";
import { isAnthropicOAuthToken } from "@thesiclab/trailcam-catalog/utils";
import { isRecord, untilAborted } from "@thesiclab/trailcam-utils";
import { readBoundedBody } from "@thesiclab/trailcam-utils/bounded-json";
import type { InvalidOutputFailure } from "./learning-queue";

/** Each of these built-in text adapters supports a per-call, HTTP-only transport with no agent harness. */
const HTTP_TEXT_APIS: Record<string, true> = {
	"openai-completions": true,
	"openai-responses": true,
	"openai-codex-responses": true,
	"anthropic-messages": true,
	"ollama-chat": true,
};
const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];
/** A private LAN host: RFC 1918, link-local, IPv6 unique-local, or an mDNS `.local` name.
 * No catalog provider uses plain http there, so such an address is one the user configured. */
function lanHost(hostname: string): boolean {
	if (/^[a-z0-9-]+(\.[a-z0-9-]+)*\.local$/.test(hostname)) return true;
	const v4 = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(hostname);
	if (v4) {
		const a = Number(v4[1]);
		const b = Number(v4[2]);
		return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
	}
	return /^\[(f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/.test(hostname);
}
/** Plain http to a LAN host: the slice crosses the network unencrypted. */
export function unencryptedLan(baseUrl: string): boolean {
	const url = URL.parse(baseUrl);
	return url?.protocol === "http:" && lanHost(url.hostname);
}
const CODEX_ENDPOINT = resolveCodexResponsesUrl(CODEX_BASE_URL);
export function supportsSynthesisModel(model: Model<Api>): boolean {
	return synthesisRejection(model) === undefined;
}
/** Why learning cannot use this model, in a few words; undefined when it can. */
export function synthesisRejection(model: Model<Api>): string | undefined {
	const url = URL.parse(model.baseUrl);
	if (!url) return "invalid base URL";
	if (url.username || url.password || url.search || url.hash) return "base URL has a login, query or fragment";
	if (
		!(
			url.protocol === "https:" ||
			(url.protocol === "http:" && (LOOPBACK_HOSTS.includes(url.hostname) || lanHost(url.hostname)))
		)
	)
		return url.protocol === "http:" ? "plain http to a non-LAN host" : `${url.protocol} address`;
	if (model.api === "openai-codex-responses" || model.provider === "openai-codex") {
		if (
			model.api !== "openai-codex-responses" ||
			model.provider !== "openai-codex" ||
			resolveCodexResponsesUrl(model.baseUrl) !== CODEX_ENDPOINT
		)
			return "not the built-in ChatGPT route";
		if (model.kind && model.kind !== "chat" && model.kind !== "tiny") return "not a ChatGPT text model";
		if (
			model.transport === "pi-native" ||
			Object.keys(model.headers ?? {}).length ||
			getProxyForUrl(model.provider, url)
		)
			return "custom ChatGPT transport, headers or proxy";
		if (CODEX_DEBUG || process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") return "unsafe ChatGPT transport settings";
	}
	const definition = getProviderDefinition(model.provider);
	if (definition?.prepareModel || definition?.prepareRequest) return "provider rewrites each request";
	const compat = model.compat;
	if (
		compat &&
		(("isOpenRouterHost" in compat && compat.isOpenRouterHost) ||
			("isVercelGatewayHost" in compat && compat.isVercelGatewayHost) ||
			("openRouterRouting" in compat && compat.openRouterRouting) ||
			("vercelGatewayRouting" in compat && compat.vercelGatewayRouting) ||
			("extraBody" in compat && compat.extraBody))
	)
		return "gateway routing or extra body";
	if (!Object.hasOwn(HTTP_TEXT_APIS, model.api) || getCustomApi(model.api)) return `unsupported API ${model.api}`;
	if (model.provider === "gitlab-duo" || model.provider === "google-vertex") return "unsupported provider";
	if (model.resolveHeaders) return "custom headers or authHeader";
	if (process.env.NODE_EXTRA_CA_CERTS || process.env.CLAUDE_CODE_CLIENT_CERT || process.env.CLAUDE_CODE_CLIENT_KEY)
		return "custom CA or client certificate";
	if (getProviderHooks(model.provider)?.stream) return "custom stream adapter";
	if (isRequestDebugEnabled()) return "request debugging is on";
}

// A closed vocabulary: new adapter/gateway request controls require an explicit review here.
const fields = new Set(
	"model stream messages system input instructions tools tool_choice max_tokens max_completion_tokens max_output_tokens stream_options store reasoning reasoning_effort enable_thinking think thinking thinking_budget chat_template_kwargs output_config include text options keep_alive parallel_tool_calls preserve_thinking context_management metadata temperature top_p top_k min_p frequency_penalty presence_penalty stop seed verbosity".split(
		" ",
	),
);
const nestedFields = {
	metadata: ["user_id"],
	chat_template_kwargs: ["reasoning_effort", "enable_thinking", "thinking_basis", "preserve_thinking"],
	options: [
		"num_predict",
		"temperature",
		"top_p",
		"top_k",
		"min_p",
		"frequency_penalty",
		"presence_penalty",
		"repeat_penalty",
		"seed",
		"stop",
		"num_ctx",
	],
	output_config: ["effort"],
	reasoning: ["effort", "summary"],
	text: ["verbosity"],
	thinking: ["type", "budget_tokens", "display", "block_binding"],
	context_management: ["edits"],
	stream_options: ["include_usage", "include_obfuscation"],
};
const MAX_REQUEST_BYTES = 512 * 1024;
const MAX_RESPONSE_BYTES = 256 * 1024;
/** A local model can need a cold load plus a long answer; learning runs in the background. */
const MAX_WIRE_MS = 180_000;
/** Tokens kept free for the answer when a prompt is fitted to the model's context window. */
const ANSWER_TOKENS = 4096;
let tokenizer: Tokenizer | undefined;

/** Whether the prompt fits the model's context window. Ollama silently drops the start of an oversized prompt,
 * so the answer loses the request hash and schema. o200k counts within 1% of gpt-oss's own count. */
export function fitsContext(model: Model<Api>, system: string, prompt: string): boolean {
	tokenizer ??= new Tokenizer();
	return (
		tokenizer.countTokens(system) + tokenizer.countTokens(prompt) + ANSWER_TOKENS <= (model.contextWindow ?? Infinity)
	);
}
const RAW_FORBIDDEN = /[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;
const RAW_FORBIDDEN_GLOBAL = new RegExp(RAW_FORBIDDEN, "gu");
const deviceId = new Bun.CryptoHasher("sha256").update(crypto.randomUUID()).digest("hex");

function endpointFor(model: Model<Api>, apiKey: string): string {
	const base = model.baseUrl.replace(/\/+$/, "");
	switch (model.api) {
		case "openai-codex-responses":
			return CODEX_ENDPOINT;
		case "openai-completions":
			return new URL(`${base}/chat/completions`).href;
		case "openai-responses":
			return new URL(`${base}/responses`).href;
		case "anthropic-messages":
			return new URL(
				`${base.replace(/\/v1$/, "")}/v1/messages${(model.isOAuth ?? isAnthropicOAuthToken(apiKey)) ? "?beta=true" : ""}`,
			).href;
		case "ollama-chat":
			return new URL(`${base.replace(/\/api$/, "")}/api/chat`).href;
		default:
			throw new SynthesisError("unavailable", "route");
	}
}

/** Hold raw identity-encoded bytes until the cap, EOF, and deadline have been checked.
 * Unlike Fetch, http.request does not transparently inflate a server's unsolicited encoding. */
function responseBytes(url: URL, headers: Headers, body: Uint8Array, signal: AbortSignal): Promise<Response> {
	const done = Promise.withResolvers<Response>();
	const request = (url.protocol === "https:" ? https : http).request(
		url,
		{ method: "POST", headers: Object.fromEntries(headers), signal, maxHeaderSize: 32_768, agent: false },
		response => {
			const status = response.statusCode ?? 0;
			const encoding = response.headers["content-encoding"];
			const reject = (failure?: InvalidOutputFailure) => {
				done.reject(new SynthesisError(failure ? "invalid_output" : "provider_failure", "provider", failure));
				request.destroy();
			};
			response.on("error", () => reject());
			if (status < 200 || status >= 300) return reject();
			if (encoding !== undefined && encoding !== "identity") return reject("invalid_output:encoding");
			if (Number(response.headers["content-length"]) > MAX_RESPONSE_BYTES) return reject("invalid_output:size");
			let buffer = Buffer.allocUnsafe(16 * 1024);
			let size = 0;
			response.on("data", (chunk: Buffer) => {
				const end = size + chunk.length;
				if (end > MAX_RESPONSE_BYTES) return reject("invalid_output:size");
				if (end > buffer.length) {
					const grown = Buffer.allocUnsafe(Math.min(MAX_RESPONSE_BYTES, Math.max(end, buffer.length * 2)));
					buffer.copy(grown, 0, 0, size);
					buffer = grown;
				}
				chunk.copy(buffer, size);
				size = end;
			});
			response.on("end", () => {
				if (!response.complete || status === 204 || status === 205) return reject();
				try {
					const responseHeaders = new Headers();
					for (const [name, value] of Object.entries(response.headers)) {
						if (typeof value === "string") responseHeaders.set(name, value);
					}
					done.resolve(new Response(buffer.subarray(0, size), { status, headers: responseHeaders }));
				} catch {
					reject();
				}
			});
		},
	);
	request.on("error", () => done.reject(new SynthesisError("provider_failure", "provider")));
	request.end(body);
	return done.promise;
}

export interface SynthesisRoute {
	api: Api;
	endpoint: string;
	wireModel: string;
	/** Hash of the actual header set, including tenant selectors and credential binding, never the headers themselves. */
	headerHash: string;
}
export interface LearningPayload {
	endpoint: string;
	body: string;
	route: SynthesisRoute;
}
export type LearningResult = { kind: "preview"; payload: LearningPayload } | { kind: "output"; output: string };
export class SynthesisError extends Error {
	constructor(
		readonly code: "invalid_output" | "provider_failure" | "consent_changed" | "unavailable" | "conflict",
		readonly stage?: "model" | "prepare" | "context" | "route" | "wire" | "provider" | "timeout",
		readonly outputFailure?: InvalidOutputFailure,
	) {
		// Codes are stable notices, never provider errors or credential-bearing URLs/headers.
		super(code);
	}
}
export interface LearningCall {
	provider: string;
	model: string;
	origin: string;
	system: string;
	prompt: string;
	signal: AbortSignal;
	/** Start the one POST inside the same admission lock used by consent changes; do not hold it for the response. */
	claim?: (send: () => Promise<Response>, phase?: "device-check") => Promise<Response | false>;
	expected?: LearningPayload;
	route?: SynthesisRoute;
	/** Whole-call limit, from the POST to the last token; defaults to MAX_WIRE_MS. */
	timeoutMs?: number;
}
/** The contract's limits: system + prompt bytes, answer bytes and the model's output tokens. */
const limits = { prompt: 196_608, output: 65_536, tokens: 16_384 };

/** The HTTP adapter constructs the real wire body even for preview. A preview stops at the fetch boundary,
 * before a socket opens. Dispatch uses this same boundary, rejects redirects and permits at most one POST. */
export async function runSynthesis(
	model: Model<Api>,
	credential: string | PeekedApiKey,
	call: LearningCall,
): Promise<LearningResult> {
	const { apiKey, anthropicPrincipal, commandKey, codexAccountId } =
		typeof credential === "string" ? { apiKey: credential } : credential;
	if (!supportsSynthesisModel(model) || model.provider !== call.provider || model.id !== call.model || !apiKey)
		throw new SynthesisError("unavailable", "model");
	const codex = model.api === "openai-codex-responses";
	if (
		codex &&
		(!codexAccountId ||
			commandKey ||
			getCodexAccountId(apiKey) !== codexAccountId ||
			(model.accountAccess && !Object.hasOwn(model.accountAccess, codexAccountId)))
	)
		throw new SynthesisError("unavailable", "route");
	if (Buffer.byteLength(call.system) + Buffer.byteLength(call.prompt) > limits.prompt)
		throw new SynthesisError("unavailable", "prepare");
	if (!fitsContext(model, call.system, call.prompt)) throw new SynthesisError("unavailable", "context");
	let prepared: unknown;
	try {
		prepared = JSON.parse(call.prompt);
	} catch {
		throw new SynthesisError("unavailable", "prepare");
	}
	if (!isRecord(prepared) || typeof prepared.requestHash !== "string" || !/^[0-9a-f]{32}$/.test(prepared.requestHash))
		throw new SynthesisError("unavailable", "prepare");
	// The grammar limits the companion's original JSON. Escape only within that valid JSON, without
	// reprinting values or changing the hash. The adapter's separate wire cap includes this expansion.
	const prompt = call.prompt.replaceAll(
		RAW_FORBIDDEN_GLOBAL,
		char => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);
	const cancel = new AbortController();
	const timeout = AbortSignal.timeout(call.timeoutMs ?? MAX_WIRE_MS);
	const signal = AbortSignal.any([call.signal, cancel.signal, timeout]);
	const endpoint = endpointFor(model, apiKey);
	const wireModel = model.api === "ollama-chat" ? model.id : (model.requestModelId ?? model.id);
	if (
		(call.claim && !call.route) ||
		(call.route &&
			(call.route.api !== model.api || call.route.endpoint !== endpoint || call.route.wireModel !== wireModel))
	)
		throw new SynthesisError("unavailable", "route");
	// An isolated auxiliary request, never carrying the active chat’s session identity.
	// Keep its body deterministic across preview and submission for this payload.
	const anthropicOAuth = model.api === "anthropic-messages" && (model.isOAuth ?? isAnthropicOAuthToken(apiKey));
	const hash = prepared.requestHash;
	const sessionId = anthropicOAuth
		? `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20)}`
		: undefined;
	// Stable, isolated correlation IDs for this one proposal, never the live chat's IDs.
	const id = (name: string) => Bun.randomUUIDv5(`essence-learning:${name}:${hash}`, "oid");
	const identity = codex
		? { sessionId: id("session"), threadId: id("thread"), windowId: id("window"), turnId: id("turn") }
		: undefined;
	let reviewed: { body: string; headers: string } | undefined;
	let payload: LearningPayload | undefined;
	const preview = call.claim ? undefined : Promise.withResolvers<LearningResult>();
	let refused: SynthesisError | undefined;
	function stop(error: SynthesisError): never {
		refused = error;
		cancel.abort();
		throw error;
	}
	function refuse(code: SynthesisError["code"], stage: SynthesisError["stage"] = "wire"): never {
		return stop(new SynthesisError(code, stage));
	}
	function rejectOutput(failure: InvalidOutputFailure): never {
		return stop(new SynthesisError("invalid_output", "provider", failure));
	}
	const inspect = async (
		input: Parameters<FetchImpl>[0],
		init: Parameters<FetchImpl>[1],
		beforeProof: boolean,
	): Promise<Response> => {
		signal.throwIfAborted();
		if (payload) refuse("provider_failure", "provider");
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (
			!supportsSynthesisModel(model) ||
			url.origin !== call.origin ||
			url.href !== endpoint ||
			(init?.method ?? (input instanceof Request ? input.method : "GET")) !== "POST" ||
			(init && "proxy" in init && init.proxy)
		)
			refuse("unavailable", "route");
		const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
		if (
			headers.has("content-encoding") ||
			headers.has("host") ||
			headers.has("transfer-encoding") ||
			Number(headers.get("content-length")) > MAX_REQUEST_BYTES
		)
			refuse("unavailable");
		let headerBytes = 0;
		for (const [name, value] of headers) headerBytes += name.length + value.length + 4;
		if (headerBytes > 32_768) refuse("unavailable");
		const body = init?.body;
		let bytes: Uint8Array;
		if (typeof body === "string" && Buffer.byteLength(body) <= MAX_REQUEST_BYTES) bytes = Buffer.from(body);
		else if (body instanceof Uint8Array && body.byteLength <= MAX_REQUEST_BYTES) bytes = body.slice();
		else if (body == null && input instanceof Request) {
			const bounded = await readBoundedBody(input, MAX_REQUEST_BYTES, { signal });
			if (!bounded || bounded.truncated) refuse("unavailable");
			bytes = bounded.bytes;
		} else refuse("unavailable");
		if (payload) refuse("provider_failure", "provider");
		let text: string;
		let value: unknown;
		try {
			text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
			value = JSON.parse(text);
		} catch {
			refuse("unavailable");
		}
		if (
			RAW_FORBIDDEN.test(text) ||
			!isRecord(value) ||
			value.model !== wireModel ||
			value.stream !== true ||
			Object.keys(value).some(field => !fields.has(field) && !(codex && field === "client_metadata")) ||
			(value.tools !== undefined && (!Array.isArray(value.tools) || value.tools.length)) ||
			(value.tool_choice !== undefined &&
				value.tool_choice !== "none" &&
				!(
					model.api === "anthropic-messages" &&
					isRecord(value.tool_choice) &&
					value.tool_choice.type === "none" &&
					Object.keys(value.tool_choice).length === 1
				)) ||
			(value.store !== undefined && value.store !== false)
		)
			refuse("unavailable");
		if (
			identity &&
			(!Array.isArray(value.input) ||
				!value.input.length ||
				value.store !== false ||
				!value.input.every(
					item =>
						isRecord(item) &&
						(item.type === undefined || item.type === "message") &&
						(item.role === "user" || item.role === "developer") &&
						Array.isArray(item.content) &&
						item.content.every(
							part => isRecord(part) && part.type === "input_text" && typeof part.text === "string",
						),
				))
		)
			refuse("unavailable");
		for (const [field, allowed] of Object.entries(nestedFields)) {
			const control = value[field];
			if (
				control !== undefined &&
				(field !== "reasoning" || typeof control !== "string") &&
				(!isRecord(control) ||
					Object.entries(control).some(
						([k, v]) =>
							!allowed.includes(k) ||
							(v !== null &&
								typeof v === "object" &&
								!(k === "stop" && Array.isArray(v) && v.every(s => typeof s === "string")) &&
								// Claude: drop stale thinking blocks; nothing here selects tools or adds text.
								!(k === "block_binding" && isRecord(v) && Object.values(v).every(s => typeof s === "string")) &&
								!(
									k === "edits" &&
									Array.isArray(v) &&
									v.every(e => isRecord(e) && Object.values(e).every(s => typeof s === "string"))
								)),
					))
			)
				refuse("unavailable");
		}
		headers.set("accept-encoding", "identity");
		headers.delete("content-length");
		// The provider built these headers, from a local login, for its own endpoint only.
		// The final fetch must match the reviewed bytes and *every* unsigned header exactly.
		let routeHeaders = headers;
		if (identity) {
			const unsigned = new Headers(headers);
			if (beforeProof && unsigned.has(OPENAI_HEADERS.ATTESTATION)) refuse("unavailable", "route");
			unsigned.delete(OPENAI_HEADERS.ATTESTATION);
			const seal = Bun.SHA256.hash(JSON.stringify([...unsigned]), "hex");
			if (!beforeProof && (!reviewed || reviewed.body !== text || reviewed.headers !== seal)) refuse("conflict");
			if (beforeProof && reviewed) refuse("unavailable", "route");
			if (beforeProof) reviewed = { body: text, headers: seal };
			if (
				unsigned.get("authorization") !== `Bearer ${apiKey}` ||
				unsigned.get(OPENAI_HEADERS.ACCOUNT_ID) !== codexAccountId
			)
				refuse("unavailable", "route");
			const turn = unsigned.get(OPENAI_HEADERS.TURN_METADATA);
			const meta = isRecord(value.client_metadata) ? value.client_metadata : undefined;
			if (!turn || meta?.[OPENAI_HEADERS.TURN_METADATA] !== turn) refuse("unavailable", "route");
			const parsed = JSON.parse(turn);
			// Only these client-generated correlations vary across proposal ranges. Keep the
			// installation, request kind, routing hint, residency and bearer in the grant.
			for (const [field, header, expected] of [
				["session_id", OPENAI_HEADERS.SESSION_ID, identity.sessionId],
				["thread_id", OPENAI_HEADERS.THREAD_ID, identity.threadId],
				["window_id", OPENAI_HEADERS.WINDOW_ID, identity.windowId],
				["turn_id", "", identity.turnId],
			] as const) {
				if (parsed[field] !== expected || (header && unsigned.get(header) !== expected))
					refuse("unavailable", "route");
				parsed[field] = "<per-range>";
				if (header) unsigned.set(header, "<per-range>");
			}
			unsigned.set(OPENAI_HEADERS.TURN_METADATA, JSON.stringify(parsed));
			routeHeaders = unsigned;
		}
		// A proxy may assign its own tenant meaning to a bearer. Only the issuer's native
		// messages endpoint, carrying the exact selected token, can use the issuer's identity.
		const principal =
			anthropicOAuth &&
			model.provider === "anthropic" &&
			endpoint === "https://api.anthropic.com/v1/messages?beta=true" &&
			headers.get("authorization") === `Bearer ${apiKey}`
				? anthropicPrincipal
				: undefined;
		function fingerprint(principal?: string): string {
			const headerHash = new Bun.CryptoHasher("sha256");
			for (const pair of routeHeaders) {
				// The client version changes with every Trailcam release; it never selects a tenant or credential.
				if (pair[0] === "user-agent") continue;
				// This adapter overwrites these correlation-only headers for each auxiliary request.
				if (
					anthropicOAuth &&
					((pair[0] === "x-client-request-id" && /^[\da-f-]{36}$/.test(pair[1])) ||
						(pair[0] === "x-claude-code-session-id" && pair[1] === sessionId))
				)
					continue;
				if (principal && pair[0] === "authorization")
					headerHash.update(JSON.stringify([pair[0], "anthropic-oauth-v1", principal]));
				else if (
					commandKey &&
					["authorization", "x-api-key", "api-key"].includes(pair[0]) &&
					(pair[1] === apiKey || pair[1] === `Bearer ${apiKey}`)
				)
					headerHash.update(JSON.stringify([pair[0], "<command key>"]));
				else headerHash.update(JSON.stringify(pair));
			}
			return headerHash.digest("hex");
		}
		let headerHash = fingerprint(principal);
		// Legacy consent can still match its exact bearer. It is never upgraded by inference.
		if (principal && call.route && call.route.headerHash !== headerHash) headerHash = fingerprint();
		const route = { api: model.api, endpoint, wireModel, headerHash };
		if (call.route && route.headerHash !== call.route.headerHash) refuse("unavailable", "route");
		signal.throwIfAborted();
		const candidate = { endpoint, body: text, route };
		const claim = call.claim;
		if (!claim) {
			preview?.resolve({ kind: "preview", payload: candidate });
			throw new SynthesisError("consent_changed");
		}
		if (
			call.expected &&
			(call.expected.endpoint !== endpoint ||
				call.expected.body !== text ||
				(codex && call.expected.route.headerHash !== route.headerHash))
		)
			refuse("conflict");
		if (beforeProof) {
			if (!(await claim(async () => new Response(null), "device-check"))) refuse("consent_changed");
			signal.throwIfAborted();
			return new Response(null);
		}
		payload = candidate;
		let started = false;
		const response = await claim(() => {
			if (started) throw new SynthesisError("provider_failure");
			signal.throwIfAborted();
			started = true;
			return responseBytes(url, headers, bytes, signal).catch(err =>
				stop(err instanceof SynthesisError ? err : new SynthesisError("provider_failure", "provider")),
			);
		});
		if (!response) refuse("consent_changed");
		return response;
	};
	const consume = async (): Promise<LearningResult> => {
		const response = stream(
			model.api === "openai-responses" ? { ...model, preferWebsockets: false } : model,
			{
				systemPrompt: [call.system],
				messages: [{ role: "user", content: prompt, timestamp: 0 }],
				tools: [],
			},
			{
				apiKey,
				beforeDispatch: () => {
					if (!supportsSynthesisModel(model)) refuse("unavailable", "route");
				},
				fetch: (input, init) => inspect(input, init, false),
				...(identity
					? {
							reviewedSse: {
								identity,
								beforeDeviceCheck: async (url: string, headers: Headers, body: string) => {
									await inspect(url, { method: "POST", headers, body }, true);
								},
							},
							responsesLite: false,
							codexAccessPrograms: false,
							codexSseMaxAttempts: 1,
						}
					: {}),
				signal,
				preferWebsockets: false,
				maxHttpAttempts: 1,
				requestCompression: false,
				...(sessionId
					? { sessionId, metadata: { user_id: JSON.stringify({ device_id: deviceId, session_id: sessionId }) } }
					: {}),
				acceptEmptyResponse: true,
				loopGuard: { enabled: false },
				maxTokens: limits.tokens,
				disableReasoning: true,
				toolChoice: "none",
				cacheRetention: "none",
			},
		);
		let bytes = 0;
		const events = response[Symbol.asyncIterator]();
		for (;;) {
			const next = await untilAborted(signal, () => events.next());
			if (next.done) break;
			const e = next.value;
			if (e.type === "error") throw refused ?? new SynthesisError("provider_failure", payload ? "provider" : "wire");
			if (e.type === "thinking_delta" || e.type === "text_delta") bytes += Buffer.byteLength(e.delta);
			if (bytes > limits.output) rejectOutput("invalid_output:size");
			if (e.type.startsWith("toolcall_") || e.type === "image_end") rejectOutput("invalid_output:content");
			if (e.type !== "done") continue;
			if (!payload || !call.claim) rejectOutput("invalid_output:response_state");
			if (e.reason !== "stop") rejectOutput("invalid_output:finish_reason");
			if (e.message.content.some(p => p.type !== "text" && p.type !== "thinking" && p.type !== "redactedThinking"))
				rejectOutput("invalid_output:content");
			const output = e.message.content
				.filter(p => p.type === "text")
				.map(p => p.text)
				.join("");
			if (Buffer.byteLength(output) > limits.output) rejectOutput("invalid_output:size");
			let parsed: unknown;
			try {
				parsed = JSON.parse(output);
			} catch {
				rejectOutput("invalid_output:non_json");
			}
			if (!isRecord(parsed)) rejectOutput("invalid_output:schema");
			if (parsed.schemaVersion !== 2) rejectOutput("invalid_output:schema_version");
			if (parsed.requestHash !== prepared.requestHash) rejectOutput("invalid_output:request_hash");
			if (
				!Array.isArray(parsed.edits) ||
				Object.keys(parsed).some(k => !["schemaVersion", "requestHash", "edits", "suggestions"].includes(k)) ||
				("suggestions" in parsed && !Array.isArray(parsed.suggestions))
			)
				rejectOutput("invalid_output:schema");
			return { kind: "output", output };
		}
		throw new SynthesisError("provider_failure", payload ? "provider" : "wire");
	};
	try {
		return await (preview ? Promise.race([preview.promise, consume()]) : consume());
	} catch (err) {
		if (timeout.aborted && !call.signal.aborted)
			throw new SynthesisError(payload && call.claim ? "provider_failure" : "unavailable", "timeout");
		throw (
			refused ??
			(call.claim && err instanceof SynthesisError
				? err
				: call.claim && payload
					? new SynthesisError("provider_failure", "provider")
					: new SynthesisError("unavailable", "wire"))
		);
	} finally {
		cancel.abort();
	}
}
