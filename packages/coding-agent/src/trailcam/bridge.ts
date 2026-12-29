import { timingSafeEqual } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentMessage } from "@thesiclab/trailcam-agent-core";
import type { ExtensionAPI, ExtensionContext } from "@thesiclab/trailcam-coding-agent";
import { getAgentDir, isEnoent, isRecord } from "@thesiclab/trailcam-utils";

/** Marks a bridge message in the terminal transcript and tells the model where it came from. */
export const BRIDGE_PREFIX = "[bridge] ";

export interface BridgeConfig {
	enabled: boolean;
	listen: string;
	token: string;
	name: string;
}

const defaults: BridgeConfig = { enabled: false, listen: "127.0.0.1:8765", token: "", name: "trailcam" };

export function bridgeConfigPath(agentDir = getAgentDir()): string {
	return path.join(agentDir, "bridge.json");
}

export async function loadBridgeConfig(file = bridgeConfigPath()): Promise<BridgeConfig> {
	try {
		const data: unknown = await Bun.file(file).json();
		if (!isRecord(data)) return { ...defaults };
		return {
			enabled: data.enabled === true,
			listen: typeof data.listen === "string" ? data.listen : defaults.listen,
			token: typeof data.token === "string" ? data.token : "",
			name: typeof data.name === "string" && data.name ? data.name : defaults.name,
		};
	} catch (error) {
		if (isEnoent(error)) return { ...defaults };
		throw error;
	}
}

export async function saveBridgeConfig(config: BridgeConfig, file = bridgeConfigPath()): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, `${JSON.stringify(config, null, "\t")}\n`, { mode: 0o600 });
	await fs.chmod(file, 0o600);
}

export function newBridgeToken(): string {
	return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
}

/** `host:port`, with IPv6 hosts in brackets (`[::]:8765`). */
export function parseListen(listen: string): { hostname: string; port: number } | undefined {
	const colon = listen.lastIndexOf(":");
	if (colon <= 0) return;
	let hostname = listen.slice(0, colon);
	if (hostname.startsWith("[") && hostname.endsWith("]")) hostname = hostname.slice(1, -1);
	const port = Number(listen.slice(colon + 1));
	if (!hostname || !Number.isInteger(port) || port < 1 || port > 65535) return;
	return { hostname, port };
}

function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter(part => isRecord(part) && part.type === "text" && typeof part.text === "string")
		.map(part => part.text)
		.join("\n");
}

interface Reply {
	push(text: string): void;
	end(): void;
}

interface Pending {
	reply: Reply;
	text: string;
	/** An assistant message ended; the next text starts a new paragraph. */
	paragraph: boolean;
}

export interface BridgeServerOptions {
	hostname: string;
	port: number;
	token: string;
	name: string;
	/** Queue a user message into the running session; rejects when the session drops it. */
	send: (text: string) => Promise<void>;
}

/** The OpenAI-compatible server plus the session events that feed its replies. */
export class BridgeServer {
	#server: Bun.Server<undefined>;
	#options: BridgeServerOptions;
	/** Sent messages the session has not started yet, oldest first. */
	#waiting: Pending[] = [];
	#current: Pending | undefined;

