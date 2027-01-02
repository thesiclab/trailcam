import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ExtensionUIContext } from "@thesiclab/trailcam-coding-agent";
import { withTimeout } from "@thesiclab/trailcam-utils";
import { createNoOpUIContext } from "../../src/extensibility/extensions/noop-ui-context";
import type { AgentSession } from "../../src/session/agent-session";
import { SessionManager } from "../../src/session/session-manager";
import { bindBridgeSession, BridgeServer } from "../../src/trailcam/bridge";
import { voice } from "../../src/trailcam/voice";
import { useSessionHarness } from "../helpers/agent-session-9";

// A fake `trailcam-voice` driven over a loopback socket: no audio, no models, no real settings.
const addon = `#!${process.execPath}
const control = new WebSocket(await Bun.file(import.meta.dir + "/control").text());
const report = message => control.send(JSON.stringify({ pid: process.pid, ...message }));
const opened = Promise.withResolvers();
control.onopen = opened.resolve;
await opened.promise;
let stubborn = false;
control.onmessage = ({ data }) => {
	const order = JSON.parse(data);
	if (order.print !== undefined) process.stdout.write(order.print + "\\n");
	if (order.stubborn) {
		stubborn = true;
		process.on("SIGTERM", () => report({ type: "sigterm" }));
		report({ type: "stubborn" });
	}
	if (order.exit !== undefined) process.exit(order.exit);
};
report({ type: "run", argv: process.argv.slice(2), env: process.env });
if (process.argv[2] === "forget") {
	control.onclose = () => process.exit(0);
	if (!(await Bun.file(import.meta.dir + "/hold-forget").exists())) control.close();
} else {
	for await (const line of console) if (line) report({ type: "stdin", line: JSON.parse(line) });
	report({ type: "eof" });
	if (!stubborn) {
		control.onclose = () => process.exit(0);
		control.close();
	}
}
`;

type Report = {
	pid: number;
	type: string;
	argv?: string[];
	env?: Record<string, string>;
	line?: Record<string, string>;
};
type Shown = { status?: string | null; notice?: string; level?: string; select?: string[] };

/** Everything seen so far, and a wait for the next entry that matches. */
function journal<T>() {
	const seen: T[] = [];
	let changed = Promise.withResolvers<void>();
	let read = 0;
	return {
		seen,
		/** Wait only for entries still to come. */
		skip() {
			read = seen.length;
		},
		add(entry: T) {
			seen.push(entry);
			changed.resolve();
			changed = Promise.withResolvers<void>();
		},
		next(match: (entry: T) => boolean, label: string): Promise<T> {
			const find = async (): Promise<T> => {
				for (;;) {
					while (read < seen.length) {
						const entry = seen[read++]!;
						if (match(entry)) return entry;
					}
					await changed.promise;
				}
			};
			return withTimeout(find(), 4_000, `Never saw ${label}: ${JSON.stringify(seen)}`);
		},
	};
}

const sessions = useSessionHarness();

interface SetupOptions {
	installed?: boolean;
	graceMs?: number;
	reply?: () => string | Promise<string>;
	/** `forget` runs until the test orders it to exit. */
	holdForget?: boolean;
	/** Another extension's answer to an announced chat switch. */
	beforeSwitch?: () => Promise<{ cancel: boolean }>;
}

