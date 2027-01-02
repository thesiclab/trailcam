import { afterEach, expect, spyOn, test, vi } from "bun:test";
import * as nodeFs from "node:fs";
import type { AgentMessage } from "@thesiclab/trailcam-agent-core";
import type { ExtensionAPI } from "@thesiclab/trailcam-coding-agent";
import { getAgentDir, setAgentDir, TempDir } from "@thesiclab/trailcam-utils";
import {
	bindBridgeSession,
	BRIDGE_PREFIX,
	bridge,
	bridgeConfigPath,
	BridgeServer,
	loadBridgeConfig,
	parseListen,
	saveBridgeConfig,
} from "../../src/trailcam/bridge";
import type { AgentSession } from "../../src/session/agent-session";
import { SessionManager } from "../../src/session/session-manager";
import { USER_INTERRUPT_LABEL } from "../../src/session/messages";
import { AsyncJobManager } from "../../src/async/job-manager";
import { InputController } from "../../src/modes/controllers/input-controller";
import type { InteractiveModeContext } from "../../src/modes/types";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { Composer } from "../../src/ui/composer/composer";
import { writeLocalUrl } from "../helpers/agent-session-8";
import { stubTool, useSessionHarness } from "../helpers/agent-session-9";

const token = "secret-token";
let server: BridgeServer | undefined;
const sent: string[] = [];

afterEach(() => {
	server?.stop();
	server = undefined;
	sent.length = 0;
});

