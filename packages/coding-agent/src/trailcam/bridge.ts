import { timingSafeEqual } from "node:crypto";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { AgentBusyError, type AgentMessage } from "@thesiclab/trailcam-agent-core";
import type { ExtensionAPI, ExtensionContext } from "@thesiclab/trailcam-coding-agent";
import { getAgentDir, isEnoent, isRecord } from "@thesiclab/trailcam-utils";
import { isUserAuthoredMessage } from "../session/messages";
import type { AgentSession } from "../session/agent-session";
import type { AgentSessionEventListener } from "../session/agent-session-events";

/** Marks a bridge message in the terminal transcript and tells the model where it came from. */
export const BRIDGE_PREFIX = "[bridge] ";

export interface BridgeConfig {
	enabled: boolean;
	listen: string;
	token: string;
	name: string;
	/** Changes with every `/bridge off`, so a bridge open in another chat closes even if one is on again. */
	stopped: string;
}

const defaults: BridgeConfig = {
	enabled: false,
	listen: "127.0.0.1:8765",
	token: "",
	name: "trailcam",
	stopped: "",
};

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
			stopped: typeof data.stopped === "string" ? data.stopped : "",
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

/** How long a stop request waits for the turn to settle before it answers; clients give up after about 5 s. */
const STOP_SETTLE_MS = 2_000;

interface Reply {
	push(text: string): void;
	end(lostBinding?: boolean): void;
}

interface Pending {
	reply: Reply;
	binding?: string;
	directMessage?: AgentMessage;
	/** A stop was requested before the message started its turn. */
	stopped?: boolean;
	text: string;
	/** An assistant message ended; the next text starts a new paragraph. */
	paragraph: boolean;
}

interface BridgeHost {
	sessionId(): string;
	ready(): boolean;
	/** The turn an interrupt would stop now, its setup and retry waits included. */
	activeTurn(): AgentSession["interruptibleTurn"];
	send(text: string, current: () => boolean, onDispatch: (message: AgentMessage) => void): Promise<void>;
	interrupt(): Promise<void>;
	/** Pause loop mode while it waits to start its next round; false when nothing waits. */
	pauseLoop(): boolean;
	subscribe(listener: AgentSessionEventListener): () => void;
}

const hosts = new WeakMap<ExtensionContext["sessionManager"], BridgeHost>();
/** Messages sent with a binding. Another server on the same chat must not take one for its own queued text. */
const boundMessages = new WeakSet<AgentMessage>();

/** The chat that {@link bindBridgeSession} registered for this session manager. */
export function bridgeHost(sessionManager: ExtensionContext["sessionManager"]): BridgeHost | undefined {
	return hosts.get(sessionManager);
}

/** Install the native owner, not a lookup of whichever chat is focused when HTTP arrives. */
export function bindBridgeSession(
	session: AgentSession,
	isOwner: () => boolean,
	interrupt: () => Promise<void>,
	pauseLoop: () => boolean,
): BridgeHost {
	const host: BridgeHost = {
		sessionId: () => session.sessionManager.getSessionId(),
		ready: () => isOwner() && session.acceptsBoundInput,
		activeTurn: () => session.interruptibleTurn,
		send: (text, current, onDispatch) => {
			const claimed = Promise.withResolvers<void>();
			void session
				.sendBoundPrompt(text, {
					current,
					onDispatch: message => {
						boundMessages.add(message);
						onDispatch(message);
						claimed.resolve();
					},
				})
				.then(() => claimed.reject(new Error("The message started no turn")), claimed.reject);
			return claimed.promise;
		},
		interrupt,
		pauseLoop,
		subscribe: listener => session.subscribe(listener),
	};
	hosts.set(session.sessionManager, host);
	return host;
}

export interface BridgeServerOptions {
	hostname: string;
	port: number;
	/** The token that is valid now, read for every request; empty refuses all of them. */
	token: () => Promise<string>;
	name: string;
	host?: BridgeHost;
	/** Queue a user message into the running session; rejects when the session drops it. */
	send: (text: string) => Promise<void>;
	/** The binding was replaced: whoever holds the old one is refused from now on. */
	onRebind?: () => void;
}

/** The OpenAI-compatible server plus the session events that feed its replies. */
export class BridgeServer {
	#server: Bun.Server<undefined>;
	#options: BridgeServerOptions;
	/** Sent messages the session has not started yet, oldest first. */
	#waiting: Pending[] = [];
	#current: Pending | undefined;
	#binding = crypto.randomUUID();
	#target?: string;
	#turn?: { key?: string; id: string };
	/** Key of the turn that has its first message; the next user message in it starts another turn. */
	#openedKey?: string;
	#unsubscribe?: () => void;
	#closed = false;

