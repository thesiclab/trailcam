import type { ExtensionCornerCard, ExtensionUIContext } from "@thesiclab/trailcam-coding-agent";
import { isRecord, type Operation, operatorApi, requestIdPattern } from "./api";
import { type Sas, SAS_OFF, type SasWatch, sasAlreadyOn, sasLength } from "./sas";

interface Review {
	id: string;
	who: string;
	operation: string;
	tier: "window" | "touch";
}
export interface Queue {
	at: number;
	window_until: number | null;
	reviews: Review[];
}
/** What the approval service asks the desk YubiKey to sign right now (its signers.json). */
export interface Asking {
	what: "approval" | "sas_on" | "sas_renew";
	request: string | null;
	text: string;
}
const now = () => Math.floor(Date.now() / 1000);
const unavailable = "Item 17: approval state unavailable";
const RESULT_MS = 15000;
const text = (v: unknown, max: number): v is string =>
	typeof v === "string" && v.length > 0 && v.length <= max && !/[\p{C}\p{Zl}\p{Zp}]/u.test(v);

/** Validate the whole snapshot before showing it; absence means resolved only on a complete reading. */
export function reading(data: unknown, time = now()): Queue | undefined {
	if (
		!isRecord(data) ||
		data.v !== 1 ||
		data.ok !== true ||
		typeof data.at !== "number" ||
		!Number.isSafeInteger(data.at) ||
		data.at > time ||
		time - data.at > 60 ||
		!(data.window_until === null || Number.isSafeInteger(data.window_until)) ||
		!Array.isArray(data.reviews) ||
		data.reviews.length > 205
	)
		return;
	const ids = new Set<string>();
	for (const r of data.reviews) {
		if (
			!isRecord(r) ||
			typeof r.id !== "string" ||
			!requestIdPattern.test(r.id) ||
			ids.has(r.id) ||
			!text(r.who, 120) ||
			!text(r.operation, 1240) ||
			(r.tier !== "window" && r.tier !== "touch")
		)
			return;
		ids.add(r.id);
	}
	return data as unknown as Queue;
}

/** The key's current job from a fresh signers.json, else nothing (a stale or malformed file asks nothing). */
export function asking(data: unknown, time = now()): Asking | undefined {
	if (
		!isRecord(data) ||
		data.v !== 1 ||
		!Number.isSafeInteger(data.at) ||
		(data.at as number) > time + 5 ||
		time - (data.at as number) > 60 ||
		!isRecord(data.asking)
	)
		return;
	const a = data.asking;
	if (
		(a.what !== "approval" && a.what !== "sas_on" && a.what !== "sas_renew") ||
		!(a.request === null || (typeof a.request === "string" && requestIdPattern.test(a.request))) ||
		!text(a.text, 120)
	)
		return;
	return { what: a.what, request: a.request, text: a.text };
}

function windowText(q: Queue) {
	return q.window_until && q.window_until > now()
		? `Window open until ${new Date(q.window_until * 1000).toLocaleTimeString()}.`
		: "Window closed.";
}
export function approvalsText(q: Queue | undefined) {
	if (!q || now() - q.at > 60) return unavailable;
	return [
		`Item 17: ${q.reviews.length ? `${q.reviews.length} waiting` : "nothing waits for approval"}. ${windowText(q)}`,
		...q.reviews.map(r => `${r.who} · ${r.tier} · ${r.operation}`),
	].join("\n");
}

type Tone = NonNullable<ExtensionCornerCard["tone"]>;
export interface Outcome {
	word: "approved" | "refused" | "expired";
	tone: Tone;
}

/** The approved / refused / expired word for a request's state from /api/status, else none (still waiting). */
export function outcome(data: unknown, id: string): Outcome | undefined {
	if (!isRecord(data) || data.ok !== true || data.request !== id) return;
	if (data.state === "refused") return { word: "refused", tone: "error" };
	if (data.state === "expired") return { word: "expired", tone: "warning" };
	if (["ok", "granted", "window", "used"].includes(data.state as string)) return { word: "approved", tone: "success" };
}