async function setup(options: SetupOptions = {}) {
	const { reply = () => "Spoken reply.", beforeSwitch } = options;
	const bin = sessions.dir.join("bin");
	const reports = journal<Report>();
	const shown = journal<Shown>();
	let socket: Bun.ServerWebSocket<undefined> | undefined;
	const control = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (request, server) => (server.upgrade(request) ? undefined : new Response(null, { status: 400 })),
		websocket: {
			open: ws => void (socket = ws),
			message: (_, data) => reports.add(JSON.parse(String(data)) as Report),
		},
	});
	sessions.defer(() => control.stop(true));
	await fs.mkdir(bin, { recursive: true });
	if (options.installed !== false) {
		await Bun.write(path.join(bin, "control"), `ws://127.0.0.1:${control.port}`);
		await Bun.write(path.join(bin, "trailcam-voice"), addon);
		await fs.chmod(path.join(bin, "trailcam-voice"), 0o755);
		if (options.holdForget) await Bun.write(path.join(bin, "hold-forget"), "");
	}

	const picks: PromiseWithResolvers<string | undefined>[] = [];
	const ui: ExtensionUIContext = Object.assign(
		createNoOpUIContext(() => false),
		{
			setStatus: (_key: string, text: string | undefined) => shown.add({ status: text ?? null }),
			notify: (notice: string, level?: string) => shown.add({ notice, level }),
			select: (_title: string, items: unknown[], dialog?: { signal?: AbortSignal }) => {
				const pick = Promise.withResolvers<string | undefined>();
				dialog?.signal?.addEventListener("abort", () => pick.resolve(undefined));
				picks.push(pick);
				shown.add({ select: items as string[] });
				return pick.promise;
			},
		},
	);
	const sessionManager = SessionManager.create(sessions.dir.path(), sessions.dir.join("sessions"));
	const runner = await sessions.extensions(pi => {
		if (beforeSwitch) pi.on("session_before_switch", beforeSwitch);
		voice(pi, {
			graceMs: options.graceMs,
			env: () => ({
				HOME: sessions.dir.path(),
				PATH: bin,
				LC_ALL: "C.UTF-8",
				XDG_RUNTIME_DIR: sessions.dir.path(),
				PULSE_SERVER: "unix:/nowhere",
				ANTHROPIC_API_KEY: "provider-key",
				ELEVENLABS_API_KEY: "speech-key",
			}),
		});
	}, sessionManager);
	const { session } = sessions.create({
		sessionManager,
		extensionRunner: runner,
		mock: { handler: async () => ({ content: [await reply()] }) },
	});
	runner.initialize(
		{
			sendMessage: () => {},
			sendUserMessage: async () => {},
			appendEntry: () => {},
			setLabel: () => {},
			getActiveTools: () => [],
			getAllTools: () => [],
			setActiveTools: async () => {},
			getCommands: () => [],
			setModel: async () => false,
			getThinkingLevel: () => undefined,
			setThinkingLevel: () => {},
			getSessionName: () => undefined,
			setSessionName: async () => {},
		},
		{
			getModel: () => undefined,
			isIdle: () => true,
			abort: () => {},
			hasPendingMessages: () => false,
			shutdown: () => {},
			getContextUsage: () => undefined,
			compact: async () => {},
			getSystemPrompt: () => [],
			getSkills: () => [],
			setSkillHidden: async () => {},
		},
		undefined,
		ui,
		"tui",
	);
	const host = bindBridgeSession(
		session,
		() => true,
		() => session.abort(),
		() => false,
	);
	const type = (args = "") => runner.getCommand("voice")!.handler(args, runner.createCommandContext());
	sessions.defer(() => type("off"));
	return {
		session,
		runner,
		host,
		reports,
		shown,
		picks,
		type,
		order: (order: object) => socket!.send(JSON.stringify(order)),
		print: (message: object) => socket!.send(JSON.stringify({ print: JSON.stringify(message) })),
		status: (text: string | null) => shown.next(entry => entry.status === text, `status ${text}`),
		notice: (part: string) => shown.next(entry => !!entry.notice?.includes(part), `notice ${part}`),
		async started() {
			const { line } = await reports.next(entry => entry.line?.type === "start", "the start line");
			return line as { bridge: string; token: string; binding_id: string };
		},
		runs: (command: string) => reports.seen.filter(entry => entry.argv?.[0] === command),
		forgetting: () => reports.next(entry => entry.argv?.[0] === "forget", "the forget command"),
		lastStatus: () => shown.seen.findLast(entry => entry.status !== undefined)?.status,
	};
}

