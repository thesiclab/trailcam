import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@thesiclab/trailcam-coding-agent";
import { expandTilde, getAgentDir, isEnoent, isRecord } from "@thesiclab/trailcam-utils";
import { commandEnv } from "@thesiclab/trailcam-utils/bun-options";
import { type SubagentLifecyclePayload, TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "../task/session-observer-registry";
import { onLearningFailed, onNeedsYou } from "./needs-you";

export const NOTIFY_EVENTS = [
	"longTurn",
	"needsYou",
	"agentDone",
	"stoppedOnError",
	"configChanged",
	"learningFailed",
] as const;
export type NotifyEventKey = (typeof NOTIFY_EVENTS)[number];
export type NotifyEvent =
	| "long-turn"
	| "needs-you"
	| "agent-done"
	| "stopped-on-error"
	| "config-changed"
	| "learning-failed"
	| "test";

export interface NotifyConfig {
	enabled: boolean;
	/** A turn at least this long sends `long-turn`. */
	minutes: number;
	events: Record<NotifyEventKey, boolean>;
	/** ntfy topic URL. */
	ntfy?: string;
	telegram?: { token: string; chat: string };
	/** argv; the title and body are appended. */
	command?: string[];
}

export interface Note {
	event: NotifyEvent;
	title: string;
	body: string;
	/** `stopped-on-error` only: rate-limit, auth-failed, billing, overloaded, server-error or error. */
	reason?: string;
}

export type Target = "ntfy" | "telegram" | "command";

export interface SendDeps {
	fetch: (url: string, init: RequestInit) => Promise<Response>;
	/** Runs argv with env; resolves to the exit code. */
	spawn: (argv: string[], env: Record<string, string>) => Promise<number>;
}

const TIMEOUT_MS = 10_000;
const DEBOUNCE_MS = 2_000;
const MAX_BODY = 120;
const SETTINGS_FILES = ["config.yml", "models.yml", "mcp.json"];

export function defaultNotifyConfig(): NotifyConfig {
	return {
		enabled: false,
		minutes: 5,
		events: {
			longTurn: true,
			needsYou: true,
			agentDone: true,
			stoppedOnError: true,
			configChanged: true,
			learningFailed: true,
		},
	};
}

export function notifyConfigPath(agentDir = getAgentDir()): string {
	return path.join(agentDir, "notify.json");
}

export function validNtfy(url: string): boolean {
	try {
		const parsed = new URL(url);
		return (parsed.protocol === "https:" || parsed.protocol === "http:") && parsed.pathname.length > 1;
	} catch {
		return false;
	}
}

const TELEGRAM_TOKEN = /^\d+:[\w-]+$/;
const TELEGRAM_CHAT = /^(?:-?\d+|@\w+)$/;

export async function loadNotifyConfig(file = notifyConfigPath()): Promise<NotifyConfig> {
	const config = defaultNotifyConfig();
	let data: unknown;
	try {
		data = await Bun.file(file).json();
	} catch (error) {
		if (isEnoent(error)) return config;
		throw error;
	}
	if (!isRecord(data)) return config;
	config.enabled = data.enabled === true;
	if (typeof data.minutes === "number" && data.minutes > 0) config.minutes = data.minutes;
	if (isRecord(data.events)) {
		for (const key of NOTIFY_EVENTS) if (typeof data.events[key] === "boolean") config.events[key] = data.events[key];
	}
	if (typeof data.ntfy === "string" && validNtfy(data.ntfy)) config.ntfy = data.ntfy;
	const telegram = data.telegram;
	if (
		isRecord(telegram) &&
		typeof telegram.token === "string" &&
		TELEGRAM_TOKEN.test(telegram.token) &&
		typeof telegram.chat === "string" &&
		TELEGRAM_CHAT.test(telegram.chat)
	) {
		config.telegram = { token: telegram.token, chat: telegram.chat };
	}
	if (
		Array.isArray(data.command) &&
		data.command.length > 0 &&
		data.command.every(arg => typeof arg === "string") &&
		path.isAbsolute(data.command[0])
	) {
		config.command = data.command;
	}
	return config;
}

/** Written private: it can hold a Telegram bot token. */
export async function saveNotifyConfig(config: NotifyConfig, file = notifyConfigPath()): Promise<void> {
	await fs.promises.mkdir(path.dirname(file), { recursive: true });
	await fs.promises.writeFile(file, `${JSON.stringify(config, null, "\t")}\n`, { mode: 0o600 });
	await fs.promises.chmod(file, 0o600);
}

/** The first non-empty line, trimmed, at most 120 characters. Nothing else of a message is ever sent. */
export function firstLine(text: string | undefined): string {
	const line =
		text
			?.split("\n")
			.map(part => part.trim())
			.find(Boolean) ?? "";
	return line.length > MAX_BODY ? `${line.slice(0, MAX_BODY - 1)}…` : line;
}

/** What stopped a turn, from the provider's HTTP status or, failing that, its message. */
export function classifyError(status: number | undefined, message = ""): string {
	const text = message.toLowerCase();
	if (status === 429 || /rate.?limit|too many requests/.test(text)) return "rate limit";
	if (status === 402 || /billing|credit|quota|insufficient|payment/.test(text)) return "billing";
	if (status === 401 || status === 403 || /unauthori[sz]ed|invalid.*api.?key|authentication|forbidden/.test(text)) {
		return "auth failed";
	}
	if (status === 529 || /overloaded/.test(text)) return "overloaded";
	if ((status !== undefined && status >= 500 && status < 600) || /server error|internal error/.test(text)) {
		return "server error";
	}
	return "error";
}

export function configuredTargets(config: NotifyConfig): Target[] {
	const targets: Target[] = [];
	if (config.ntfy) targets.push("ntfy");
	if (config.telegram) targets.push("telegram");
	if (config.command) targets.push("command");
	return targets;
}

async function checked(response: Promise<Response>): Promise<void> {
	const answer = await response;
	if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
}

/** Send `note` to every configured target at once; one result per target, an error message on failure. */
export async function sendNotification(
	config: NotifyConfig,
	note: Note,
	deps: SendDeps,
): Promise<{ target: Target; error?: string }[]> {
	const body = firstLine(note.body);
	const send = (target: Target): Promise<void> => {
		const signal = AbortSignal.timeout(TIMEOUT_MS);
		switch (target) {
			case "ntfy":
				return checked(
					deps.fetch(config.ntfy!, {
						method: "POST",
						body,
						headers: { Title: note.title },
						signal,
						redirect: "error",
					}),
				);
			case "telegram":
				return checked(
					deps.fetch(`https://api.telegram.org/bot${config.telegram!.token}/sendMessage`, {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ chat_id: config.telegram!.chat, text: `${note.title}\n${body}` }),
						signal,
						redirect: "error",
					}),
				);
			case "command":
				return deps
					.spawn([...config.command!, note.title, body], {
						TRAILCAM_NOTIFY_EVENT: note.event,
						TRAILCAM_NOTIFY_TITLE: note.title,
						TRAILCAM_NOTIFY_BODY: body,
						...(note.reason ? { TRAILCAM_NOTIFY_REASON: note.reason } : {}),
					})
					.then(code => {
						if (code !== 0) throw new Error(`exited ${code}`);
					});
		}
	};
	return Promise.all(
		configuredTargets(config).map(async target => {
			try {
				await send(target);
				return { target };
			} catch (error) {
				return { target, error: error instanceof Error ? error.message : String(error) };
			}
		}),
	);
}