	constructor(options: BridgeServerOptions) {
		this.#options = options;
		this.#server = Bun.serve({
			hostname: options.hostname,
			port: options.port,
			idleTimeout: 0,
			fetch: request => this.#fetch(request),
		});
	}

	get url(): string {
		return this.#server.url.href;
	}

	get name(): string {
		return this.#options.name;
	}

	stop(): void {
		this.#server.stop(true);
		this.#current?.reply.end();
		for (const pending of this.#waiting) pending.reply.end();
		this.#current = undefined;
		this.#waiting = [];
	}

	/** A message started in the session. A real user message ends the reply in progress. */
	messageStart(message: AgentMessage): void {
		if (message.role === "assistant") {
			if (this.#current?.text) this.#current.paragraph = true;
			return;
		}
		if (message.role !== "user" || message.synthetic) return;
		this.#finish();
		if (this.#waiting.length > 0 && messageText(message.content).startsWith(BRIDGE_PREFIX))
			this.#current = this.#waiting.shift();
	}

	textDelta(delta: string): void {
		const current = this.#current;
		if (!current || !delta) return;
		if (current.paragraph) {
			current.paragraph = false;
			delta = `\n\n${delta}`;
		}
		current.text += delta;
		current.reply.push(delta);
	}

	/** The session settled; a pending agent continuation keeps the reply open. */
	agentEnd(willContinue: boolean | undefined, awaitingAsyncWork: boolean | undefined): void {
		if (willContinue && !awaitingAsyncWork) return;
		this.#finish();
	}

	#finish(): void {
		this.#current?.reply.end();
		this.#current = undefined;
	}

	#authorized(request: Request): boolean {
		const given = Buffer.from(request.headers.get("authorization") ?? "");
		const expected = Buffer.from(`Bearer ${this.#options.token}`);
		return given.length === expected.length && timingSafeEqual(given, expected);
	}

	async #fetch(request: Request): Promise<Response> {
		if (!this.#authorized(request)) return error(401, "Missing or wrong bearer token");
		const { pathname } = new URL(request.url);
		if (request.method === "GET" && pathname === "/v1/models") {
			return Response.json({
				object: "list",
				data: [{ id: this.#options.name, object: "model", created: 0, owned_by: "trailcam" }],
			});
		}
		if (request.method === "POST" && pathname === "/v1/chat/completions") return this.#chat(request);
		return error(404, "Not found");
	}

	async #chat(request: Request): Promise<Response> {
		let body: unknown;
		try {
			body = await request.json();
		} catch {
			return error(400, "Body must be JSON");
		}
		const messages = isRecord(body) && Array.isArray(body.messages) ? body.messages : [];
		const last = messages.findLast(m => isRecord(m) && m.role === "user");
		const text = isRecord(last) ? messageText(last.content).trim() : "";
		if (!text) return error(400, "No user message to send");

		const id = `chatcmpl-${crypto.randomUUID()}`;
		const created = Math.floor(Date.now() / 1000);
		const model = this.#options.name;
		const stream = isRecord(body) && body.stream === true;

		let reply: Reply;
		let response: Response | Promise<Response>;
		if (stream) {
			const encoder = new TextEncoder();
			let controller!: ReadableStreamDefaultController<Uint8Array>;
			let open = true;
			const write = (data: string) => {
				if (!open) return;
				try {
					controller.enqueue(encoder.encode(`data: ${data}\n\n`));
				} catch {
					open = false;
				}
			};
			const chunk = (delta: Record<string, string>, finish: string | null) =>
				write(
					JSON.stringify({
						id,
						object: "chat.completion.chunk",
						created,
						model,
						choices: [{ index: 0, delta, finish_reason: finish }],
					}),
				);
			response = new Response(
				new ReadableStream<Uint8Array>({
					start: c => {
						controller = c;
						chunk({ role: "assistant" }, null);
					},
					cancel: () => {
						open = false;
					},
				}),
				{ headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } },
			);
			reply = {
				push: delta => chunk({ content: delta }, null),
				end: () => {
					if (!open) return;
					chunk({}, "stop");
					write("[DONE]");
					open = false;
					controller.close();
				},
			};
		} else {
			const done = Promise.withResolvers<Response>();
			let answer = "";
			reply = {
				push: delta => {
					answer += delta;
				},
				end: () =>
					done.resolve(
						Response.json({
							id,
							object: "chat.completion",
							created,
							model,
							choices: [{ index: 0, message: { role: "assistant", content: answer }, finish_reason: "stop" }],
						}),
					),
			};
			response = done.promise;
		}

		const pending: Pending = { reply, text: "", paragraph: false };
		this.#waiting.push(pending);
		try {
			await this.#options.send(BRIDGE_PREFIX + text);
		} catch {
			const index = this.#waiting.indexOf(pending);
			if (index !== -1) this.#waiting.splice(index, 1);
			return error(503, "The session did not take the message");
		}
		return response;
	}
}