function say(start: { bridge: string; token: string; binding_id: string }, content: string) {
	return fetch(`${start.bridge}/chat/completions`, {
		method: "POST",
		headers: { authorization: `Bearer ${start.token}` },
		body: JSON.stringify({ binding_id: start.binding_id, messages: [{ role: "user", content }] }),
	});
}
async function answer(response: Response): Promise<string> {
	expect(response.status).toBe(200);
	const body = (await response.json()) as { choices: { message: { content: string } }[] };
	return body.choices[0]!.message.content;
}
const alive = (pid: number) => {
	try {
		return process.kill(pid, 0);
	} catch {
		return false;
	}
};

test("/voice attaches to this chat, carries a spoken message, and a second /voice ends it", async () => {
	const v = await setup();
	await v.type();
	const start = await v.started();
	expect(await answer(await say(start, "hello from the headset"))).toBe("Spoken reply.");
	expect(JSON.stringify(v.session.messages)).toContain("hello from the headset");

	v.print({ type: "state", state: "listening", device: "Test Headset" });
	await v.status("Listening · Test Headset");
	v.print({ type: "state", state: "speaking", device: "Test Headset" });
	await v.status("Speaking · Test Headset");
	v.print({ type: "state", state: "muted", device: null });
	await v.status("Voice muted");

	await v.type();
	await v.reports.next(entry => entry.type === "eof", "the closed input");
	expect(v.shown.seen.slice(-2)).toEqual([{ status: null }, { notice: "Voice off.", level: "info" }]);
	expect(alive(v.reports.seen[0]!.pid)).toBe(false);
	await expect(say(start, "too late")).rejects.toThrow();

	const [run] = v.runs("run");
	expect(run!.argv).toEqual(["run"]);
	expect(run!.env).toMatchObject({ LC_ALL: "C.UTF-8", PULSE_SERVER: "unix:/nowhere" });
	expect(JSON.stringify(run!.env)).not.toMatch(/provider-key|speech-key/);
	expect(JSON.stringify([v.runs("run"), v.shown.seen])).not.toContain(start.token);
});

test("text from the add-on cannot draw on the terminal or flood it; unknown lines are ignored", async () => {
	const v = await setup();
	await v.type();
	await v.started();
	v.order({ print: "not json" });
	v.print({ type: "later", text: "unknown" });
	v.print({ type: "state", state: "listening", device: `\x1b]0;title\x07Head\nset\x1b[2J${"x".repeat(500)}` });
	const { status } = await v.shown.next(entry => !!entry.status?.startsWith("Listening"), "the status");
	expect(status).toStartWith("Listening · Head set");
	expect(status!.length).toBeLessThan(80);
	v.print({ type: "notice", level: "warning", text: `Chat busy.\r\n\x1b[31m${"y".repeat(5_000)}` });
	const { notice, level } = await v.notice("Chat busy.");
	expect(level).toBe("warning");
	expect(notice).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
	expect(notice!.length).toBeLessThan(400);
});

test("the chosen headset goes back by its id; cancelling the choice turns voice off", async () => {
	const v = await setup();
	const choose = {
		type: "choose",
		devices: [
			{ id: "usb-1", label: "Headset" },
			{ id: "usb-2", label: "Headset" },
		],
	};
	await v.type();
	await v.started();
	v.print(choose);
	const { select } = await v.shown.next(entry => !!entry.select, "the dialog");
	expect(new Set(select).size).toBe(2);
	v.picks[0]!.resolve(select![1]);
	const { line } = await v.reports.next(entry => entry.line?.type === "device", "the choice");
	expect(line).toEqual({ type: "device", id: "usb-2" });

	await v.type("device");
	expect(v.runs("forget")).toHaveLength(1);
	await v.started();
	v.print(choose);
	await v.shown.next(entry => !!entry.select, "the second dialog");
	v.picks[1]!.resolve(undefined);
	await v.notice("no headset chosen");
	expect(v.shown.seen.at(-2)).toEqual({ status: null });
	expect(v.runs("run")).toHaveLength(2);
});

