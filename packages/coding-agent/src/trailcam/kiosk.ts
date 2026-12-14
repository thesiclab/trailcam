import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { expandTilde, getAgentDir, isEnoent, isRecord } from "@oh-my-pi/pi-utils";
import type { AsyncJobSnapshot } from "../session/agent-session-types";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL, TASK_SUBAGENT_PROGRESS_CHANNEL } from "../task/session-observer-registry";

export interface KioskConfig {
	enabled: boolean;
	/** Directory the activity file goes to. No default: the user names it. */
	directory: string;
	/** Ticket prefixes (`ENG` for `ENG-123`). When set, only work naming one of them, or `[work]`, is published. */
	tickets: string[];
}

const defaults: KioskConfig = { enabled: false, directory: "", tickets: [] };
const PREFIX = /^[A-Z][A-Z0-9]{0,9}$/;
const FILE = /^trailcam-kiosk-[0-9a-f]{32}\.json$/;
const DAY = 86400;
const MAX_ROWS = 200;
const POLL_MS = 30_000;
const TERMINAL: Record<string, KioskState> = {
	completed: "completed",
	failed: "failed",
	aborted: "aborted",
	cancelled: "aborted",
};

export function kioskConfigPath(agentDir = getAgentDir()): string {
	return path.join(agentDir, "kiosk.json");
}

export async function loadKioskConfig(file = kioskConfigPath()): Promise<KioskConfig> {
	try {
		const data: unknown = await Bun.file(file).json();
		if (!isRecord(data)) return { ...defaults, tickets: [] };
		return {
			enabled: data.enabled === true,
			directory: typeof data.directory === "string" ? data.directory : "",
			tickets: Array.isArray(data.tickets)
				? data.tickets.filter((t): t is string => typeof t === "string" && PREFIX.test(t))
				: [],
		};
	} catch (error) {
		if (isEnoent(error)) return { ...defaults, tickets: [] };
		throw error;
	}
}

export async function saveKioskConfig(config: KioskConfig, file = kioskConfigPath()): Promise<void> {
	await fs.promises.mkdir(path.dirname(file), { recursive: true });
	await Bun.write(file, `${JSON.stringify(config, null, "\t")}\n`);
}

export type KioskKind = "worker" | "bash" | "eval";
export type KioskState = "running" | "completed" | "failed" | "aborted" | "unknown";

/** One published row. No free text: ticket ids, kind, times and state only. */
export interface KioskRow {
	key: string;
	kind: KioskKind;
	/** Ticket ids the job names; empty for `[work]` or when no prefixes are set. */
	ids: string[];
	started: number;
	seen: number;
	state: KioskState;
}

/** Owned by this user and not writable by group or others. */
const safe = (st: fs.Stats, uid: number) => st.uid === uid && !(st.mode & 0o022);

export function openKioskDirectory(directory: string): number {
	if (!process.getuid) throw new Error("not supported on this platform");
	const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW, W_OK, X_OK } = fs.constants;
	const fd = fs.openSync(directory, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
	try {
		if (!safe(fs.fstatSync(fd), process.getuid())) {
			throw new Error(`${directory} must be yours and not writable by group or others`);
		}
		fs.accessSync(process.platform === "linux" ? `/proc/self/fd/${fd}` : directory, W_OK | X_OK);
		return fd;
	} catch (error) {
		fs.closeSync(fd);
		throw error;
	}
}

/**
 * Writes the session's activity to `<directory>/trailcam-kiosk-<id>.json`, one file per session,
 * replaced atomically: `{ v: 1, operator, rows }`. `operator` is the time of the last typed message.
 */
export class KioskFeed {
	#fd: number;
	#root: string;
	#destination: string;
	#instance = randomUUID().replaceAll("-", "");
	#uid: number;
	#pattern: RegExp | undefined;
	#clock: () => number;
	#rows = new Map<string, KioskRow>();
	#operator = 0;
	#dirty = false;