function open(send: (text: string) => Promise<void> = async text => void sent.push(text)): BridgeServer {
	server = new BridgeServer({ hostname: "127.0.0.1", port: 0, token: async () => token, name: "Mabus", send });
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

test.each(["chat/completions", "session/stop"])(
	"a %s request begun before a token change does nothing after it",
	async route => {
		let valid = token;
		const checked = Promise.withResolvers<void>();
		const s = (server = new BridgeServer({
			hostname: "127.0.0.1",
			port: 0,
			token: async () => {
				checked.resolve();
				return valid;
			},
			name: "Mabus",
			send: async text => void sent.push(text),
		}));
		const payload = JSON.stringify({ messages: [{ role: "user", content: "held back" }] });
		const rest = Promise.withResolvers<void>();
		const response = fetch(`${s.url}v1/${route}`, {
			method: "POST",
			headers: { ...auth, "content-type": "application/json" },
			body: new ReadableStream({
				async start(controller) {
					controller.enqueue(new TextEncoder().encode(payload.slice(0, 5)));
					await rest.promise;
					controller.enqueue(new TextEncoder().encode(payload.slice(5)));
					controller.close();
				},
			}),
		});
		await checked.promise; // the headers passed with the old token
		valid = "new-token";
		rest.resolve();
		expect((await response).status).toBe(401);
		expect(sent).toEqual([]);
	},
);

interface TerminalChat {
	notices: string[];
	/** Settles once this chat says another chat turned its bridge off. */
	closedElsewhere: Promise<void>;
	command(args: string): Promise<void>;
	close(): void;
}

/** One chat's `/bridge` command, as the terminal registers it. */
function terminalChat(): TerminalChat {
	const notices: string[] = [];
	const closedElsewhere = Promise.withResolvers<void>();
	const events = new Map<string, () => unknown>();
	let run: (args: string, ctx: unknown) => Promise<void> = async () => {};
	bridge({
		on: (name: string, handler: () => unknown) => void events.set(name, handler),
		registerCommand: (_name: string, command: { handler: typeof run }) => void (run = command.handler),
		sendUserMessage: async () => {},
	} as unknown as ExtensionAPI);
	const ctx = {
		agent: { kind: "main" },
		mode: "tui",
		hasUI: true,
		ui: {
			notify: (text: string) => {
				notices.push(text);
				if (text.includes("turned off outside this chat")) closedElsewhere.resolve();
			},
		},
	};
	return {
		notices,
		closedElsewhere: closedElsewhere.promise,
		command: args => run(args, ctx),
		close: () => void events.get("session_shutdown")?.(),
	};
}

/** A loopback address nothing listens on. */
function freeAddress(): string {
	const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
	const { port } = probe;
	probe.stop(true);
	return `127.0.0.1:${port}`;
}

/** Two chats that share one settings file in a temporary agent directory. */
async function withTwoChats(run: (first: TerminalChat, second: TerminalChat) => Promise<void>): Promise<void> {
	const previousDir = getAgentDir();
	const previousEnv = process.env.PI_CODING_AGENT_DIR;
	const dir = TempDir.createSync("bridge-shared-");
	setAgentDir(dir.path());
	const first = terminalChat();
	const second = terminalChat();
	try {
		await run(first, second);
	} finally {
		first.close();
		second.close();
		setAgentDir(previousDir);
		if (previousEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousEnv;
		dir.removeSync();
	}
}

/** What `/v1/models` answers at `address`; undefined when nothing listens there. */
async function models(address: string, bearer: string): Promise<number | undefined> {
	try {
		const headers = { authorization: `Bearer ${bearer}`, connection: "close" };
		return (await fetch(`http://${address}/v1/models`, { headers })).status;
	} catch {
		return undefined;
	}
}

test("a new token in one chat applies to the bridge another chat runs", () =>
	withTwoChats(async (first, second) => {
		const address = freeAddress();
		await first.command(`on ${address}`);
		const old = (await loadBridgeConfig()).token;
		expect(await models(address, old)).toBe(200);
		await second.command("token");
		const fresh = (await loadBridgeConfig()).token;
		expect(fresh).not.toBe(old);
		expect(await models(address, old)).toBe(401);
		expect(await models(address, fresh)).toBe(200);
	}));

test("off in one chat closes the bridge in another until it is turned on there again", () =>
	withTwoChats(async (first, second) => {
		const [address, other] = [freeAddress(), freeAddress()];
		await first.command(`on ${address}`);
		await second.command("off");
		await second.command(`on ${other}`); // at once: the first chat must not take this for its own on
		await first.closedElsewhere;
		const { token: valid } = await loadBridgeConfig();
		expect(await models(address, valid)).toBeUndefined();
		expect(await models(other, valid)).toBe(200);
		await first.command("");
		expect(first.notices.at(-1)).toStartWith("Bridge off");

		await first.command(`on ${address}`);
		expect(await models(address, valid)).toBe(200);
		expect(await models(other, valid)).toBe(200);
	}));

test("without a watcher, off in one chat still makes another chat's bridge refuse, also after a new on", () =>
	withTwoChats(async (first, second) => {
		const watch = spyOn(nodeFs, "watch").mockImplementation(() => {
			throw new Error("no watcher");
		});
		try {
			const [address, other] = [freeAddress(), freeAddress()];
			await first.command(`on ${address}`);
			const { token: valid } = await loadBridgeConfig();
			expect(await models(address, valid)).toBe(200);
			await second.command("off");
			expect(await models(address, valid)).toBe(401);
			await second.command(`on ${other}`);
			expect(await models(address, valid)).toBe(401);
			expect(await models(other, valid)).toBe(200);
		} finally {
			watch.mockRestore();
		}
	}));

test("an off that lands while another chat starts its bridge still closes it", () =>
	withTwoChats(async first => {
		const address = freeAddress();
		const original = nodeFs.watch;
		const watch = spyOn(nodeFs, "watch").mockImplementation(((...args: Parameters<typeof original>) => {
			// The last moment before the watcher can see a change.
			const config = JSON.parse(nodeFs.readFileSync(bridgeConfigPath(), "utf8"));
			nodeFs.writeFileSync(bridgeConfigPath(), JSON.stringify({ ...config, enabled: false, stopped: "elsewhere" }));
			void args;
			throw new Error("no watcher");
		}) as unknown as typeof original);
		try {
			await first.command(`on ${address}`);
			await first.closedElsewhere;
			expect(await models(address, (await loadBridgeConfig()).token)).toBeUndefined();
		} finally {
			watch.mockRestore();
		}
	}));

test("a settings file that another program replaces still closes the bridge on off", () =>
	withTwoChats(async (first, second) => {
		const address = freeAddress();
		await first.command(`on ${address}`);
		const file = bridgeConfigPath();
		await saveBridgeConfig(await loadBridgeConfig(), `${file}.new`);
		nodeFs.renameSync(`${file}.new`, file);
		await second.command("off");
		await first.closedElsewhere;
		expect(await models(address, (await loadBridgeConfig()).token)).toBeUndefined();
	}));

test("off also closes a bridge in another chat when the settings file is a symlink", () =>
	withTwoChats(async (first, second) => {
		const elsewhere = TempDir.createSync("bridge-linked-");
		try {
			const target = `${elsewhere.path()}/shared-bridge.json`;
			await saveBridgeConfig(await loadBridgeConfig(), target);
			nodeFs.symlinkSync(target, bridgeConfigPath());
			const address = freeAddress();
			await first.command(`on ${address}`);
			await second.command("off");
			await first.closedElsewhere;
			expect(await models(address, (await loadBridgeConfig()).token)).toBeUndefined();
		} finally {
			elsewhere.removeSync();
		}
	}));

test("without a watcher, the next command in a chat frees the port after an off elsewhere", () =>
	withTwoChats(async (first, second) => {
		const watch = spyOn(nodeFs, "watch").mockImplementation(() => {
			throw new Error("no watcher");
		});
		try {
			const address = freeAddress();
			await first.command(`on ${address}`);
			await second.command("off");
			await first.command("");
			expect(first.notices.at(-1)).toStartWith("Bridge off");
			expect(await models(address, (await loadBridgeConfig()).token)).toBeUndefined();
		} finally {
			watch.mockRestore();
		}
	}));

test("closing a chat stops watching the settings", () =>
	withTwoChats(async first => {
		const close = vi.fn();
		const watch = spyOn(nodeFs, "watch").mockReturnValue({ close, on: vi.fn() } as unknown as nodeFs.FSWatcher);
		try {
			await first.command(`on ${freeAddress()}`);
			expect(close).not.toHaveBeenCalled();
			first.close();
			expect(close).toHaveBeenCalledTimes(1);
		} finally {
			watch.mockRestore();
		}
	}));

test("a new name or token does not reopen or announce a bridge another chat turned off", () =>
	withTwoChats(async (first, second) => {
		const address = freeAddress();
		await first.command(`on ${address}`);
		const before = first.notices.length;
		await second.command("off");
		await first.command("name Foo");
		await first.command("token");
		expect(first.notices.slice(before).filter(text => text.startsWith("Bridge on"))).toEqual([]);
		expect(await models(address, (await loadBridgeConfig()).token)).toBeUndefined();
	}));

// In-memory sessions, scripted model streams, ephemeral loopback ports. No real bridge config, audio or provider.
const sessions = useSessionHarness();
function nativeBridge(
	session: AgentSession,
	interrupt: () => Promise<void> = () => session.abort({ reason: USER_INTERRUPT_LABEL }),
	pauseLoop: () => boolean = () => false,
) {
	const host = bindBridgeSession(session, () => true, interrupt, pauseLoop);
	return new BridgeServer({
		hostname: "127.0.0.1",
		port: 0,
		token: async () => token,
		name: "fixture",
		host,
		send: text => session.sendUserMessage(text, { deliverAs: "followUp" }),
	});
}
type Snapshot = { binding_id: string; name: string; activity: string; turn_id: string | null };
async function snapshot(s: BridgeServer): Promise<Snapshot> {
	const response = await fetch(`${s.url}v1/session`, { headers: auth });
	expect(response.status).toBe(200);
	return (await response.json()) as Snapshot;
}
function stopTurn(s: BridgeServer, body: unknown, headers = auth) {
	return fetch(`${s.url}v1/session/stop`, {
		method: "POST",
		headers: { ...headers, "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}
const words = (content: string) => [{ role: "user", content }];

test("bound transcript reaches its chat once; only public text leaves it", async () => {
	const { session } = sessions.create({
		mock: { handler: { content: [{ type: "thinking", thinking: "not for audio" }, "Public reply."] } },
	});
	const s = (server = nativeBridge(session));
	expect((await fetch(`${s.url}v1/session`)).status).toBe(401);
	const info = await snapshot(s);
	expect(info).toEqual({ binding_id: expect.any(String), name: "fixture", activity: "idle", turn_id: null });
	expect((await stopTurn(s, info, { authorization: "Bearer wrong" })).status).toBe(401);
	expect((await stopTurn(s, { binding_id: info.binding_id })).status).toBe(400);
	expect((await chat(s, { binding_id: null, messages: words("wrong") })).status).toBe(400);
	expect((await stopTurn(s, info)).status).toBe(200);
	const response = await chat(s, { binding_id: info.binding_id, stream: true, messages: words("yes") });
	expect(await streamed(response)).toEqual({ content: "Public reply.", done: true });
	expect(session.messages.filter(m => m.role === "user")).toHaveLength(1);
	expect(JSON.stringify(session.messages.filter(m => m.role === "user"))).toContain(`${BRIDGE_PREFIX}yes`);
});

test("delayed stop cannot interrupt a successor turn or a second chat", async () => {
	const firstStarted = Promise.withResolvers<void>();
	const releaseFirst = Promise.withResolvers<void>();
	const nextStarted = Promise.withResolvers<void>();
	const otherStarted = Promise.withResolvers<void>();
	const hold = (started: PromiseWithResolvers<void>) => () => {
		started.resolve();
		return { content: ["done"], delayMs: 60_000 };
	};
	const { session } = sessions.create({
		mock: {
			responses: [
				async () => {
					firstStarted.resolve();
					await releaseFirst.promise;
					return { content: ["done"] };
				},
				hold(nextStarted),
			],
		},
	});
	const other = sessions.create({ mock: { handler: hold(otherStarted) } }).session;
	const s = (server = nativeBridge(session));
	const t = nativeBridge(other);
	try {
		const otherTask = other.prompt("other chat");
		const first = session.prompt("first");
		await Promise.all([firstStarted.promise, otherStarted.promise]);
		const old = await snapshot(s);
		expect(old.activity).toBe("working");
		releaseFirst.resolve();
		await first;
		await session.waitForIdle();
		const next = session.prompt("second");
		await nextStarted.promise;
		const live = await snapshot(s);
		expect(live.turn_id).not.toBe(old.turn_id);
		expect(await (await stopTurn(s, old)).json()).toEqual({ outcome: "stale_turn" });
		expect(await (await stopTurn(s, { ...live, turn_id: null })).json()).toEqual({ outcome: "stale_turn" });
		expect((await stopTurn(t, live)).status).toBe(409);
		expect((await snapshot(s)).turn_id).toBe(live.turn_id);
		const otherTurn = await snapshot(t);
		expect(await (await stopTurn(s, live)).json()).toEqual({ outcome: "interrupt_requested" });
		await next;
		expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
		expect(await (await stopTurn(s, live)).json()).toEqual({ outcome: "no_active_turn" });
		expect((await snapshot(t)).turn_id).toBe(otherTurn.turn_id);
		await other.abort({ reason: USER_INTERRUPT_LABEL });
		await otherTask;
		expect(session.messages.filter(m => m.role === "user")).toHaveLength(2);
	} finally {
		releaseFirst.resolve();
		t.stop();
	}
});

test("a project move refuses bound input and stop instead of executing either on thaw", async () => {
	const started = Promise.withResolvers<void>();
	const { session } = sessions.create({
		mock: {
			handler: () => {
				started.resolve();
				return { content: ["done"], delayMs: 60_000 };
			},
		},
	});
	const s = (server = nativeBridge(session));
	const task = session.prompt("running");
	await started.promise;
	const live = await snapshot(s);
	session.holdProjectMoveInput();
	try {
		expect((await chat(s, { binding_id: live.binding_id, messages: words("not admitted") })).status).toBe(503);
		expect((await stopTurn(s, live)).status).toBe(503);
	} finally {
		session.releaseProjectMoveInput();
	}
	expect((await snapshot(s)).turn_id).toBe(live.turn_id);
	expect(session.getQueuedMessages().followUp).toEqual([]);
	await session.abort({ reason: USER_INTERRUPT_LABEL });
	await task;
	expect(JSON.stringify(session.messages)).not.toContain("not admitted");
});

test("switch during direct text preparation rejects the utterance without replay; unbound text still works", async () => {
	const { session, mock } = sessions.create();
	const s = (server = nativeBridge(session));
	const live = await snapshot(s);
	const send = session.sendBoundPrompt.bind(session);
	let switching: Promise<boolean> | undefined;
	session.sendBoundPrompt = (...args) => {
		const delivery = send(...args); // native normalization has already entered its first await
		switching = session.newSession();
		return delivery;
	};
	expect((await chat(s, { binding_id: live.binding_id, messages: words("not in either chat") })).status).toBe(503);
	expect(await switching).toBe(true);
	expect(mock.calls).toHaveLength(0);
	expect(session.getQueuedMessages().followUp).toEqual([]);
	expect(session.messages).toEqual([]);
	session.sendBoundPrompt = send;
	s.rebind();
	expect((await chat(s, { binding_id: live.binding_id, messages: words("stale") })).status).toBe(409);
	expect((await stopTurn(s, live)).status).toBe(409);
	const response = await chat(s, { messages: words("legacy text"), stream: true });
	expect(await streamed(response)).toEqual({ content: "Done", done: true });
	expect(mock.calls).toHaveLength(1);
});

test("busy speech never creates a withdrawable stream or follows a queued terminal message into a fork", async () => {
	const started = Promise.withResolvers<void>();
	const manager = SessionManager.create(sessions.dir.path(), sessions.dir.join("sessions"));
	const { session, mock } = sessions.create({
		sessionManager: manager,
		mock: {
			responses: [
				() => {
					started.resolve();
					return { content: ["working"], delayMs: 60_000 };
				},
			],
			handler: { content: ["continued"] },
		},
	});
	const s = (server = nativeBridge(session));
	const work = session.prompt("work");
	await started.promise;
	const live = await snapshot(s);
	for (let attempt = 0; attempt < 9; attempt++) {
		const refused = await chat(s, {
			binding_id: live.binding_id,
			messages: words("voice-only sentinel"),
			stream: true,
		});
		expect(refused.status).toBe(503);
		expect(await refused.json()).toMatchObject({ error: { code: "turn_busy" } });
	}
	await session.sendUserMessage("restore this", { deliverAs: "followUp" });
	expect(session.popLastQueuedMessage()?.text).toBe("restore this");
	expect(session.popLastQueuedMessage()).toBeUndefined();
	await session.sendUserMessage("typed held message", { deliverAs: "followUp" });
	expect(await (await stopTurn(s, live)).json()).toEqual({ outcome: "interrupt_requested" });
	await work;
	expect(await session.fork()).toBe(true);
	s.rebind();
	await session.prompt("continue in fork");
	await session.waitForIdle();
	expect(JSON.stringify(mock.calls.map(c => c.context.messages))).not.toContain("voice-only sentinel");
	expect(JSON.stringify(session.messages)).not.toContain("voice-only sentinel");
});

test("native user-attributed custom input ends the voice reply and makes its stop stale in the same loop", async () => {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const { session } = sessions.create({
		mock: {
			handler: async () => {
				started.resolve();
				await release.promise;
				return { content: ["other writer's answer"] };
			},
		},
	});
	const s = (server = nativeBridge(session));
	const attached = await snapshot(s);
	try {
		const response = await chat(s, { binding_id: attached.binding_id, messages: words("voice"), stream: true });
		await started.promise;
		const live = await snapshot(s);
		session.agent.emitExternalEvent({
			type: "message_start",
			message: {
				role: "custom",
				customType: "collab-prompt",
				content: "typed by a peer",
				attribution: "user",
				display: true,
				timestamp: Date.now(),
			},
		});
		expect(await streamed(response)).toEqual({ content: "", done: true });
		expect((await snapshot(s)).turn_id).not.toBe(live.turn_id);
		expect(await (await stopTurn(s, live)).json()).toEqual({ outcome: "stale_turn" });
	} finally {
		release.resolve();
	}
	await session.waitForIdle();
});

test("an old stream ends incomplete and an old binding stays invalid after restarting the same chat", async () => {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const { session, mock } = sessions.create({
		mock: {
			handler: async () => {
				started.resolve();
				await release.promise;
				return { content: ["never sent to the detached client"] };
			},
		},
	});
	const s = (server = nativeBridge(session));
	const live = await snapshot(s);
	const body = { binding_id: live.binding_id, messages: words("one utterance"), stream: true };
	try {
		const response = await chat(s, body);
		await started.promise;
		s.rebind();
		expect(await streamed(response)).toEqual({ content: "", done: false });
		expect((await snapshot(s)).binding_id).not.toBe(live.binding_id);
		s.stop();
		const reopened = (server = nativeBridge(session));
		expect((await chat(reopened, body)).status).toBe(409);
		expect((await stopTurn(reopened, live)).status).toBe(409);
	} finally {
		release.resolve();
	}
	await session.waitForIdle();
	expect(mock.calls).toHaveLength(1);
});

test("stop ends a turn that waits to retry, under the turn ID it had before the failure", async () => {
	const started = Promise.withResolvers<void>();
	const fail = Promise.withResolvers<void>();
	const { session, mock } = sessions.create({
		defaultRole: true,
		settings: {
			"compaction.enabled": false,
			"retry.enabled": true,
			"retry.baseDelayMs": 30_000,
			"retry.maxDelayMs": 60_000,
			"retry.maxRetries": 1,
			"retry.modelFallback": false,
		},
		mock: {
			responses: [
				async () => {
					started.resolve();
					await fail.promise;
					return { throw: "503 service unavailable: overloaded" };
				},
				{ content: ["retried anyway"] },
			],
		},
	});
	const s = (server = nativeBridge(session));
	const waiting = Promise.withResolvers<void>();
	session.subscribe(event => {
		if (event.type === "auto_retry_start") waiting.resolve();
	});
	const work = session.prompt("work");
	await started.promise;
	const before = await snapshot(s);
	fail.resolve();
	await waiting.promise;
	await session.agent.waitForIdle(); // the failed request has ended; only the retry wait is left
	expect(await snapshot(s)).toEqual(before);
	expect(await (await stopTurn(s, before)).json()).toEqual({ outcome: "interrupt_requested" });
	await work;
	await session.waitForIdle();
	expect(mock.calls).toHaveLength(1);
	expect(await snapshot(s)).toMatchObject({ activity: "idle", turn_id: null });
});

test("stop during preparation keeps the message from ever running", async () => {
	const { session, mock } = sessions.create();
	const s = (server = nativeBridge(session));
	const preparing = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const key = spyOn(sessions.registry, "getApiKey").mockImplementation(async () => {
		preparing.resolve();
		await release.promise;
		return "test-key";
	});
	try {
		const { binding_id } = await snapshot(s);
		const response = chat(s, { binding_id, stream: true, messages: words("never mind") });
		await preparing.promise;
		const live = await snapshot(s);
		expect(live.activity).toBe("working");
		expect(await (await stopTurn(s, live)).json()).toEqual({ outcome: "interrupt_requested" });
		release.resolve();
		expect(await streamed(await response)).toEqual({ content: "", done: true });
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(0);
	} finally {
		release.resolve();
		key.mockRestore();
	}
});

test("a background job alone neither blocks bound speech nor counts as a turn", async () => {
	const jobs = new AsyncJobManager({});
	const job = Promise.withResolvers<string>();
	const { session } = sessions.create({
		agentId: "Main",
		agentRegistry: new AgentRegistry(),
		asyncJobManager: jobs,
	});
	const s = (server = nativeBridge(session));
	jobs.register("bash", "long build", () => job.promise, { ownerId: "Main" });
	try {
		await session.prompt("start the build");
		await session.waitForIdle();
		expect(session.isRunActive).toBe(true);
		const info = await snapshot(s);
		expect(info).toMatchObject({ activity: "idle", turn_id: null });
		const response = await chat(s, { binding_id: info.binding_id, stream: true, messages: words("status?") });
		expect(await streamed(response)).toEqual({ content: "Done", done: true });
	} finally {
		job.resolve("built");
	}
});

test("a bound message refused late leaves the plan and hidden context for the next prompt", async () => {
	const { session, mock } = sessions.create();
	const planUrl = "local://approved-plan.md";
	writeLocalUrl(session.sessionManager, planUrl, "# Approved Plan\n\nPLAN-MARKER\n");
	session.setPlanReferencePath(planUrl);
	const s = (server = nativeBridge(session));
	const { binding_id } = await snapshot(s);
	const key = spyOn(sessions.registry, "getApiKey").mockImplementation(async () => {
		key.mockRestore();
		// Sent while a prompt is in flight, it waits for the next turn instead of joining the transcript.
		await session.sendCustomMessage(
			{ customType: "fixture", content: "HIDDEN-CONTEXT", display: false },
			{ deliverAs: "nextTurn" },
		);
		session.agent.followUp({ role: "user", content: "typed meanwhile", timestamp: Date.now() });
		return "test-key";
	});
	const refused = await chat(s, { binding_id, stream: true, messages: words("too late") });
	expect(refused.status).toBe(503);
	expect(await refused.json()).toMatchObject({ error: { code: "turn_busy" } });
	await session.waitForIdle();
	await session.prompt("go on");
	await session.waitForIdle();
	const request = JSON.stringify(mock.calls.at(-1)!.context.messages);
	expect(request).toContain("PLAN-MARKER");
	expect(request).toContain("HIDDEN-CONTEXT");
	expect(request).not.toContain("too late");
});

test("stop returns queued input to the editor and pauses the loop, so nothing starts after it", async () => {
	const started = Promise.withResolvers<void>();
	const { session, mock } = sessions.create({
		mock: {
			responses: [
				() => {
					started.resolve();
					return { content: ["working"], delayMs: 60_000 };
				},
			],
			handler: { content: ["ran after stop"] },
		},
	});
	const composer = new Composer();
	const pauseLoop = vi.fn();
	const controller = new InputController({
		composer,
		session,
		viewSession: session,
		compactionQueuedMessages: [],
		loopModeEnabled: true,
		pauseLoop,
		cancelPendingSubmission: () => false,
		updatePendingMessagesDisplay: vi.fn(),
		locallySubmittedUserSignatures: new Set<string>(),
	} as unknown as InteractiveModeContext);
	const s = (server = nativeBridge(session, () => controller.stopTurn()));
	const work = session.prompt("work");
	await started.promise;
	await session.sendUserMessage("and then this", { deliverAs: "steer" });
	expect(await (await stopTurn(s, await snapshot(s))).json()).toEqual({ outcome: "interrupt_requested" });
	await work;
	await session.waitForIdle();
	expect(mock.calls).toHaveLength(1);
	expect(composer.expandedText()).toBe("and then this");
	expect(pauseLoop).toHaveBeenCalledTimes(1);
});

test("a stop meant for a message that failed in setup leaves the next turn alone", async () => {
	const started = Promise.withResolvers<void>();
	const { session } = sessions.create({
		mock: {
			handler: () => {
				started.resolve();
				return { content: ["done"], delayMs: 60_000 };
			},
		},
	});
	const s = (server = nativeBridge(session));
	const preparing = Promise.withResolvers<void>();
	const fail = Promise.withResolvers<void>();
	const key = spyOn(sessions.registry, "getApiKey").mockImplementation(async () => {
		preparing.resolve();
		await fail.promise;
		throw new Error("no key");
	});
	const failing = session.prompt("never starts");
	await preparing.promise;
	const old = await snapshot(s);
	expect(old.activity).toBe("working");
	fail.resolve();
	await expect(failing).rejects.toThrow("no key");
	key.mockRestore();
	const next = session.prompt("next"); // no status read while idle in between
	await started.promise;
	expect(await (await stopTurn(s, old)).json()).toEqual({ outcome: "stale_turn" });
	expect(await (await stopTurn(s, await snapshot(s))).json()).toEqual({ outcome: "interrupt_requested" });
	await next;
});

test("a turn first seen during setup after a chat switch can still be stopped", async () => {
	const running = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
	let calls = 0;
	const { session } = sessions.create({
		mock: {
			handler: () => {
				running[calls++]?.resolve();
				return { content: ["done"], delayMs: 60_000 };
			},
		},
	});
	const s = (server = nativeBridge(session));
	const first = session.prompt("before the switch");
	await running[0]!.promise;
	expect(await session.newSession()).toBe(true);
	s.rebind();
	await first;
	const preparing = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const key = spyOn(sessions.registry, "getApiKey").mockImplementation(async () => {
		preparing.resolve();
		await release.promise;
		return "test-key";
	});
	const second = session.prompt("after the switch");
	await preparing.promise;
	const live = await snapshot(s);
	release.resolve();
	await running[1]!.promise;
	key.mockRestore();
	expect(await (await stopTurn(s, live)).json()).toEqual({ outcome: "interrupt_requested" });
	await second;
});

test("after a cancelled chat switch, an old stop leaves a message steered into the turn alone", async () => {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const { session } = sessions.create({
		mock: {
			handler: async () => {
				started.resolve();
				await release.promise;
				return { content: ["done"] };
			},
		},
	});
	const s = (server = nativeBridge(session));
	const opened = Promise.withResolvers<void>();
	session.subscribe(event => {
		if (event.type === "message_start" && event.message.role === "user") opened.resolve();
	});
	const work = session.prompt("work");
	await Promise.all([started.promise, opened.promise]); // the bridge has seen the turn's first message
	s.rebind(); // the switch was announced, and the same turn goes on
	const old = await snapshot(s);
	session.agent.emitExternalEvent({ type: "message_start", message: user("steered in") });
	expect(await (await stopTurn(s, old)).json()).toEqual({ outcome: "stale_turn" });
	release.resolve();
	await work;
});

test.each(["custom message", "follow-up"])(
	"a turn that a command starts with a %s keeps its ID when the command returns",
	async kind => {
		const started = Promise.withResolvers<void>();
		const manager = SessionManager.inMemory(sessions.dir.path());
		let turn: Promise<unknown> | undefined;
		let seen: Snapshot | undefined;
		const extensionRunner = await sessions.extensions(api => {
			api.registerCommand("deploy", {
				handler: async () => {
					turn =
						kind === "follow-up"
							? session.sendUserMessage("deploy it", { deliverAs: "followUp" })
							: session.sendCustomMessage(
									{ customType: "deploy", content: "deploy it", display: false },
									{ triggerTurn: true },
								);
					await started.promise;
					seen = await snapshot(s);
				},
			});
		}, manager);
		const { session } = sessions.create({
			sessionManager: manager,
			extensionRunner,
			mock: {
				handler: () => {
					started.resolve();
					return { content: ["deploying"], delayMs: 60_000 };
				},
			},
		});
		const s = (server = nativeBridge(session));
		await session.prompt("/deploy");
		expect(seen?.activity).toBe("working");
		expect(await (await stopTurn(s, seen)).json()).toEqual({ outcome: "interrupt_requested" });
		await turn;
	},
);

test("stop between loop rounds pauses the loop", async () => {
	const { session } = sessions.create();
	let waiting = true;
	const pauseLoop = vi.fn(() => {
		const paused = waiting;
		waiting = false;
		return paused;
	});
	const s = (server = nativeBridge(session, undefined, pauseLoop));
	const idle = await snapshot(s);
	expect(idle.activity).toBe("idle");
	expect(await (await stopTurn(s, idle)).json()).toEqual({ outcome: "interrupt_requested" });
	expect(await (await stopTurn(s, idle)).json()).toEqual({ outcome: "no_active_turn" });
});

test("stop keeps the main chat's queued input out of a viewed subagent's editor", async () => {
	const started = Promise.withResolvers<void>();
	const { session } = sessions.create({
		mock: {
			handler: () => {
				started.resolve();
				return { content: ["working"], delayMs: 60_000 };
			},
		},
	});
	const composer = new Composer({ text: "for the subagent" });
	const ctx = {
		composer,
		session,
		focusedAgentId: "Worker" as string | undefined,
		compactionQueuedMessages: [],
		loopModeEnabled: false,
		cancelPendingSubmission: () => false,
		updatePendingMessagesDisplay: vi.fn(),
		showStatus: vi.fn(),
		locallySubmittedUserSignatures: new Set<string>(),
	};
	const controller = new InputController(ctx as unknown as InteractiveModeContext);
	const s = (server = nativeBridge(session, () => controller.stopTurn()));
	const work = session.prompt("work");
	await started.promise;
	await session.sendUserMessage("for the main chat", { deliverAs: "steer" });
	expect(await (await stopTurn(s, await snapshot(s))).json()).toEqual({ outcome: "interrupt_requested" });
	await work;
	expect(composer.expandedText()).toBe("for the subagent");

	composer.setText("");
	ctx.focusedAgentId = undefined;
	controller.restoreHeldInput();
	expect(composer.expandedText()).toBe("for the main chat");
	controller.restoreHeldInput(); // handed back once
	expect(composer.expandedText()).toBe("for the main chat");
});

// Waits out the real settle limit once: the answer crosses a real HTTP request, which fake timers cannot drive.
test("stop answers before the client gives up although a tool ignores it", async () => {
	const running = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const { session } = sessions.create({
		tools: [
			stubTool("stubborn", async () => {
				running.resolve();
				await release.promise;
				return { content: [{ type: "text", text: "late" }] };
			}),
		],
		mock: { handler: { content: [{ type: "toolCall", id: "t1", name: "stubborn", arguments: {} }] } },
	});
	const s = (server = nativeBridge(session));
	const work = session.prompt("use the tool");
	try {
		await running.promise;
		const live = await snapshot(s);
		const asked = performance.now();
		expect(await (await stopTurn(s, live)).json()).toEqual({ outcome: "interrupt_requested" });
		expect(performance.now() - asked).toBeLessThan(4_000);
	} finally {
		release.resolve();
	}
	await work;
});

test("parses listen addresses", () => {
	expect(parseListen("0.0.0.0:8765")).toEqual({ hostname: "0.0.0.0", port: 8765 });
	expect(parseListen("[::]:9000")).toEqual({ hostname: "::", port: 9000 });
	expect(parseListen("8765")).toBeUndefined();
	expect(parseListen("host:70000")).toBeUndefined();
});
