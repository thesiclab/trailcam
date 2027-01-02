import type { ExtensionAPI, ExtensionContext } from "@thesiclab/trailcam-coding-agent";
import { $which, isRecord, readLines, WhichCachePolicy, withTimeout } from "@thesiclab/trailcam-utils";
import { launchCommandEnv } from "@thesiclab/trailcam-utils/env";
import { sanitizeDisplayLine } from "../extensibility/inventory/display-text";
import { TRUNCATE_LENGTHS } from "../utils/render-utils";
import { truncateToWidth } from "../utils/text-width";
import { bridgeHost, BridgeServer, newBridgeToken } from "./bridge";

const PROGRAM = "trailcam-voice";
const MISSING =
	"Voice needs the optional trailcam-voice add-on: run `pipx install git+https://github.com/thesiclab/trailcam-voice`, then `trailcam-voice setup`.";
const ENDED = "Voice off: the add-on stopped. Type /voice to start it again.";
const usage = "Usage: /voice [on | off | device]";

/** What an audio client needs from the environment; provider keys stay out. */
const ENV = /^(?:HOME|PATH|LANG|DBUS_SESSION_BUS_ADDRESS|(?:LC|XDG|PULSE)_\w+)$/;
const FORGET_TIMEOUT_MS = 10_000;
/** From SIGTERM to SIGKILL. */
const TERM_MS = 2_000;
/** How long the last lines of an add-on that exited may take, should a process it left behind hold its output open. */
const LAST_LINES_MS = 1_000;

type Child = Bun.Subprocess<"pipe", "pipe", "ignore">;

interface Running {
	ctx: ExtensionContext;
	child: Child;
	server: BridgeServer;
	dialog: AbortController;
	choosing?: boolean;
	/** Set once voice is being turned off; settles when the add-on is gone. */
	closing?: Promise<void>;
}

interface VoiceOptions {
	env?: () => Record<string, string>;
	/** How long the add-on gets to quit after its input closes. */
	graceMs?: number;
}

/** Text from the add-on: one line without control characters, cut to `width`. */
function clean(text: unknown, width: number): string {
	return typeof text === "string" ? truncateToWidth(sanitizeDisplayLine(text), width) : "";
}

function statusText(state: unknown, device: unknown): string | undefined {
	const name = clean(device, TRUNCATE_LENGTHS.SHORT);
	const on = name ? ` · ${name}` : "";
	switch (state) {
		case "starting":
			return "Voice starting";
		case "listening":
			return `Listening${on}`;
		case "speaking":
			return `Speaking${on}`;
		case "muted":
			return `Voice muted${on}`;
	}
}

function parse(line: Uint8Array): Record<string, unknown> | undefined {
	try {
		const message: unknown = JSON.parse(new TextDecoder().decode(line));
		return isRecord(message) ? message : undefined;
	} catch {
		return;
	}
}

function send(child: Child, message: object): void {
	// A broken pipe is reported by the add-on's exit.
	void Promise.try(() => {
		child.stdin.write(`${JSON.stringify(message)}\n`);
		return child.stdin.flush();
	}).catch(() => undefined);
}

/** Close the add-on's input, which tells it to quit, and insist when it does not. */
async function quit(child: Child, graceMs: number, termMs = TERM_MS): Promise<void> {
	const exits = (ms: number) =>
		withTimeout(child.exited, ms, "still running").then(
			() => true,
			() => false,
		);
	void Promise.try(() => child.stdin.end()).catch(() => undefined);
	if (await exits(graceMs)) return;
	child.kill("SIGTERM");
	if (await exits(termMs)) return;
	child.kill("SIGKILL");
	await child.exited;
}

