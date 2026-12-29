import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext, RegisteredCommand } from "@thesiclab/trailcam-coding-agent";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "../../src/task/session-observer-registry";
import { signalLearningFailed, signalNeedsYou } from "../../src/trailcam/needs-you";
import {
	ConfigWatch,
	classifyError,
	defaultNotifyConfig,
	firstLine,
	loadNotifyConfig,
	type NotifyConfig,
	notify,
	notifyConfigPath,
	type SendDeps,
	saveNotifyConfig,
	sendNotification,
} from "../../src/trailcam/notify";

/** Lets fire-and-forget sends reach the fake targets. */
const settle = () => new Promise<void>(resolve => setImmediate(resolve));

let dir: string;
beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "notify-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

interface Sent {
	url?: string;
	init?: RequestInit;
	argv?: string[];
	env?: Record<string, string>;
}

function fakeDeps(fail: { fetch?: boolean; exit?: number } = {}): { deps: SendDeps; sent: Sent[] } {
	const sent: Sent[] = [];
	return {
		sent,
		deps: {
			fetch: async (url, init) => {
				sent.push({ url, init });
				return new Response("", { status: fail.fetch ? 500 : 200 });
			},
			spawn: async (argv, env) => {
				sent.push({ argv, env });
				return fail.exit ?? 0;
			},
		},
	};
}

const configured = (extra: Partial<NotifyConfig> = {}): NotifyConfig => ({
	...defaultNotifyConfig(),
	enabled: true,
	ntfy: "https://ntfy.sh/my-topic",
	telegram: { token: "123:abc", chat: "-100123" },
	command: ["/usr/local/bin/my-notify", "--quiet"],
	...extra,
});

test("config: off by default, invalid values dropped, saved private", async () => {
	const file = notifyConfigPath(dir);
	expect(await loadNotifyConfig(file)).toEqual(defaultNotifyConfig());
	await Bun.write(
		file,
		JSON.stringify({
			enabled: true,
			minutes: -3,
			ntfy: "ftp://x/y",
			telegram: { token: "nope", chat: "1" },
			command: ["relative"],
			events: { longTurn: false, bogus: true },
		}),
	);
	const loaded = await loadNotifyConfig(file);
	expect(loaded).toEqual({
		...defaultNotifyConfig(),
		enabled: true,
		events: { ...defaultNotifyConfig().events, longTurn: false },
	});
	await saveNotifyConfig(configured(), file);
	expect(fs.statSync(file).mode & 0o777).toBe(0o600);
	expect(await loadNotifyConfig(file)).toEqual(configured());
});

test("body is the first line only, at most 120 characters", () => {
	expect(firstLine("\n  Done: all green  \nsecret second line")).toBe("Done: all green");
	const long = firstLine("x".repeat(500));
	expect(long).toHaveLength(120);
	expect(long.endsWith("…")).toBe(true);
});

test.each([
	[429, "", "rate limit"],
	[undefined, "Rate limit reached for requests", "rate limit"],
	[401, "", "auth failed"],
	[undefined, "invalid x-api-key", "auth failed"],
	[402, "", "billing"],
	[400, "Your credit balance is too low", "billing"],
	[529, "", "overloaded"],
	[undefined, "Overloaded", "overloaded"],
	[503, "", "server error"],
	[400, "bad request", "error"],
] as const)("classifies status %p message %p as %p", (status, message, reason) => {
	expect(classifyError(status, message)).toBe(reason);
});

test("sends ntfy, Telegram and the command with title, first line and the event name", async () => {
	const { deps, sent } = fakeDeps();
	const results = await sendNotification(
		configured(),
		{
			event: "stopped-on-error",
			title: "Trailcam stopped: rate limit",
			body: "429 slow down\nrest",
			reason: "rate-limit",
		},
		deps,
	);
	expect(results).toEqual([{ target: "ntfy" }, { target: "telegram" }, { target: "command" }]);
	const [ntfy, telegram, command] = sent;
	expect(ntfy.url).toBe("https://ntfy.sh/my-topic");
	expect(ntfy.init?.method).toBe("POST");
	expect(ntfy.init?.body).toBe("429 slow down");
	expect(ntfy.init?.headers).toEqual({ Title: "Trailcam stopped: rate limit" });
	expect(telegram.url).toBe("https://api.telegram.org/bot123:abc/sendMessage");
	expect(JSON.parse(telegram.init?.body as string)).toEqual({
		chat_id: "-100123",
		text: "Trailcam stopped: rate limit\n429 slow down",
	});
	expect(command.argv).toEqual([
		"/usr/local/bin/my-notify",
		"--quiet",
		"Trailcam stopped: rate limit",
		"429 slow down",
	]);
	expect(command.env).toEqual({
		TRAILCAM_NOTIFY_EVENT: "stopped-on-error",
		TRAILCAM_NOTIFY_TITLE: "Trailcam stopped: rate limit",
		TRAILCAM_NOTIFY_BODY: "429 slow down",
		TRAILCAM_NOTIFY_REASON: "rate-limit",
	});
});