	constructor(options: BridgeServerOptions) {
		this.#options = options;
		this.#target = options.host?.sessionId();
		this.#server = Bun.serve({
			hostname: options.hostname,
			port: options.port,
			idleTimeout: 0,
			fetch: request => this.#fetch(request),
		});
		this.#unsubscribe = options.host?.subscribe(event => {
			if (event.type === "message_start") this.messageStart(event.message);
			if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta")
				this.textDelta(event.assistantMessageEvent.delta);
			if (event.type === "agent_end" || event.type === "agent_pause")
				this.agentEnd(event.type === "agent_pause", event.type === "agent_pause" && event.awaiting);
		});
	}

	get url(): string {
		return this.#server.url.href;
	}

	get name(): string {
		return this.#options.name;
	}

	get binding(): string {
		return this.#binding;
	}

	get shortBinding(): string {
		return this.#binding.slice(0, 8);
	}

	stop(): void {
		this.#closed = true;
		this.#unsubscribe?.();
		this.#server.stop(true);
		this.#finish();
		for (const pending of this.#waiting) pending.reply.end(!!pending.binding);
		this.#current = undefined;
		this.#waiting = [];
	}

	/** Invalidate even a switch away and back to the same persisted chat. */
	rebind(): void {
		this.#binding = crypto.randomUUID();
		this.#target = this.#options.host?.sessionId();
		this.#turn = undefined; // a switch can be cancelled, so the turn may go on: keep what it has opened
		if (this.#current?.binding) {
			this.#current.reply.end(true);
			this.#current = undefined;
		}
		this.#waiting = this.#waiting.filter(pending => {
			if (!pending.binding) return true;
			pending.reply.end(true);
			return false;
		});
		this.#options.onRebind?.();
	}

	#ready(): boolean {
		const host = this.#options.host;
		return !this.#closed && !!host && host.sessionId() === this.#target && host.ready();
	}

	#activeTurn(): string | null {
		const active = this.#options.host?.activeTurn();
		if (!active) {
			this.#closeTurn();
			return null;
		}
		// An interrupt changes the key at once; the turn keeps its ID until it has stopped.
		const key = active.stopping ? undefined : active.key;
		if (!this.#turn || (!active.stopping && this.#turn.key !== key)) this.#turn = { key, id: crypto.randomUUID() };
		return this.#turn.id;
	}

	#closeTurn(): void {
		this.#turn = undefined;
		this.#openedKey = undefined;
	}

	/** A user message opens the turn that was being prepared, or starts a new one inside the same model loop. */
	#userTurn(): void {
		const key = this.#options.host?.activeTurn()?.key;
		if (this.#openedKey === key) this.#turn = undefined;
		this.#openedKey = key;
	}

	/** A message started in the session. A real user message ends the reply in progress. */
	messageStart(message: AgentMessage): void {
		if (message.role === "assistant") {
			this.#openedKey = this.#options.host?.activeTurn()?.key;
			if (this.#current?.text) this.#current.paragraph = true;
			return;
		}
		if (!isUserAuthoredMessage(message) || (message.role === "user" && message.synthetic)) return;
		this.#userTurn();
		if (message.role !== "user") {
			if (this.#current?.binding) this.#finish();
			return; // a custom user prompt is not a legacy [bridge] message
		}
		this.#finish();
		if (!this.#waiting.length) return;
		const bound = this.#waiting.findIndex(p => p.directMessage === message);
		const index =
			bound >= 0
				? bound
				: !boundMessages.has(message) && messageText(message.content).startsWith(BRIDGE_PREFIX)
					? this.#waiting.findIndex(p => !p.binding)
					: -1;
		if (index >= 0) [this.#current] = this.#waiting.splice(index, 1);
	}

	textDelta(delta: string): void {
		const current = this.#current;
		if (!current || !delta) return;
		if (current.binding && !this.#ready()) {
			this.rebind();
			return;
		}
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
		this.#closeTurn();
		this.#finish();
	}

	#finish(): void {
		this.#current?.reply.end(!!this.#current.binding && !this.#ready());
		this.#current = undefined;
	}

	async #authorized(request: Request): Promise<boolean> {
		const token = await this.#options.token().catch(() => "");
		if (!token) return false;
		const given = Buffer.from(request.headers.get("authorization") ?? "");
		const expected = Buffer.from(`Bearer ${token}`);
		return given.length === expected.length && timingSafeEqual(given, expected);
	}

	async #fetch(request: Request): Promise<Response> {
		if (!(await this.#authorized(request))) return error(401, "Missing or wrong bearer token");
		const { pathname } = new URL(request.url);
		if (request.method === "GET" && pathname === "/v1/models") {
			return Response.json({
				object: "list",
				data: [{ id: this.#options.name, object: "model", created: 0, owned_by: "trailcam" }],
			});
		}
		if (request.method === "GET" && pathname === "/v1/session") {
			if (!this.#ready()) return error(503, "Session unavailable");
			const turn = this.#activeTurn();
			return Response.json(
				{ binding_id: this.#binding, name: this.name, activity: turn ? "working" : "idle", turn_id: turn },
				{ headers: { "cache-control": "no-store" } },
			);
		}
		if (request.method === "POST" && (pathname === "/v1/chat/completions" || pathname === "/v1/session/stop")) {
			let body: unknown;
			try {
				body = await request.json();
			} catch {
				return error(400, "Body must be JSON");
			}
			// The body can arrive long after the headers: the token may have changed since.
			if (!(await this.#authorized(request))) return error(401, "Missing or wrong bearer token");
			if (!isRecord(body)) return error(400, "Expected a JSON object");
			const stop = pathname === "/v1/session/stop";
			const bound = stop || "binding_id" in body;
			if (bound) {
				if (typeof body.binding_id !== "string" || !body.binding_id) return error(400, "Expected binding_id");
				if (body.binding_id !== this.#binding) return error(409, "Session binding changed");
				if (!this.#ready()) return error(503, "Session unavailable");
			}
			if (!stop) return this.#chat(body, bound ? this.#binding : undefined);
			if (body.turn_id !== null && (typeof body.turn_id !== "string" || !body.turn_id))
				return error(400, "Expected turn_id or null");
			const turn = this.#activeTurn();
			if (!turn) {
				const paused = this.#options.host!.pauseLoop();
				return Response.json({ outcome: paused ? "interrupt_requested" : "no_active_turn" });
			}
			if (body.turn_id !== turn) return Response.json({ outcome: "stale_turn" });
			for (const pending of this.#waiting) if (pending.binding) pending.stopped = true;
			// No await between reading the live target and initiating the terminal interrupt.
			// A tool can take long to give up; the interrupt is in effect before that.
			try {
				await Promise.race([this.#options.host!.interrupt(), Bun.sleep(STOP_SETTLE_MS)]);
			} catch {
				return error(503, "Could not acknowledge interrupt");
			}
			return Response.json({ outcome: "interrupt_requested" });
		}
		return error(404, "Not found");
	}

	async #chat(body: Record<string, unknown>, binding?: string): Promise<Response> {
		const messages = Array.isArray(body.messages) ? body.messages : [];
		const last = messages.findLast(m => isRecord(m) && m.role === "user");
		const text = isRecord(last) ? messageText(last.content).trim() : "";
		if (!text) return error(400, "No user message to send");

		const id = `chatcmpl-${crypto.randomUUID()}`;
		const created = Math.floor(Date.now() / 1000);
		const model = this.#options.name;
		const stream = body.stream === true;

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
				end: lostBinding => {
					if (!open) return;
					if (!lostBinding) {
						chunk({}, "stop");
						write("[DONE]");
					}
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
				end: lostBinding =>
					done.resolve(
						lostBinding
							? error(409, "Session binding changed")
							: Response.json({
									id,
									object: "chat.completion",
									created,
									model,
									choices: [
										{ index: 0, message: { role: "assistant", content: answer }, finish_reason: "stop" },
									],
								}),
					),
			};
			response = done.promise;
		}

		const pending: Pending = { reply, binding, text: "", paragraph: false };
		this.#waiting.push(pending);
		try {
			if (binding) {
				await this.#options.host!.send(
					BRIDGE_PREFIX + text,
					() => this.#ready() && this.#binding === binding,
					message => {
						pending.directMessage = message;
					},
				);
			} else {
				await this.#options.send(BRIDGE_PREFIX + text);
			}
		} catch (err) {
			const index = this.#waiting.indexOf(pending);
			if (index !== -1) this.#waiting.splice(index, 1);
			if (pending.stopped && this.#ready() && this.#binding === binding) {
				reply.end(); // stopped before its first word: an empty reply, not a failure
				return response;
			}
			if (binding && err instanceof AgentBusyError && this.#ready() && this.#binding === binding)
				return error(503, "Chat busy; utterance was not queued", "turn_busy");
			return error(503, "The session did not take the message");
		}
		return response;
	}
}

function error(status: number, message: string, code?: string): Response {
	return Response.json({ error: { message, type: "invalid_request_error", code } }, { status });
}

/** Whether a bridge started under the `stopped` mark may stay open: no chat has run `/bridge off` since. */
function stillOn(config: BridgeConfig, stopped: string): boolean {
	return config.enabled && config.stopped === stopped;
}

const usage = "Usage: /bridge [on [host:port] | off | token | name <model name>]";

/** `/bridge`: serve the running session to Open WebUI (or any OpenAI client) on the LAN. */
export function bridge(pi: ExtensionAPI): void {
	let server: BridgeServer | undefined;
	let watcher: nodeFs.FSWatcher | undefined;
	/** The `stopped` mark the open bridge started under. */
	let startedUnder = "";
	const isOperator = (ctx: ExtensionContext) => ctx.agent.kind === "main" && ctx.mode === "tui" && ctx.hasUI;

	const stop = (): void => {
		watcher?.close();
		watcher = undefined;
		server?.stop();
		server = undefined;
	};

	/** Close the bridge here once the shared settings no longer allow it: an off in another chat, or a removed file. */
	const followOff = (config: BridgeConfig, ctx: ExtensionContext): void => {
		if (!server || stillOn(config, startedUnder)) return;
		stop();
		ctx.ui.notify("Bridge off: it was turned off outside this chat. /bridge on to start it here.", "info");
	};

	const start = (config: BridgeConfig, ctx: ExtensionContext): void => {
		stop();
		const { stopped } = config;
		const address = parseListen(config.listen);
		if (!address) return ctx.ui.notify(`Bridge: bad address ${config.listen}. ${usage}`, "error");
		try {
			server = new BridgeServer({
				...address,
				token: async () => {
					const now = await loadBridgeConfig();
					return stillOn(now, stopped) ? now.token : "";
				},
				name: config.name,
				host: hosts.get(ctx.sessionManager),
				send: text => pi.sendUserMessage(text, { deliverAs: "followUp" }),
			});
		} catch (err) {
			return ctx.ui.notify(`Bridge: cannot listen on ${config.listen}: ${(err as Error).message}`, "error");
		}
		startedUnder = stopped;
		const opened = server;
		const check = (): void => {
			loadBridgeConfig().then(
				now => {
					if (server === opened) followOff(now, ctx);
				},
				() => {}, // half-written: the end of the write reports again
			);
		};
		try {
			// The folder, because a watch on the file is lost once a program replaces the file. The real one,
			// because a write through a symlink happens where the link points.
			const file = nodeFs.realpathSync(bridgeConfigPath());
			watcher = nodeFs.watch(path.dirname(file), { persistent: false }, (_event, name) => {
				if (!name || name === path.basename(file)) check();
			});
			watcher.on("error", () => {});
		} catch {
			// Without a watcher the port stays open after an off elsewhere, but every request is still refused.
		}
		ctx.ui.notify(`Bridge on at ${server.url}v1 as model "${config.name}" (chat ${server.shortBinding}).`, "info");
		check(); // an off can land between reading the settings and starting the watcher
	};

	pi.on("session_start", async (_event, ctx) => {
		if (server || !isOperator(ctx)) return;
		const config = await loadBridgeConfig();
		if (config.enabled && config.token) start(config, ctx);
	});
	pi.on("session_shutdown", stop);
	pi.on("session_before_switch", () => server?.rebind());
	pi.on("session_switch", () => server?.rebind());
	pi.on("session_branch", () => server?.rebind());
	pi.on("session_tree", () => server?.rebind());
	pi.on("session_clear", () => server?.rebind());

	pi.registerCommand("bridge", {
		description: "Talk to this session from Open WebUI: /bridge on [host:port], off, token, name <name>",
		icon: "trailcam",
		handler: async (args, ctx) => {
			if (!isOperator(ctx)) return;
			const [word = "", ...rest] = args.trim().split(/\s+/);
			const config = await loadBridgeConfig();
			followOff(config, ctx);
			if (word === "")
				return ctx.ui.notify(
					server
						? `Bridge on at ${server.url}v1 as model "${server.name}" (chat ${server.shortBinding}). Token: jq -r .token ${bridgeConfigPath()}`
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
				stop();
				config.enabled = false;
				config.stopped = crypto.randomUUID();
				await saveBridgeConfig(config);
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