function error(status: number, message: string): Response {
	return Response.json({ error: { message, type: "invalid_request_error" } }, { status });
}

const usage = "Usage: /bridge [on [host:port] | off | token | name <model name>]";

/** `/bridge`: serve the running session to Open WebUI (or any OpenAI client) on the LAN. */
export function bridge(pi: ExtensionAPI): void {
	let server: BridgeServer | undefined;
	const isOperator = (ctx: ExtensionContext) => ctx.agent.kind === "main" && ctx.mode === "tui" && ctx.hasUI;

	const start = (config: BridgeConfig, ctx: ExtensionContext): void => {
		server?.stop();
		server = undefined;
		const address = parseListen(config.listen);
		if (!address) return ctx.ui.notify(`Bridge: bad address ${config.listen}. ${usage}`, "error");
		try {
			server = new BridgeServer({
				...address,
				token: config.token,
				name: config.name,
				send: text => pi.sendUserMessage(text, { deliverAs: "followUp" }),
			});
		} catch (err) {
			return ctx.ui.notify(`Bridge: cannot listen on ${config.listen}: ${(err as Error).message}`, "error");
		}
		ctx.ui.notify(`Bridge on at ${server.url}v1 as model "${config.name}".`, "info");
	};

	pi.on("session_start", async (_event, ctx) => {
		if (server || !isOperator(ctx)) return;
		const config = await loadBridgeConfig();
		if (config.enabled && config.token) start(config, ctx);
	});
	pi.on("session_shutdown", () => {
		server?.stop();
		server = undefined;
	});
	pi.on("message_start", event => server?.messageStart(event.message));
	pi.on("message_update", event => {
		if (event.assistantMessageEvent.type === "text_delta") server?.textDelta(event.assistantMessageEvent.delta);
	});
	pi.on("agent_end", event => server?.agentEnd(event.willContinue, event.awaitingAsyncWork));

	pi.registerCommand("bridge", {
		description: "Talk to this session from Open WebUI: /bridge on [host:port], off, token, name <name>",
		icon: "trailcam",
		handler: async (args, ctx) => {
			if (!isOperator(ctx)) return;
			const [word = "", ...rest] = args.trim().split(/\s+/);
			const config = await loadBridgeConfig();
			if (word === "")
				return ctx.ui.notify(
					server
						? `Bridge on at ${server.url}v1 as model "${server.name}". Token: jq -r .token ${bridgeConfigPath()}`
						: `Bridge off (address ${config.listen}, model "${config.name}"). /bridge on to start.`,
					"info",
				);
			if (word === "on") {
				if (rest.length > 1 || (rest[0] && !parseListen(rest[0]))) return ctx.ui.notify(usage, "warning");
				if (rest[0]) config.listen = rest[0];
				if (!config.token) config.token = newBridgeToken();
				config.enabled = true;
				await saveBridgeConfig(config);
				start(config, ctx);
				return ctx.ui.notify(`Token: jq -r .token ${bridgeConfigPath()}`, "info");
			}
			if (word === "off") {
				config.enabled = false;
				await saveBridgeConfig(config);
				server?.stop();
				server = undefined;
				return ctx.ui.notify("Bridge off.", "info");
			}
			if (word === "token" && rest.length === 0) {
				config.token = newBridgeToken();
				await saveBridgeConfig(config);
				if (server) start(config, ctx);
				return ctx.ui.notify(`New bridge token: jq -r .token ${bridgeConfigPath()}`, "info");
			}
			if (word === "name" && rest.length > 0) {
				config.name = rest.join(" ");
				await saveBridgeConfig(config);
				if (server) start(config, ctx);
				return ctx.ui.notify(`Bridge model name: ${config.name}`, "info");
			}
			ctx.ui.notify(usage, "warning");
		},
	});
}