test("without the add-on, /voice says how to get it and starts nothing", async () => {
	const v = await setup({ installed: false });
	await v.type();
	expect(v.shown.seen).toEqual([{ notice: expect.stringContaining("pipx install"), level: "warning" }]);
});

test("a crash or a fatal message clears the status, says so, and /voice starts again", async () => {
	const v = await setup();
	await v.type();
	await v.started();
	v.order({ exit: 3 });
	await v.status(null);
	await v.notice("the add-on stopped");

	await v.type();
	await v.started();
	v.print({ type: "fatal", text: "Run trailcam-voice setup first." });
	await v.status(null);
	expect(await v.notice("Run trailcam-voice setup first.")).toMatchObject({ level: "error" });
	expect(v.runs("run")).toHaveLength(2);
});

test("an add-on that ignores the closed input and SIGTERM is killed", async () => {
	const v = await setup({ graceMs: 50 });
	await v.type();
	await v.started();
	v.order({ stubborn: true });
	const { pid } = await v.reports.next(entry => entry.type === "stubborn", "the stubborn add-on");
	await v.type("off");
	expect(v.reports.seen.map(entry => entry.type)).toContain("sigterm");
	expect(alive(pid)).toBe(false);
});

test("typing /voice quickly never runs two add-ons", async () => {
	const v = await setup();
	await Promise.all([v.type(), v.type()]);
	expect(v.shown.seen.at(-1)).toMatchObject({ notice: "Voice off." });
	v.reports.skip();
	// Off, then on and on again while the first one is still quitting.
	await v.type();
	const first = await v.started();
	await Promise.all([v.type(), v.type(), v.type("on")]);
	const second = await v.started();
	await expect(say(first, "old")).rejects.toThrow();
	expect(await answer(await say(second, "new"))).toBe("Spoken reply.");
	const pids = new Set(v.runs("run").map(entry => entry.pid));
	expect([...pids].filter(alive)).toHaveLength(1);
});

test("/voice on while the headset is being forgotten: a failure leaves voice off, as the notice says", async () => {
	const v = await setup({ holdForget: true });
	await v.type();
	await v.started();
	const device = v.type("device");
	await v.forgetting();
	const on = v.type("on");
	v.order({ exit: 1 });
	await Promise.all([device, on]);
	await v.notice("could not clear the saved headset");
	expect(v.lastStatus()).toBeNull();
	expect(v.runs("run").filter(entry => alive(entry.pid))).toEqual([]);
});

test("/voice on while the headset is being forgotten: nothing starts with the old headset", async () => {
	const v = await setup({ holdForget: true });
	await v.type();
	await v.started();
	const device = v.type("device");
	await v.forgetting();
	const on = v.type("on");
	expect(v.lastStatus()).toBeNull();
	v.order({ exit: 0 });
	await Promise.all([device, on]);
	await v.started();
	expect(v.runs("run").filter(entry => alive(entry.pid))).toHaveLength(1);
	expect(v.runs("run")).toHaveLength(2);
});

test("/voice off, or a changed chat, while the headset is being forgotten: says off and starts nothing", async () => {
	const v = await setup({ holdForget: true });
	let device = v.type("device");
	await v.forgetting();
	await v.type("off"); // answers while the headset is still being forgotten
	expect(v.shown.seen.at(-1)).toMatchObject({ notice: "Voice off." });
	v.order({ exit: 0 });
	await device;

	device = v.type("device");
	await v.forgetting();
	await v.session.newSession();
	await v.notice("the chat changed");
	v.order({ exit: 0 });
	await device;
	expect(v.shown.seen.filter(entry => entry.status)).toEqual([]);
});