/** Bun.spawn without a shell; killed after 10 s, output ignored. */
export const defaultSendDeps: SendDeps = {
	fetch: (url, init) => fetch(url, init),
	spawn: async (argv, env) => {
		const child = Bun.spawn(argv, {
			env: { ...commandEnv(process.env), ...env },
			stdin: "ignore",
			stdout: "ignore",
			stderr: "ignore",
			timeout: TIMEOUT_MS,
		});
		return child.exited;
	},
};

/**
 * Watches Trailcam's settings files (`config.yml`, `models.yml`, `mcp.json` in the agent folder,
 * `.omp/settings.json` in the project) and skills folders, and reports each burst of changes once.
 */
export class ConfigWatch {
	#watchers: fs.FSWatcher[] = [];
	#timer: NodeJS.Timeout | undefined;
	#changed = new Map<string, "settings" | "skills">();

	constructor(
		agentDir: string,
		cwd: string,
		readonly onChange: (files: string[], kinds: Set<"settings" | "skills">) => void,
		readonly debounceMs = DEBOUNCE_MS,
	) {
		this.#watch(agentDir, false, name => (SETTINGS_FILES.includes(name) ? "settings" : undefined));
		this.#watch(path.join(agentDir, "skills"), true, () => "skills");
		const project = path.join(cwd, ".omp");
		if (path.resolve(project) !== path.resolve(agentDir)) {
			this.#watch(project, false, name => (name === "settings.json" ? "settings" : undefined));
			this.#watch(path.join(project, "skills"), true, () => "skills");
		}
	}

