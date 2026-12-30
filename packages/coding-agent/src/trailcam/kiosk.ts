import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@thesiclab/trailcam-coding-agent";
import {
	expandTilde,
	getAgentDir,
	isEnoent,
	isRecord,
	logger,
	sanitizeText,
	truncate,
} from "@thesiclab/trailcam-utils";
import { signal } from "@thesiclab/trailcam-tui";
import type { WorkFact } from "./work-kiosk";
import type { AsyncJob } from "../async/job-manager";
import { redactCredentialPatterns } from "../secrets/patterns";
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
const MAX_FINISHED = 20;
const MAX_LABEL = 80;
const WORK_TAG = /\[work\]/i;
const TERMINAL: Partial<Record<string, KioskState>> = {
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

interface KioskRow {
	key: string;
	kind: KioskKind;
	/** Ticket ids the job names; empty for `[work]` or when no prefixes are set. */
	ids: string[];
	started: number;
	seen: number;
	state: KioskState;
}

interface ActivityRow extends KioskRow {
	label: string;
	finished: number | null;
	rc: number | null;
}

type KioskJob = Pick<
	AsyncJob,
	"id" | "generation" | "type" | "status" | "intent" | "label" | "startTime" | "endTime" | "process" | "latestDetails"
>;

const singleLine = (text: string): string => sanitizeText(text).replace(/\s+/g, " ").trim();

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

/** Read published labels and outcomes only, using the publisher's directory and file rules. */
export async function readKioskActivity(agentDir: string, signal: AbortSignal): Promise<WorkFact[]> {
	const config = await loadKioskConfig(kioskConfigPath(agentDir));
	if (!config.enabled || !config.directory) return [];
	const dir = openKioskDirectory(config.directory);
	const now = Math.floor(Date.now() / 1000);
	const rows: WorkFact[] = [];
	try {
		const root = process.platform === "linux" ? `/proc/self/fd/${dir}` : config.directory;
		for (const name of await fs.promises.readdir(root)) {
			if (signal.aborted) break;
			if (!FILE.test(name)) continue;
			let f;
			try {
				f = await fs.promises.open(
					path.join(root, name),
					fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
				);
				const stat = await f.stat();
				if (
					!stat.isFile() ||
					!safe(stat, process.getuid!()) ||
					stat.nlink !== 1 ||
					stat.size > 1024 * 1024 ||
					now - stat.mtimeMs / 1000 > DAY
				)
					continue;
				const doc: unknown = JSON.parse(await f.readFile("utf8"));
				if (
					!isRecord(doc) ||
					doc.v !== 2 ||
					name !== `trailcam-kiosk-${doc.session}.json` ||
					typeof doc.updated !== "number" ||
					now - doc.updated > DAY ||
					!Array.isArray(doc.rows)
				)
					continue;
				const labels = new Map<string, string>();
				const exit = new Map<string, number>();
				if (Array.isArray(doc.jobs))
					for (const j of doc.jobs)
						if (isRecord(j) && typeof j.id === "string" && typeof j.rc === "number" && Number.isSafeInteger(j.rc))
							exit.set(j.id, j.rc);
				for (const items of [doc.agents, doc.jobs])
					if (Array.isArray(items))
						for (const item of items)
							if (isRecord(item) && typeof item.id === "string" && typeof item.label === "string")
								labels.set(item.id, item.label);
				for (const item of doc.rows) {
					if (
						!isRecord(item) ||
						typeof item.key !== "string" ||
						typeof item.state !== "string" ||
						!["running", "completed", "failed", "aborted", "unknown"].includes(item.state)
					)
						continue;
					if (item.state !== "running" && (typeof item.seen !== "number" || now - item.seen > DAY)) continue;
					const refs = Array.isArray(item.ids)
						? item.ids.filter((id): id is string => typeof id === "string" && /^[A-Z][A-Z0-9]{0,9}-\d+$/.test(id))
						: [];
					const title = labels.get(item.key) ?? (item.kind === "eval" ? "Evaluation" : "Background job");
					// A directory can still contain files written with an older, broader filter.
					if (
						config.tickets.length &&
						!WORK_TAG.test(title) &&
						!refs.some(id => config.tickets.includes(id.split("-")[0]!))
					)
						continue;
					rows.push({
						id: `feed:${doc.session}:${item.key}`,
						publisher: String(doc.session),
						title: singleLine(title).slice(0, 160),
						refs,
						state: exit.has(item.key) ? `${item.state} · exit ${exit.get(item.key)}` : item.state,
						executing: item.state === "running",
						finished: item.state !== "running",
					});
				}
			} catch (e) {
				if (!isEnoent(e) && !(e instanceof SyntaxError) && (e as NodeJS.ErrnoException).code !== "ELOOP") throw e;
			} finally {
				await f?.close();
			}
		}
	} finally {
		fs.closeSync(dir);
	}
	return rows;
}

// Private correlation only: the wall feed never receives a chat ID or raw helper ID.
const publishedRuns = signal<ReadonlyMap<string, string>>(new Map());
// Current instance first; only this CLI knows which previous feeds belonged to this chat.
const publishers = signal<ReadonlyMap<string, readonly string[]>>(new Map());
export function kioskPublishers(chat: string): readonly string[] | undefined {
	return publishers().get(chat);
}
const helperKey = (chat: string, helper: string) => JSON.stringify([chat, helper]);
export function publishedHelperRun(chat: string, helper: string): string | undefined {
	return publishedRuns().get(helperKey(chat, helper));
}

/** Writes one atomic, versioned activity snapshot per publishing session. */
export class KioskFeed {
	#fd: number;
	#root: string;
	#destination: string;
	#instance = randomUUID().replaceAll("-", "");
	#previous = new Map<string, number>();
	#uid: number;
	#pattern: RegExp | undefined;
	#clock: () => number;
	#rows = new Map<string, ActivityRow>();
	#workers = new Map<string, { key: string; started: number }>();
	#workerSequence = 0;
	#redact: ((label: string) => string) | undefined;
	#expiry: NodeJS.Timeout | undefined;
	#operator = 0;
	#dirty = false;

	/** Throws when the directory is missing or unsafe. */
	constructor(
		directory: string,
		tickets: string[],
		clock = () => Math.floor(Date.now() / 1000),
		redact?: (label: string) => string,
		private readonly chat?: string,
		previous?: KioskFeed,
	) {
		this.#fd = openKioskDirectory(directory);
		this.#uid = process.getuid!();
		this.#clock = clock;
		this.#redact = redact;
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
		if (chat) {
			if (previous?.chat === chat) {
				const cutoff = clock() - DAY;
				for (const [id, seen] of previous.#previous) if (seen > cutoff) this.#previous.set(id, seen);
				const last = Math.max(...Array.from(previous.#rows.values(), row => row.finished ?? -Infinity));
				if (last > cutoff) this.#previous.set(previous.#instance, last);
			}
			publishers.update(old => new Map(old).set(chat, [this.#instance, ...this.#previous.keys()]));
		}
	}

	get file(): string {
		return this.#destination;
	}

	/** Ticket ids for a job, `[]` for unticketed work, or `undefined` when the job is not published. */
	#work(text: string | undefined, assignment: string | undefined): string[] | undefined {
		if (!this.#pattern) return [];
		const description = text ? this.#safeText(text) : "";
		const direct = description.match(this.#pattern);
		if (direct) return [...new Set(direct)].slice(0, 4);
		const instructions = assignment ? this.#safeText(assignment) : "";
		const fallback = new Set(instructions.match(this.#pattern));
		if (fallback.size === 1) return [...fallback]; // mixed assignment references are not proof of ownership
		return WORK_TAG.test(description) || WORK_TAG.test(instructions) ? [] : undefined;
	}

	#key(id: string, kind: KioskKind): string {
		return createHash("sha256").update(`${this.#instance}\0${kind}\0${id}`).digest("hex").slice(0, 32);
	}

	#safeText(text: string): string {
		return redactCredentialPatterns(sanitizeText(this.#redact?.(text) ?? text));
	}

	#label(text: string | undefined, fallback: string): string {
		if (!text) return fallback;
		return truncate(singleLine(this.#safeText(text)), MAX_LABEL) || fallback;
	}

	#finish(row: ActivityRow, state: KioskState, when: number, rc: number | null = null): void {
		row.state = state;
		row.finished = row.seen = when;
		row.rc = rc;
		// Preserve the order of observed finishes even when they share a timestamp.
		this.#rows.delete(row.key);
		this.#rows.set(row.key, row);
		this.#dirty = true;
	}

	#published(helper: string, key: string, running: boolean): void {
		if (!this.chat) return;
		const local = helperKey(this.chat, helper);
		const id = `feed:${this.#instance}:${key}`;
		publishedRuns.update(old => {
			if (!running && old.get(local) !== id) return old;
			const next = new Map(old);
			if (running) next.set(local, id);
			else next.delete(local);
			return next;
		});
	}

	/** Task lifecycle starts and ends; progress can supply a ticket or title missing from the start. */
	event(frame: unknown, progress: boolean): void {
		if (!isRecord(frame)) return;
		const p = progress ? frame.progress : frame;
		if (!isRecord(p) || typeof p.id !== "string" || !p.id || typeof p.status !== "string") return;
		let run = this.#workers.get(p.id);
		if (!run && ((!progress && p.status === "started") || (progress && p.status === "running"))) {
			const now = this.#clock();
			const elapsed = progress && typeof p.durationMs === "number" ? Math.floor(p.durationMs / 1000) : 0;
			run = { key: this.#key(`${this.#workerSequence++}:${p.id}`, "worker"), started: now - elapsed };
			this.#workers.set(p.id, run);
		}
		if (!run) return;
		const row = this.#rows.get(run.key);
		const terminal = !progress && Object.hasOwn(TERMINAL, p.status) ? TERMINAL[p.status] : undefined;
		if (terminal) {
			this.#workers.delete(p.id);
			if (!row) return;
			this.#finish(row, terminal, this.#clock());
			this.#published(p.id, run.key, false);
		} else if ((!progress && p.status === "started") || (progress && (p.status === "running" || row))) {
			// A title can land as late as the final progress frame, whose status is no longer `running`.
			const description = typeof p.description === "string" ? p.description : undefined;
			const assignment = typeof frame.assignment === "string" ? frame.assignment : undefined;
			const ids = this.#work(description, assignment);
			if (!ids) return;
			const title = description === assignment || description === frame.task ? undefined : description;
			if (!row) {
				this.#published(p.id, run.key, true);
				this.#rows.set(run.key, {
					key: run.key,
					kind: "worker",
					ids,
					label: this.#label(title, "Sub-agent"),
					started: run.started,
					seen: run.started,
					finished: null,
					state: "running",
					rc: null,
				});
				this.#dirty = true;
			} else {
				const label = this.#label(title, row.label);
				const moved = ids.length > 0 && String(ids) !== String(row.ids);
				if (!moved && label === row.label) return;
				if (moved) row.ids = ids;
				row.label = label;
				this.#dirty = true;
			}
		} else return;
		this.#flush();
	}

	/** A job became visible or settled on the owning session's background job manager. */
	job(job: KioskJob, retired = false): void {
		if (job.type !== "bash" && job.type !== "eval") return;
		const key = this.#key(`${job.generation}:${job.id}`, job.type);
		const row = this.#rows.get(key);
		if (retired) {
			if (row?.finished !== null) return;
			this.#rows.delete(key);
			this.#dirty = true;
		} else if (row?.finished === null) {
			if (job.endTime === undefined) return;
			this.#finish(
				row,
				TERMINAL[job.status] ?? "unknown",
				Math.floor(job.endTime / 1000),
				job.latestDetails?.exitCode,
			);
		} else if (!row) {
			const ids = this.#work(job.intent, undefined);
			if (!ids) return;
			const intent = job.intent && singleLine(job.intent);
			const command = intent && job.process?.command ? singleLine(job.process.command) : undefined;
			const started = Math.floor(job.startTime / 1000);
			const finished = job.endTime === undefined ? null : Math.floor(job.endTime / 1000);
			if (finished !== null && this.#clock() - finished >= DAY) return;
			this.#rows.set(key, {
				key,
				kind: job.type,
				ids,
				label: this.#label(
					intent && intent !== job.label && !(command && intent.includes(command)) ? intent : undefined,
					job.type === "bash" ? "Shell job" : "Evaluation",
				),
				started,
				seen: finished ?? started,
				finished,
				state: finished === null ? "running" : (TERMINAL[job.status] ?? "unknown"),
				rc: finished === null ? null : (job.latestDetails?.exitCode ?? null),
			});
			this.#dirty = true;
		} else return;
		this.#flush();
	}

	#prune(now: number): number | undefined {
		const finished: { key: string; time: number }[] = [];
		let oldest = Infinity;
		for (const row of this.#rows.values()) {
			if (row.finished === null) continue;
			if (now - row.finished >= DAY) {
				this.#rows.delete(row.key);
				this.#dirty = true;
			} else finished.push({ key: row.key, time: row.finished });
		}
		const excess = Math.max(0, finished.length - MAX_FINISHED);
		if (excess > 0) {
			finished.sort((a, b) => a.time - b.time);
			for (let i = 0; i < excess; i++) this.#rows.delete(finished[i].key);
			this.#dirty = true;
		}
		for (let i = excess; i < finished.length; i++) oldest = Math.min(oldest, finished[i].time);
		return oldest === Infinity ? undefined : oldest;
	}

	/** The operator typed a message. */
	input(): void {
		this.#operator = this.#clock();
		this.#dirty = true;
		this.#flush();
	}

	/** Readers filter on the ticket or `[work]` that admitted the entry, so the label must carry it. */
	#tagged(label: string, ids: string[]): string {
		if (!this.#pattern) return label;
		if (!ids.length) return WORK_TAG.test(label) ? label : `[work] ${label}`;
		const missing = ids.filter(id => !label.includes(id));
		return missing.length ? `${missing.join(" ")} ${label}` : label;
	}

	#flush(): void {
		const now = this.#clock();
		const oldest = this.#prune(now);
		if (!this.#dirty) return;
		const rows: KioskRow[] = [];
		const agents: { id: string; label: string; started: number; finished: number | null; state: KioskState }[] = [];
		const jobs: { id: string; label: string; started: number; finished: number | null; rc: number | null }[] = [];
		for (const { key, kind, ids, started, seen, state, label, finished, rc } of this.#rows.values()) {
			rows.push({ key, kind, ids, started, seen, state });
			if (kind === "worker") agents.push({ id: key, label: this.#tagged(label, ids), started, finished, state });
			if (kind === "bash") jobs.push({ id: key, label: this.#tagged(label, ids), started, finished, rc });
		}
		const doc = { v: 2, session: this.#instance, updated: now, agents, jobs, operator: this.#operator, rows };
		const st = fs.lstatSync(this.#destination, { throwIfNoEntry: false });
		if (st && (!st.isFile() || !safe(st, this.#uid) || st.nlink !== 1)) throw new Error("unsafe activity file");
		const tmp = `${this.#root}/.trailcam-${randomUUID()}`;
		const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = fs.constants;
		const out = fs.openSync(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o640);
		try {
			try {
				fs.fchmodSync(out, 0o640);
				fs.writeFileSync(out, JSON.stringify(doc));
			} finally {
				fs.closeSync(out);
			}
			fs.renameSync(tmp, this.#destination);
			this.#dirty = false;
		} catch (error) {
			fs.unlinkSync(tmp);
			throw error;
		}
		clearTimeout(this.#expiry);
		this.#expiry =
			oldest === undefined
				? undefined
				: setTimeout(
						() => {
							try {
								this.#flush();
							} catch (error) {
								logger.warn("Kiosk: cannot expire finished activity", { error: String(error) });
							}
						},
						(oldest + DAY - now) * 1000,
					).unref();
	}

	/** End tracking without claiming an exit status for unobserved work. */
	close(): void {
		try {
			const now = this.#clock();
			for (const row of this.#rows.values()) {
				if (row.finished !== null) continue;
				if (row.kind === "worker") this.#finish(row, "unknown", now);
				else this.#rows.delete(row.key);
				this.#dirty = true;
			}
			this.#flush();
		} finally {
			if (this.chat && kioskPublishers(this.chat)?.[0] === this.#instance) {
				const next = new Map(publishers.peek());
				next.delete(this.chat);
				publishers.set(next);
			}
			for (const [helper, run] of this.#workers) this.#published(helper, run.key, false);
			clearTimeout(this.#expiry);
			fs.closeSync(this.#fd);
		}
	}
}

const usage = "Usage: /kiosk [on <directory> | off | tickets [PREFIX...]]";

/** `/kiosk`: publish this session's background activity to a directory a wall screen or dashboard reads. */
export function kiosk(pi: ExtensionAPI): void {
	let feed: KioskFeed | undefined;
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
		for (const off of unsubscribe) off();
		unsubscribe = [];
		attempt(f => f.close());
		feed = undefined;
	};

	const start = (config: KioskConfig, ctx: ExtensionContext): boolean => {
		const previous = feed;
		stop();
		notify = (message, type) => ctx.ui.notify(message, type);
		warned = false;
		try {
			feed = new KioskFeed(
				config.directory,
				config.tickets,
				undefined,
				ctx.redactJobLabel,
				ctx.sessionManager.getSessionId(),
				previous,
			);
		} catch (error) {
			ctx.ui.notify(`Kiosk: cannot use ${config.directory}: ${(error as Error).message}`, "error");
			return false;
		}
		unsubscribe = [
			pi.events.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, frame => attempt(f => f.event(frame, false))),
			pi.events.on(TASK_SUBAGENT_PROGRESS_CHANNEL, frame => attempt(f => f.event(frame, true))),
		];
		const offJobs = ctx.watchBackgroundJobs?.((job, retired) => attempt(f => f.job(job, retired)));
		if (offJobs) unsubscribe.push(offJobs);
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