test("a failing target reports its error without stopping the others", async () => {
	const { deps } = fakeDeps({ fetch: true, exit: 3 });
	expect(await sendNotification(configured(), { event: "test", title: "t", body: "b" }, deps)).toEqual([
		{ target: "ntfy", error: "HTTP 500" },
		{ target: "telegram", error: "HTTP 500" },
		{ target: "command", error: "exited 3" },
	]);
});

test("ConfigWatch reports one burst of settings and skills changes by file name", async () => {
	const agentDir = path.join(dir, "agent");
	fs.mkdirSync(path.join(agentDir, "skills", "mine"), { recursive: true });
	const calls: { files: string[]; kinds: string[] }[] = [];
	const { promise: first, resolve } = Promise.withResolvers<void>();
	const watch = new ConfigWatch(
		agentDir,
		path.join(dir, "project"),
		(files, kinds) => {
			calls.push({ files, kinds: [...kinds].sort() });
			resolve();
		},
		100,
	);
	try {
		fs.writeFileSync(path.join(agentDir, "config.yml"), "a: 1\n");
		fs.writeFileSync(path.join(agentDir, "kiosk.json"), "{}");
		fs.writeFileSync(path.join(agentDir, "skills", "mine", "SKILL.md"), "# x\n");
		// Real file-system events: the debounce window merges the three writes into one report.
		await first;
	} finally {
		watch.close();
	}
	expect(calls).toHaveLength(1);
	expect(calls[0].kinds).toEqual(["settings", "skills"]);
	expect(calls[0].files.map(file => path.basename(file))).toContain("config.yml");
	expect(calls[0].files.map(file => path.basename(file))).not.toContain("kiosk.json");
});

/** A fake host: records handlers, commands, notices; emits events and lifecycle frames. */
function host(config: NotifyConfig | undefined, opts: { fail?: boolean } = {}) {
	const handlers = new Map<string, ((event: object, ctx: ExtensionContext) => unknown)[]>();
	const channels = new Map<string, ((data: unknown) => void)[]>();
	let command: RegisteredCommand["handler"] | undefined;
	const notices: { message: string; type?: string }[] = [];
	let time = 0;
	const { deps, sent } = fakeDeps({ fetch: opts.fail });
	const pi = {
		on: (name: string, fn: (event: object, ctx: ExtensionContext) => unknown) =>
			handlers.set(name, [...(handlers.get(name) ?? []), fn]),
		events: {
			on: (channel: string, fn: (data: unknown) => void) => {
				channels.set(channel, [...(channels.get(channel) ?? []), fn]);
				return () =>
					channels.set(
						channel,
						(channels.get(channel) ?? []).filter(f => f !== fn),
					);
			},
		},
		registerCommand: (_name: string, options: RegisteredCommand) => {
			command = options.handler;
		},
	} as unknown as ExtensionAPI;
	const ctx = {
		hasUI: true,
		cwd: dir,
		ui: { notify: (message: string, type?: string) => notices.push({ message, type }) },
	} as unknown as ExtensionContext;
	notify(pi, { deps, now: () => time, agentDir: () => path.join(dir, "agent") });
	const fire = async (name: string, event: object = {}) => {
		for (const fn of handlers.get(name) ?? []) await fn({ type: name, ...event }, ctx);
		await settle();
	};
	return {
		sent,
		notices,
		setTime: (t: number) => {
			time = t;
		},
		fire,
		frame: async (data: object) => {
			for (const fn of channels.get(TASK_SUBAGENT_LIFECYCLE_CHANNEL) ?? []) fn(data);
			await settle();
		},
		run: async (args: string) => {
			await command!(args, ctx as never);
		},
		start: async () => {
			if (config) await saveNotifyConfig(config, notifyConfigPath(path.join(dir, "agent")));
			await fire("session_start");
		},
	};
}

const onlyCommand = (extra: Partial<NotifyConfig> = {}) =>
	configured({
		ntfy: undefined,
		telegram: undefined,
		events: { ...defaultNotifyConfig().events, configChanged: false },
		...extra,
	});
const events = (sent: Sent[]) => sent.map(s => s.env?.TRAILCAM_NOTIFY_EVENT);

test("long turn: sends only past the threshold, with the final reply's first line", async () => {
	const h = host(onlyCommand({ minutes: 5 }));
	await h.start();
	await h.fire("agent_start");
	h.setTime(4 * 60_000);
	await h.fire("agent_end", { messages: [{ role: "assistant", content: [{ type: "text", text: "short" }] }] });
	expect(h.sent).toEqual([]);
	h.setTime(10 * 60_000);
	await h.fire("agent_start");
	await h.fire("agent_end", { messages: [], willContinue: true });
	h.setTime(17 * 60_000);
	await h.fire("agent_end", {
		messages: [{ role: "assistant", content: [{ type: "text", text: "All done.\nDetails" }] }],
	});
	expect(h.sent.map(s => s.argv?.slice(-2))).toEqual([["Trailcam: done after 7 min", "All done."]]);
});