	/** Throws when the directory is missing or unsafe. */
	constructor(directory: string, tickets: string[], clock = () => Math.floor(Date.now() / 1000)) {
		this.#fd = openKioskDirectory(directory);
		this.#uid = process.getuid!();
		this.#clock = clock;
		this.#pattern = tickets.length ? new RegExp(`\\b(?:${tickets.join("|")})-[1-9][0-9]{0,6}\\b`, "g") : undefined;
		// On Linux the open descriptor pins the directory, so a later rename of its path cannot redirect writes.
		this.#root = process.platform === "linux" ? `/proc/self/fd/${this.#fd}` : directory;
		this.#destination = `${this.#root}/trailcam-kiosk-${this.#instance}.json`;
		// Keep one day of finished sessions; never touch links or other producers' files.
		for (const name of fs.readdirSync(this.#root)) {
			if (!FILE.test(name)) continue;
			const file = `${this.#root}/${name}`;
			const st = fs.lstatSync(file, { throwIfNoEntry: false });
			if (st?.isFile() && safe(st, this.#uid) && st.nlink === 1 && clock() - st.mtimeMs / 1000 > DAY)
				fs.unlinkSync(file);
		}
	}

	get file(): string {
		return this.#destination;
	}

	/** Ticket ids for a job, `[]` for unticketed work, or `undefined` when the job is not published. */
	#work(text: string | undefined, assignment: string | undefined): string[] | undefined {
		if (!this.#pattern) return [];
		const direct = (text ?? "").match(this.#pattern);
		if (direct) return [...new Set(direct)].slice(0, 4);
		const fallback = new Set((assignment ?? "").match(this.#pattern));
		if (fallback.size === 1) return [...fallback]; // mixed assignment references are not proof of ownership
		return /\[work\]/i.test(text ?? "") ? [] : undefined;
	}

	set(id: string, kind: KioskKind, status: string, description?: string, assignment?: string, started?: number): void {
		const now = this.#clock();
		const key = createHash("sha256").update(`${this.#instance}\0${kind}\0${id}`).digest("hex").slice(0, 32);
		const row = this.#rows.get(key);
		if (Object.hasOwn(TERMINAL, status) || status === "unknown") {
			if (row?.state === "running") {
				row.state = TERMINAL[status] ?? "unknown";
				row.seen = now;
				this.#dirty = true;
			}
			return;
		}
		if (status !== "started" && status !== "running") return;
		const ids = this.#work(description, assignment) ?? row?.ids;
		if (!ids || (row && row.state !== "running" && status !== "started")) return;
		if (row?.state === "running" && now - row.seen < 10 && String(row.ids) === String(ids)) return;
		if (!row && this.#rows.size >= MAX_ROWS) {
			const oldest = [...this.#rows]
				.filter(([, r]) => r.state !== "running")
				.sort((a, b) => a[1].seen - b[1].seen)[0];
			if (!oldest) return;
			this.#rows.delete(oldest[0]);
		}
		this.#rows.set(key, {
			key,
			kind,
			ids,
			started: row?.state === "running" ? row.started : (started ?? now),
			seen: now,
			state: "running",
		});
		this.#dirty = true;
	}

	/** A subagent lifecycle (`progress` false) or progress frame from the session's event bus. */
	event(frame: unknown, progress: boolean): void {
		if (!isRecord(frame)) return;
		const p = progress ? frame.progress : frame;
		if (!isRecord(p) || typeof p.id !== "string" || !p.id) return;
		this.set(
			p.id,
			"worker",
			String(p.status),
			typeof p.description === "string" ? p.description : undefined,
			typeof frame.assignment === "string" ? frame.assignment : undefined,
		);
		this.flush();
	}

	/** Renew running rows from the session's own job list and drop rows unseen for a day. */
	sync(snapshot: AsyncJobSnapshot | null | undefined): void {
		if (snapshot) {
			const liveWorkers = new Set(snapshot.running.filter(j => j.type === "task").map(j => j.agentId));
			for (const job of [...snapshot.running, ...snapshot.recent]) {
				if (job.type === "task" && job.agentId) {
					// Only an owning-session observation of THIS worker renews its lease.
					if (job.status !== "running" && liveWorkers.has(job.agentId)) continue;
					this.set(job.agentId, "worker", job.status);
				} else if (job.type === "bash" || job.type === "eval") {
					this.set(
						`${job.startTime}:${job.id}`,
						job.type,
						job.status,
						job.intent,
						undefined,
						Math.floor(job.startTime / 1000),
					);
				}
			}
		}
		for (const [key, row] of this.#rows)
			if (this.#clock() - row.seen > DAY) {
				this.#rows.delete(key);
				this.#dirty = true;
			}
		this.flush();
	}

	/** The operator typed a message. */
	input(): void {
		this.#operator = this.#clock();
		this.#dirty = true;
		this.flush();
	}

	flush(): void {
		if (!this.#dirty) return;
		const st = fs.lstatSync(this.#destination, { throwIfNoEntry: false });
		if (st && (!st.isFile() || !safe(st, this.#uid) || st.nlink !== 1)) throw new Error("unsafe activity file");
		const tmp = `${this.#root}/.trailcam-${randomUUID()}`;
		const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = fs.constants;
		const out = fs.openSync(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o640);
		try {
			try {
				fs.writeFileSync(out, JSON.stringify({ v: 1, operator: this.#operator, rows: [...this.#rows.values()] }));
			} finally {
				fs.closeSync(out);
			}
			fs.renameSync(tmp, this.#destination);
			this.#dirty = false;
		} catch (error) {
			fs.unlinkSync(tmp);
			throw error;
		}
	}

	/** Mark running rows unknown (their end is not observed), write once more and release the directory. */
	close(): void {
		try {
			for (const row of this.#rows.values())
				if (row.state === "running") {
					row.state = "unknown";
					row.seen = this.#clock();
					this.#dirty = true;
				}
			this.flush();
		} finally {
			fs.closeSync(this.#fd);
		}
	}
}

const usage = "Usage: /kiosk [on <directory> | off | tickets [PREFIX...]]";

/** `/kiosk`: publish this session's background activity to a directory a wall screen or dashboard reads. */
export function kiosk(pi: ExtensionAPI): void {
	let feed: KioskFeed | undefined;
	let timer: NodeJS.Timeout | undefined;
	let unsubscribe: (() => void)[] = [];
	let warned = false;
	let notify: ExtensionContext["ui"]["notify"] = () => {};

	const attempt = (fn: (f: KioskFeed) => void): void => {
		if (!feed) return;
		try {
			fn(feed);
			warned = false;
		} catch (error) {
			if (!warned) notify(`Kiosk: cannot write activity: ${(error as Error).message}`, "warning");
			warned = true;
		}
	};

	const stop = (): void => {
		clearInterval(timer);
		timer = undefined;
		for (const off of unsubscribe) off();
		unsubscribe = [];
		attempt(f => f.close());
		feed = undefined;
	};

	const start = (config: KioskConfig, ctx: ExtensionContext): boolean => {
		stop();
		notify = (message, type) => ctx.ui.notify(message, type);
		warned = false;
		try {
			feed = new KioskFeed(config.directory, config.tickets);
		} catch (error) {
			ctx.ui.notify(`Kiosk: cannot use ${config.directory}: ${(error as Error).message}`, "error");
			return false;
		}
		unsubscribe = [
			pi.events.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, frame => attempt(f => f.event(frame, false))),
			pi.events.on(TASK_SUBAGENT_PROGRESS_CHANNEL, frame => attempt(f => f.event(frame, true))),
		];
		const poll = () => attempt(f => f.sync(ctx.getAsyncJobSnapshot()));
		poll();
		timer = setInterval(poll, POLL_MS);
		timer.unref();
		return true;
	};

	const resume = async (_event: unknown, ctx: ExtensionContext): Promise<void> => {
		stop();
		if (!ctx.sessionModes) return;
		const config = await loadKioskConfig();
		if (config.enabled && config.directory) start(config, ctx);
	};
	pi.on("session_start", resume);
	pi.on("session_switch", resume);
	pi.on("session_shutdown", stop);
	pi.on("input", event => {
		if (event.source === "interactive") attempt(f => f.input());
	});

	const describe = (config: KioskConfig): string =>
		config.tickets.length ? `work naming ${config.tickets.join(", ")} or [work]` : "every job";

	pi.registerCommand("kiosk", {
		description: "Publish background activity for a wall screen: /kiosk on <directory>, off, tickets [PREFIX...]",
		icon: "trailcam",
		handler: async (args, ctx) => {
			if (!ctx.sessionModes) return;
			const [word = "", ...rest] = args.trim().split(/\s+/);
			const config = await loadKioskConfig();
			if (word === "")
				return ctx.ui.notify(
					feed
						? `Kiosk on: ${describe(config)} to ${config.directory}.`
						: `Kiosk off${config.directory ? ` (directory ${config.directory})` : ""}. /kiosk on <directory> to start.`,
					"info",
				);
			if (word === "on") {
				if (rest.length > 1) return ctx.ui.notify(usage, "warning");
				const directory = rest[0] ? path.resolve(expandTilde(rest[0])) : config.directory;
				if (!directory) return ctx.ui.notify(usage, "warning");
				if (!start({ ...config, directory }, ctx)) return;
				config.directory = directory;
				config.enabled = true;
				await saveKioskConfig(config);
				return ctx.ui.notify(`Kiosk on: ${describe(config)} to ${directory}.`, "info");
			}
			if (word === "off" && rest.length === 0) {
				config.enabled = false;
				await saveKioskConfig(config);
				stop();
				return ctx.ui.notify("Kiosk off.", "info");
			}
			if (word === "tickets") {
				if (!rest.every(t => PREFIX.test(t)))
					return ctx.ui.notify(`Ticket prefixes look like ENG or DO. ${usage}`, "warning");
				config.tickets = rest.filter(t => t);
				await saveKioskConfig(config);
				if (feed) start(config, ctx);
				return ctx.ui.notify(`Kiosk publishes ${describe(config)}.`, "info");
			}
			ctx.ui.notify(usage, "warning");
		},
	});
}