/** A request of this session that was answered, or ran out, and when Trailcam saw it. */
export interface Decided {
	at: number;
	operation: string;
	word: Outcome["word"];
}
const DECIDED_MAX = 20;

type UI = Pick<ExtensionUIContext, "setCornerCards" | "notify" | "setStatus">;

/**
 * The one-line cards at the top right: what the YubiKey signs now, then results, then the other waiting requests.
 * All card text comes from the approval service, never from the model.
 */
export class OperatorQueue {
	current?: Queue;
	/** Newest first. */
	readonly decided: Decided[] = [];
	#asking?: Asking;
	#sasPending?: "on" | "renew";
	#seen = new Map<string, Review>();
	#results: { card: ExtensionCornerCard; until: number }[] = [];
	#status?: string;
	#drawn = "";
	#stopped = false;
	constructor(
		private ui: UI,
		private status: (id: string) => Promise<unknown>,
	) {}
	/** The request the YubiKey is asked to sign now, if any. */
	get showing(): string | undefined {
		return this.#asking?.request ?? undefined;
	}
	update(q?: Queue, key?: Asking) {
		this.current = q;
		this.#asking = key;
		const nextStatus = q ? `Item 17: ${q.reviews.length} waiting · ${windowText(q)}` : unavailable;
		if (nextStatus !== this.#status) this.ui.setStatus("item17", (this.#status = nextStatus));
		if (q) {
			for (const r of q.reviews) this.#seen.set(r.id, r);
			for (const [id, r] of this.#seen)
				if (!q.reviews.some(x => x.id === id)) {
					this.#seen.delete(id);
					void this.#settle(r);
				}
		}
		this.draw();
	}
	async #settle(r: Review) {
		let result: Outcome | undefined;
		try {
			result = outcome(await this.status(r.id), r.id);
		} catch {
			/* unknown is not a result */
		}
		if (!result || this.#stopped) return;
		this.decided.unshift({ at: Date.now(), operation: r.operation, word: result.word });
		this.decided.length = Math.min(this.decided.length, DECIDED_MAX);
		this.result(`${r.operation} — ${result.word}`, result.tone);
	}
	result(textLine: string, tone: Tone) {
		this.#results.unshift({ card: { text: textLine, tone }, until: Date.now() + RESULT_MS });
		this.draw();
	}
	set sasPending(on: "on" | "renew" | undefined) {
		this.#sasPending = on;
		this.draw();
	}
	draw() {
		if (this.#stopped) return;
		const time = Date.now();
		this.#results = this.#results.filter(r => r.until > time);
		const cards: ExtensionCornerCard[] = [];
		const key = this.#asking;
		if (key) cards.push({ text: `${key.text} — touch YubiKey`, tone: "warning" });
		else if (this.#sasPending) cards.push({ text: `Sas Mode ${this.#sasPending} — touch YubiKey`, tone: "warning" });
		cards.push(...this.#results.map(r => r.card));
		for (const r of this.current?.reviews ?? [])
			if (r.id !== key?.request) cards.push({ text: `${r.operation} — waiting`, tone: "info" });
		const drawn = cards.map(c => `${c.tone}\0${c.text}`).join("\n");
		if (drawn === this.#drawn) return;
		this.#drawn = drawn;
		this.ui.setCornerCards?.("item17", cards);
	}
	stop() {
		this.current = undefined;
		this.ui.setCornerCards?.("item17", undefined);
		this.ui.setStatus("item17", undefined);
		this.#stopped = true;
	}
}

export interface OperatorMonitor {
	queue: OperatorQueue;
	requestWindow(): Promise<void>;
	sas(action: "on" | "off" | "renew", minutes?: number): Promise<void>;
	stop(): void;
}

export function monitor(
	origin: string,
	ui: UI,
	api: (origin: string, operation: Operation, signal: AbortSignal) => Promise<unknown> = operatorApi,
	{
		signers,
		status,
		watch,
		updated,
	}: {
		signers?: string;
		status?: () => Promise<Sas | undefined>;
		watch?: SasWatch;
		/** Called after every poll, answered or not. */
		updated?: () => void;
	} = {},
): OperatorMonitor {
	const life = new AbortController();
	const queue = new OperatorQueue(ui, id => api(origin, { status: id }, life.signal));
	let timer: NodeJS.Timeout | undefined;
	let starting = false;
	const requestSas = async (operation: Operation) => {
		const reply = await api(origin, operation, life.signal).catch(() => undefined);
		return isRecord(reply) && reply.v === 1 ? reply : undefined;
	};
	const sasError = (reply: Record<string, unknown> | undefined, fallback: string) =>
		queue.result(
			text(reply?.message, 240) ? reply.message : reply?.error === "sas_off" ? SAS_OFF : fallback,
			"error",
		);
	let sasBusy = false;
	async function tick() {
		let q: Queue | undefined;
		let key: Asking | undefined;
		try {
			q = reading(await api(origin, "reviews", life.signal));
		} catch {
			/* unavailable, never a decision */
		}
		if (signers)
			try {
				key = asking(await Bun.file(signers).json());
			} catch {
				/* no file: the key is asked nothing */
			}
		if (life.signal.aborted) return;
		queue.update(q, key);
		updated?.();
		timer = setTimeout(tick, 1000);
		timer.unref();
	}
	void tick();
	return {
		queue,
		async requestWindow() {
			if (starting || life.signal.aborted) return;
			if (queue.current?.window_until && queue.current.window_until > now() && now() - queue.current.at <= 60) {
				ui.notify(windowText(queue.current), "info");
				return;
			}
			starting = true;
			try {
				const reply = await api(origin, "window/begin", life.signal);
				if (life.signal.aborted) return;
				if (
					!isRecord(reply) ||
					reply.v !== 1 ||
					reply.ok !== true ||
					typeof reply.request !== "string" ||
					!requestIdPattern.test(reply.request)
				)
					throw new Error();
			} catch {
				if (!life.signal.aborted) ui.notify("Item 17: window request not confirmed.", "warning");
			} finally {
				starting = false;
			}
		},
		async sas(action, minutes) {
			if (sasBusy || life.signal.aborted) return;
			sasBusy = true;
			try {
				if (action === "off") {
					const reply = await requestSas("sas/off");
					if (life.signal.aborted) return;
					if (reply?.ok === true) queue.result("Sas Mode off", "success");
					else sasError(reply, "Sas Mode off — failed");
					return;
				}
				const current = await status?.();
				if (life.signal.aborted) return;
				if (action === "on" && current?.on) return ui.notify(sasAlreadyOn(current.until), "info");
				if (action === "renew" && current?.on === false) return ui.notify(SAS_OFF, "info");

				const keys = await requestSas("sas/keys");
				if (life.signal.aborted) return;
				if (keys?.ok !== true) return sasError(keys, `Sas Mode ${action} — could not read YubiKeys`);
				const max = keys.max_minutes;
				if (
					minutes !== undefined &&
					typeof max === "number" &&
					Number.isSafeInteger(max) &&
					max > 0 &&
					minutes > max
				)
					return ui.notify(`Sas Mode can be on for at most ${sasLength(max)}`, "warning");
				const desk =
					Array.isArray(keys.credentials) &&
					keys.credentials.find(
						(c): c is { id: string } =>
							isRecord(c) &&
							typeof c.id === "string" &&
							(c.policy === "desk-touch" || c.policy === "desk-touch-uv"),
					);
				if (!desk) return queue.result(`Sas Mode ${action} — no YubiKey set up`, "error");

				queue.sasPending = action;
				watch?.beginTouch();
				const reply = await requestSas({ sas: action, credential: desk.id, minutes });
				queue.sasPending = undefined;
				if (life.signal.aborted) return;
				const until = reply?.until;
				const confirmed = reply?.ok === true;
				watch?.endTouch(
					confirmed,
					typeof until === "number" && Number.isSafeInteger(until) && until > 0 && until <= 8.64e12
						? until * 1000
						: undefined,
				);
				if (confirmed) queue.result(action === "on" ? "Sas Mode on" : "Sas Mode renewed", "success");
				else sasError(reply, `Sas Mode ${action} — refused`);
			} finally {
				sasBusy = false;
			}
		},
		stop() {
			life.abort();
			clearTimeout(timer);
			queue.stop();
		},
	};
}