	#watch(dir: string, recursive: boolean, kind: (name: string) => "settings" | "skills" | undefined): void {
		let watcher: fs.FSWatcher;
		try {
			watcher = fs.watch(dir, { recursive, persistent: false }, (_type, name) => {
				if (!name) return;
				const found = kind(name.toString());
				if (!found) return;
				this.#changed.set(path.join(dir, name.toString()), found);
				clearTimeout(this.#timer);
				this.#timer = setTimeout(() => this.#flush(), this.debounceMs);
				this.#timer.unref();
			});
		} catch {
			return; // A folder that does not exist has nothing to watch.
		}
		watcher.on("error", () => watcher.close());
		this.#watchers.push(watcher);
	}

	#flush(): void {
		const files = [...this.#changed.keys()].sort();
		const kinds = new Set(this.#changed.values());
		this.#changed.clear();
		if (files.length) this.onChange(files, kinds);
	}

	close(): void {
		clearTimeout(this.#timer);
		for (const watcher of this.#watchers) watcher.close();
		this.#watchers = [];
		this.#changed.clear();
	}
}

function lastAssistant(messages: readonly unknown[]): Record<string, unknown> | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (isRecord(message) && message.role === "assistant") return message;
	}
}

function textOf(message: Record<string, unknown> | undefined): string {
	if (!message || !Array.isArray(message.content)) return "";
	for (const part of message.content)
		if (isRecord(part) && part.type === "text" && typeof part.text === "string" && part.text.trim()) return part.text;
	return "";
}

const host = (url: string) => new URL(url).host;

function describe(config: NotifyConfig): string {
	const targets = [
		config.ntfy && `ntfy (${host(config.ntfy)})`,
		config.telegram && `Telegram (chat ${config.telegram.chat})`,
		config.command && `command ${config.command[0]}`,
	].filter(Boolean);
	const events = NOTIFY_EVENTS.filter(key => config.events[key]);
	return [
		`Notify ${config.enabled ? "on" : "off"}.`,
		`Targets: ${targets.length ? targets.join(", ") : "none (/notify ntfy <url>, /notify telegram <token> <chat>, /notify command <path>)"}.`,
		`Events: ${events.length ? events.join(", ") : "none"}; long turn = ${config.minutes} min.`,
	].join(" ");
}

const usage =
	"Usage: /notify [on | off | test | ntfy <url> | telegram <token> <chat> | command <path> [args...] | clear <ntfy|telegram|command> | minutes <N> | events <name> on|off]";

interface NotifyOptions {
	deps?: SendDeps;
	now?: () => number;
	agentDir?: () => string;
}

/** `/notify`: short notifications to a phone or a command when a session needs attention. */
export function notify(pi: ExtensionAPI, options: NotifyOptions = {}): void {
	const deps = options.deps ?? defaultSendDeps;
	const now = options.now ?? Date.now;
	const agentDir = options.agentDir ?? (() => getAgentDir());
	let config = defaultNotifyConfig();
	let ui: ExtensionContext["ui"] | undefined;
	let turnStart: number | undefined;
	let watch: ConfigWatch | undefined;
	let offs: (() => void)[] = [];
	const warned = new Set<Target>();

	const deliver = async (note: Note): Promise<void> => {
		for (const result of await sendNotification(config, note, deps)) {
			if (!result.error || warned.has(result.target)) continue;
			warned.add(result.target);
			ui?.notify(`Notify: ${result.target} failed: ${result.error}`, "warning");
		}
	};
	const emit = (key: NotifyEventKey, note: Note): void => {
		if (config.enabled && config.events[key]) void deliver(note);
	};

	const startWatch = (cwd: string): void => {
		watch?.close();
		watch = undefined;
		if (!config.enabled || !config.events.configChanged) return;
		watch = new ConfigWatch(agentDir(), cwd, (files, kinds) => {
			const what = kinds.size === 2 ? "settings or skills" : kinds.has("skills") ? "skills" : "settings";
			emit("configChanged", {
				event: "config-changed",
				title: `Trailcam: ${what} changed`,
				body: files.map(file => path.basename(file)).join(", "),
			});
		});
	};

	const stop = (): void => {
		for (const off of offs) off();
		offs = [];
		watch?.close();
		watch = undefined;
		ui = undefined;
	};

	pi.on("session_start", async (_event, ctx) => {
		stop();
		if (!ctx.hasUI) return;
		ui = ctx.ui;
		warned.clear();
		config = await loadNotifyConfig(notifyConfigPath(agentDir()));
		offs = [
			onNeedsYou(title => emit("needsYou", { event: "needs-you", title: "Trailcam needs you", body: title })),
			onLearningFailed(line =>
				emit("learningFailed", {
					event: "learning-failed",
					title: "Trailcam: Essence learning failed",
					body: line,
				}),
			),
			pi.events.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, data => {
				const frame = data as SubagentLifecyclePayload;
				if (!frame.detached || frame.status === "started") return;
				const verb = frame.status === "completed" ? "finished" : frame.status;
				emit("agentDone", {
					event: "agent-done",
					title: `Trailcam: agent ${frame.id} ${verb}`,
					body: frame.description ?? frame.agent,
				});
			}),
		];
		startWatch(ctx.cwd);
	});
	pi.on("session_shutdown", stop);

