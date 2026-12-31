import { afterEach, expect, test } from "bun:test";
import type { AgentMessage } from "@thesiclab/trailcam-agent-core";
import { bindBridgeSession, BRIDGE_PREFIX, BridgeServer, parseListen } from "../../src/trailcam/bridge";
import type { AgentSession } from "../../src/session/agent-session";
import { SessionManager } from "../../src/session/session-manager";
import { USER_INTERRUPT_LABEL } from "../../src/session/messages";
import { useSessionHarness } from "../helpers/agent-session-9";

const token = "secret-token";
let server: BridgeServer | undefined;
const sent: string[] = [];

afterEach(() => {
	server?.stop();
	server = undefined;
	sent.length = 0;
});

function open(send: (text: string) => Promise<void> = async text => void sent.push(text)): BridgeServer {
	server = new BridgeServer({ hostname: "127.0.0.1", port: 0, token, name: "Mabus", send });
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

// In-memory sessions, scripted model streams, ephemeral loopback ports. No real bridge config, audio or provider.
const sessions = useSessionHarness();
function nativeBridge(session: AgentSession) {
	const host = bindBridgeSession(
		session,
		() => true,
		() => session.abort({ reason: USER_INTERRUPT_LABEL }),
	);
	return new BridgeServer({
		hostname: "127.0.0.1",
		port: 0,
		token,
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

test("parses listen addresses", () => {
	expect(parseListen("0.0.0.0:8765")).toEqual({ hostname: "0.0.0.0", port: 8765 });
	expect(parseListen("[::]:9000")).toEqual({ hostname: "::", port: 9000 });
	expect(parseListen("8765")).toBeUndefined();
	expect(parseListen("host:70000")).toBeUndefined();
});