test("stopped on error: one notification with the class, nothing for an abort or a continuing turn", async () => {
	const h = host(onlyCommand());
	await h.start();
	const failed = {
		role: "assistant",
		content: [],
		stopReason: "error",
		errorStatus: 429,
		errorMessage: "Too many requests\nretry later",
	};
	await h.fire("agent_end", { messages: [failed], willContinue: true });
	await h.fire("agent_end", { messages: [{ role: "assistant", content: [], stopReason: "aborted" }] });
	expect(h.sent).toEqual([]);
	await h.fire("agent_end", { messages: [failed] });
	expect(h.sent).toHaveLength(1);
	expect(h.sent[0].argv?.slice(-2)).toEqual(["Trailcam stopped: rate limit", "Too many requests"]);
	expect(h.sent[0].env?.TRAILCAM_NOTIFY_REASON).toBe("rate-limit");
});

test("needs you once per prompt, a background agent finishing, and plan reviews", async () => {
	const h = host(onlyCommand());
	await h.start();
	signalNeedsYou("Approve bash: rm -rf build");
	await settle();
	await h.frame({ id: "Worker1", agent: "task", status: "started", detached: true });
	await h.frame({ id: "Sync", agent: "task", status: "completed" });
	await h.frame({
		id: "Worker1",
		agent: "task",
		status: "completed",
		detached: true,
		description: "Fix the build\nmore",
	});
	await h.fire("plan_review_requested");
	expect(events(h.sent)).toEqual(["needs-you", "agent-done", "needs-you"]);
	expect(h.sent[0].argv?.slice(-2)).toEqual(["Trailcam needs you", "Approve bash: rm -rf build"]);
	expect(h.sent[1].argv?.slice(-2)).toEqual(["Trailcam: agent Worker1 finished", "Fix the build"]);
	await h.fire("session_shutdown");
	signalNeedsYou("after shutdown");
	await settle();
	expect(h.sent).toHaveLength(3);
});

test("Essence learning failures send learning-failed with the reason, unless that event is off", async () => {
	const h = host(onlyCommand());
	await h.start();
	signalLearningFailed("Essence: The proposal was refused: portrait-size. (2 learning ranges in a row failed)");
	await settle();
	expect(events(h.sent)).toEqual(["learning-failed"]);
	expect(h.sent[0].argv?.slice(-2)).toEqual([
		"Trailcam: Essence learning failed",
		"Essence: The proposal was refused: portrait-size. (2 learning ranges in a row failed)",
	]);
	await h.run("events learningFailed off");
	signalLearningFailed("again");
	await settle();
	expect(h.sent).toHaveLength(1);
	await h.fire("session_shutdown");
});

test("off sends nothing, but /notify test does; a failing target warns once", async () => {
	const h = host({ ...configured({ command: undefined, telegram: undefined }), enabled: false }, { fail: true });
	await h.start();
	signalNeedsYou("question");
	await settle();
	expect(h.sent).toEqual([]);
	await h.run("test");
	expect(h.sent).toHaveLength(1);
	expect(h.notices.at(-1)).toEqual({ message: "ntfy: failed (HTTP 500)", type: "warning" });

	const g = host(configured({ command: undefined, telegram: undefined }), { fail: true });
	await g.start();
	signalNeedsYou("one");
	signalNeedsYou("two");
	await settle();
	expect(g.notices.filter(n => n.type === "warning")).toEqual([
		{ message: "Notify: ntfy failed: HTTP 500", type: "warning" },
	]);
	await g.fire("session_shutdown");
	await h.fire("session_shutdown");
});

test("/notify sets targets and events, and status never shows the token or the topic", async () => {
	const h = host(undefined);
	await h.start();
	await h.run("on");
	expect(h.notices.at(-1)?.type).toBe("warning");
	await h.run("telegram 123:secret -100999");
	await h.run("ntfy https://ntfy.sh/private-topic");
	await h.run("minutes 12");
	await h.run("events agentDone off");
	await h.run("on");
	await h.run("");
	const status = h.notices.at(-1)!.message;
	expect(status).toContain("Notify on.");
	expect(status).toContain("ntfy (ntfy.sh)");
	expect(status).toContain("Telegram (chat -100999)");
	expect(status).toContain("long turn = 12 min");
	expect(status).not.toContain("secret");
	expect(status).not.toContain("private-topic");
	expect(status).not.toContain("agentDone");
	await h.run("clear telegram");
	await h.run("ntfy not-a-url");
	expect(h.notices.at(-1)?.type).toBe("warning");
	const saved = await loadNotifyConfig(notifyConfigPath(path.join(dir, "agent")));
	expect(saved.telegram).toBeUndefined();
	expect(saved.ntfy).toBe("https://ntfy.sh/private-topic");
	expect(saved.minutes).toBe(12);
	expect(saved.events.agentDone).toBe(false);
	await h.fire("session_shutdown");
});