	pi.on("plan_review_requested", () => {
		if (ui)
			emit("needsYou", { event: "needs-you", title: "Trailcam needs you", body: "A plan is waiting for review" });
	});
	pi.on("agent_start", () => {
		turnStart ??= now();
	});
	pi.on("agent_end", event => {
		if (!ui || event.willContinue) return;
		const started = turnStart;
		turnStart = undefined;
		const final = lastAssistant(event.messages);
		if (final?.stopReason === "error") {
			const message = typeof final.errorMessage === "string" ? final.errorMessage : "";
			const reason = classifyError(typeof final.errorStatus === "number" ? final.errorStatus : undefined, message);
			emit("stoppedOnError", {
				event: "stopped-on-error",
				title: `Trailcam stopped: ${reason}`,
				body: message,
				reason: reason.replace(" ", "-"),
			});
			return;
		}
		if (final?.stopReason === "aborted" || started === undefined) return;
		const ran = now() - started;
		if (ran >= config.minutes * 60_000) {
			emit("longTurn", {
				event: "long-turn",
				title: `Trailcam: done after ${Math.max(1, Math.round(ran / 60_000))} min`,
				body: textOf(final),
			});
		}
	});

	pi.registerCommand("notify", {
		description:
			"Phone or command notifications: /notify on|off|test, ntfy <url>, telegram <token> <chat>, command <path>",
		icon: "trailcam",
		handler: async (args, ctx) => {
			if (!ctx.hasUI) return;
			const file = notifyConfigPath(agentDir());
			const next = await loadNotifyConfig(file);
			const [word = "", ...rest] = args.trim().split(/\s+/).filter(Boolean);
			const save = async (message: string): Promise<void> => {
				await saveNotifyConfig(next, file);
				config = next;
				startWatch(ctx.cwd);
				ctx.ui.notify(message, "info");
			};
			switch (word) {
				case "":
					return ctx.ui.notify(describe(next), "info");
				case "on":
				case "off":
					if (rest.length) break;
					next.enabled = word === "on";
					if (next.enabled && !configuredTargets(next).length) {
						return ctx.ui.notify("Notify: set a target first: /notify ntfy <url>.", "warning");
					}
					return save(describe(next));
				case "test": {
					if (rest.length) break;
					if (!configuredTargets(next).length) return ctx.ui.notify("Notify: no target set.", "warning");
					const results = await sendNotification(
						next,
						{ event: "test", title: "Trailcam test", body: "This is a test from /notify." },
						deps,
					);
					return ctx.ui.notify(
						results.map(r => `${r.target}: ${r.error ? `failed (${r.error})` : "sent"}`).join("; "),
						results.some(r => r.error) ? "warning" : "info",
					);
				}
				case "ntfy":
					if (rest.length !== 1 || !validNtfy(rest[0])) break;
					next.ntfy = rest[0];
					return save(`Notify: ntfy set (${host(rest[0])}).`);
				case "telegram":
					if (rest.length !== 2 || !TELEGRAM_TOKEN.test(rest[0]) || !TELEGRAM_CHAT.test(rest[1])) break;
					next.telegram = { token: rest[0], chat: rest[1] };
					return save(`Notify: Telegram set (chat ${rest[1]}).`);
				case "command": {
					if (!rest.length) break;
					const program = path.resolve(ctx.cwd, expandTilde(rest[0]));
					next.command = [program, ...rest.slice(1)];
					return save(`Notify: command set (${program}).`);
				}
				case "clear":
					if (rest.length !== 1 || !["ntfy", "telegram", "command"].includes(rest[0])) break;
					delete next[rest[0] as Target];
					return save(`Notify: ${rest[0]} cleared.`);
				case "minutes": {
					const minutes = Number(rest[0]);
					if (rest.length !== 1 || !(minutes > 0)) break;
					next.minutes = minutes;
					return save(`Notify: long turn = ${minutes} min.`);
				}
				case "events": {
					const key = NOTIFY_EVENTS.find(name => name === rest[0]);
					if (rest.length !== 2 || !key || (rest[1] !== "on" && rest[1] !== "off")) break;
					next.events[key] = rest[1] === "on";
					return save(`Notify: ${key} ${rest[1]}.`);
				}
			}
			ctx.ui.notify(usage, "warning");
		},
	});
}