/** `/voice`: talk to this chat through the optional `trailcam-voice` add-on. */
export function voice(pi: ExtensionAPI, options: VoiceOptions = {}): void {
	const { env: launchEnv = launchCommandEnv, graceMs = 5_000 } = options;
	/** Where the person asked for voice; unset once it is off. A start that had to wait checks it again. */
	let asked: ExtensionContext | undefined;
	let running: Running | undefined;
	/** Starts run one at a time; turning voice off never waits for them. */
	let starts: Promise<void> = Promise.resolve();

	const stop = (target: Running): Promise<void> => {
		target.closing ??= quit(target.child, graceMs).then(() => {
			if (running === target) running = undefined;
		});
		target.server.stop();
		target.dialog.abort();
		target.ctx.ui.setStatus("voice", undefined);
		return target.closing;
	};

	const turnOff = async (text: string, level: "info" | "warning" | "error" = "info"): Promise<void> => {
		const ctx = asked;
		if (!ctx) return;
		asked = undefined;
		if (running) await stop(running);
		ctx.ui.notify(text, level);
	};

	const choose = async (target: Running, offered: unknown): Promise<void> => {
		if (target.choosing) return;
		const ids = new Map<string, string>();
		for (const device of Array.isArray(offered) ? offered : []) {
			if (!isRecord(device) || typeof device.id !== "string") continue;
			const name = clean(device.label, TRUNCATE_LENGTHS.TITLE) || "Unnamed headset";
			let label = name;
			for (let n = 2; ids.has(label); n++) label = `${name} (${n})`;
			ids.set(label, device.id);
		}
		if (!ids.size) return turnOff("Voice off: no headset found. Connect one and type /voice.", "warning");
		target.choosing = true;
		const picked = await target.ctx.ui
			.select("Which headset should voice use?", [...ids.keys()], { hostOnly: true, signal: target.dialog.signal })
			.catch(() => undefined);
		target.choosing = false;
		if (target.closing) return;
		const id = picked === undefined ? undefined : ids.get(picked);
		if (id === undefined) return turnOff("Voice off: no headset chosen.");
		send(target.child, { type: "device", id });
	};

	const follow = async (target: Running): Promise<void> => {
		const { ui } = target.ctx;
		const gone = new AbortController();
		void target.child.exited.then(() => setTimeout(() => gone.abort(), LAST_LINES_MS).unref());
		try {
			for await (const line of readLines(target.child.stdout, gone.signal)) {
				if (target.closing) continue;
				const message = parse(line);
				switch (message?.type) {
					case "state": {
						const text = statusText(message.state, message.device);
						if (text) ui.setStatus("voice", text);
						break;
					}
					case "notice": {
						const text = clean(message.text, TRUNCATE_LENGTHS.RECAP);
						if (text) ui.notify(text, message.level === "warning" ? "warning" : "info");
						break;
					}
					case "choose":
						void choose(target, message.devices);
						break;
					case "fatal":
						void turnOff(clean(message.text, TRUNCATE_LENGTHS.RECAP) || ENDED, "error");
						break;
				}
			}
		} catch {
			// A broken pipe ends voice the same way as an exit.
		}
		if (!target.closing) await turnOff(ENDED, "warning");
	};

	const start = async (ctx: ExtensionContext, program: string, env: Record<string, string>): Promise<void> => {
		const host = bridgeHost(ctx.sessionManager);
		if (!host?.ready()) return turnOff("Voice cannot attach to this chat right now. Try /voice again.", "warning");
		const token = newBridgeToken();
		let server: BridgeServer | undefined;
		try {
			server = new BridgeServer({
				hostname: "127.0.0.1",
				port: 0,
				token: async () => token,
				name: "trailcam",
				host,
				send: () => Promise.reject(new Error("Voice messages need a binding")),
				onRebind: () =>
					void turnOff("Voice off: this chat was about to move or change. Type /voice to start again.", "warning"),
			});
			const child = Bun.spawn([program, "run"], { env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
			running = { ctx, child, server, dialog: new AbortController() };
			ctx.ui.setStatus("voice", "Voice starting");
			send(child, { type: "start", bridge: `${server.url}v1`, token, binding_id: server.binding });
			void follow(running);
		} catch {
			if (!running) server?.stop();
			await turnOff("Voice could not start. Run `trailcam-voice devices` in a terminal to see why.", "error");
		}
	};

	const turnOn = async (ctx: ExtensionContext, newDevice: boolean): Promise<void> => {
		if (!asked) return;
		if (!newDevice && running && !running.closing) return ctx.ui.notify("Voice is already on.", "info");
		const env = Object.fromEntries(Object.entries(launchEnv()).filter(([name]) => ENV.test(name)));
		const program = $which(PROGRAM, {
			PATH: env.PATH ?? "",
			cache: WhichCachePolicy.Bypass,
			requireAbsolutePaths: true,
		});
		if (!program) return turnOff(MISSING, "warning");
		if (running) await stop(running);
		if (newDevice && asked) {
			const forgotten = await Promise.try(
				() =>
					Bun.spawn([program, "forget"], {
						env,
						stdin: "ignore",
						stdout: "ignore",
						stderr: "ignore",
						timeout: FORGET_TIMEOUT_MS,
					}).exited,
			).catch(() => undefined);
			if (forgotten !== 0) return turnOff("Voice off: the add-on could not clear the saved headset.", "error");
		}
		if (asked) await start(ctx, program, env);
	};

	// The bridge refuses bound requests while the chat changes, so nothing spoken reaches the next one.
	const changed = (): void => void turnOff("Voice off: the chat changed. Type /voice to talk to this one.");
	pi.on("session_switch", changed);
	pi.on("session_branch", changed);
	pi.on("session_tree", changed);
	pi.on("session_clear", changed);
	pi.on("session_shutdown", async () => {
		asked = undefined;
		if (!running) return;
		void stop(running);
		// Trailcam leaves after two seconds; the microphone must not outlive it.
		await quit(running.child, 1_000, 500);
	});

	pi.registerCommand("voice", {
		// A collab guest must not open this machine's microphone.
		localOperatorOnly: true,
		description: "Talk to this chat and hear the answer: /voice on, off, device",
		icon: "trailcam",
		handler: async (args, ctx) => {
			if (ctx.agent.kind !== "main" || ctx.mode !== "tui" || !ctx.hasUI) return;
			const word = args.trim();
			if (!["", "on", "off", "device"].includes(word)) return ctx.ui.notify(usage, "warning");
			if (word === "off" || (word === "" && asked)) {
				asked = undefined;
				if (running) await stop(running);
				return ctx.ui.notify("Voice off.", "info");
			}
			asked = ctx;
			const turn = starts.then(() => turnOn(ctx, word === "device"));
			starts = turn.catch(() => undefined);
			return turn;
		},
	});
}