for (const interruption of ["a project move", "a cancelled chat switch"]) {
	test(`${interruption} during a reply turns voice off and says so`, async () => {
		const thinking = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const answered = Promise.withResolvers<void>();
		const speakThrough = () => {
			release.resolve();
			return answered.promise;
		};
		const v = await setup({
			reply: async () => {
				thinking.resolve();
				await release.promise;
				return "Spoken reply.";
			},
			beforeSwitch: async () => {
				await speakThrough();
				return { cancel: true };
			},
		});
		await v.type();
		const start = await v.started();
		void say(start, "before").then(
			() => answered.resolve(),
			() => answered.resolve(),
		);
		await thinking.promise;
		if (interruption === "a project move") {
			v.session.holdProjectMoveInput();
			await speakThrough();
			v.session.releaseProjectMoveInput();
		} else expect(await v.session.newSession()).toBe(false);
		await v.notice("Voice off");
		expect(v.lastStatus()).toBeNull();
		expect(v.runs("run").filter(entry => alive(entry.pid))).toEqual([]);

		await v.session.waitForIdle();
		await v.type();
		expect(await answer(await say(await v.started(), "again"))).toBe("Spoken reply.");
	});
}

for (const [name, change] of [
	["a new chat", s => s.newSession()],
	["a cleared chat", s => s.resetSessionContext()],
	["a fork", s => s.fork()],
	["a branch", s => s.branch(firstMessage(s))],
	["a move in the tree", s => s.navigateTree(firstMessage(s))],
] as [string, (session: AgentSession) => Promise<unknown>][]) {
	test(`${name} turns voice off and hears nothing more`, async () => {
		const v = await setup();
		await v.type();
		const start = await v.started();
		await answer(await say(start, "before"));
		await v.session.waitForIdle();
		await change(v.session);
		await v.notice("the chat changed");
		expect(v.shown.seen.at(-2)).toEqual({ status: null });
		await expect(say(start, "after")).rejects.toThrow();
		expect(JSON.stringify(v.session.messages)).not.toContain("after");
	});
}

function firstMessage(session: AgentSession): string {
	return session.sessionManager.getBranch().find(entry => entry.type === "message")!.id;
}

test("session shutdown ends the add-on without a notice", async () => {
	const v = await setup();
	await v.type();
	await v.started();
	await v.runner.emit({ type: "session_shutdown" });
	expect(alive(v.reports.seen[0]!.pid)).toBe(false);
	expect(v.shown.seen.filter(entry => entry.notice)).toEqual([]);
});

test("a running /bridge keeps its own messages and outlives voice", async () => {
	let replies = 0;
	const v = await setup({ reply: () => `reply ${++replies}` });
	const received = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const bridge = new BridgeServer({
		hostname: "127.0.0.1",
		port: 0,
		token: async () => "open-webui",
		name: "fixture",
		host: v.host,
		send: async text => {
			received.resolve();
			await release.promise;
			await v.session.sendUserMessage(text, { deliverAs: "followUp" });
		},
	});
	sessions.defer(() => bridge.stop());
	const ask = (content: string) =>
		fetch(`${bridge.url}v1/chat/completions`, {
			method: "POST",
			headers: { authorization: "Bearer open-webui" },
			body: JSON.stringify({ messages: [{ role: "user", content }] }),
		});
	await v.type();
	const start = await v.started();
	const phone = ask("from the phone");
	await received.promise;
	// Speech overtakes the phone's message; its reply must not go to the phone.
	expect(await answer(await say(start, "from the headset"))).toBe("reply 1");
	await v.session.waitForIdle();
	release.resolve();
	expect(await answer(await phone)).toBe("reply 2");
	await v.session.waitForIdle();
	await v.type("off");
	expect(await answer(await ask("still here"))).toBe("reply 3");
});
