import { createConnection } from "node:net";

/** Sas Mode as the credential service reports it; `until` is a wall-clock time in ms. */
export type Sas = { on: false } | { on: true; until: number };

export const DEFAULT_SAS_RENEW_SHORTCUT = "ctrl+alt+r";
export const SAS_OFF = "Sas Mode is off; use /sas on";

/** `undefined` means use the framework default; `null` means the operator entered an invalid length. */
export function parseSasLength(length?: string): number | null | undefined {
	if (length === undefined) return;
	const match = /^(\d+)([mh])?$/i.exec(length);
	if (!match || match[0] !== length) return null;
	const minutes = Number(match[1]) * (match[2]?.toLowerCase() === "h" ? 60 : 1);
	return Number.isSafeInteger(minutes) && minutes > 0 ? minutes : null;
}

export function sasLength(minutes: number): string {
	const hours = Math.floor(minutes / 60);
	const rest = minutes % 60;
	return hours ? `${hours} h${rest ? ` ${rest} min` : ""}` : `${rest} min`;
}

const POLL_MS = 2000;
const TIMEOUT_MS = 250;
// A lease renewed between two polls moves its end by far more than the poll jitter.
const RENEWED_MS = 60_000;
const WARNING_MS = 10 * 60_000;
const STATUS_JITTER_MS = 2_000;

/** One reply from the status socket, else nothing (a partial, stale or malformed reply tells nothing). */
export function sasReading(wire: string, at = Date.now()): Sas | undefined {
	let s;
	try {
		s = JSON.parse(wire);
	} catch {
		return;
	}
	if (!s || typeof s !== "object" || !Number.isSafeInteger(s.valid_for_ms) || s.valid_for_ms <= 0) return;
	if (s.mode === "locked" && s.seconds_left == null) return { on: false };
	if (s.mode === "active" && Number.isFinite(s.seconds_left) && s.seconds_left > 0 && s.seconds_left <= 86400)
		return { on: true, until: at + s.seconds_left * 1000 };
}

export function hhmm(at: number): string {
	const d = new Date(at);
	return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function sasLine(s: Sas): string {
	return s.on ? `Sas Mode is ON (until ${hhmm(s.until)})` : "Sas Mode is OFF";
}

export function sasAlreadyOn(until: number): string {
	return `Sas Mode is already on until ${hhmm(until)}; use /sas renew`;
}

export const SAS_GUIDANCE =
	"For the operator's authorized request, use the existing Sas capabilities before handing work back. " +
	"If the normal path is unavailable, check for an authorized Sas path. Do not ask again for approval already given, " +
	"rewrite installed software to get access, or disable enforcement. If still blocked, report the exact blocker.";

/** The line to tell the model, if any: a change, a renewal, or Sas Mode already on at the first reading. */
export function sasNotice(last: Sas | undefined, next: Sas): string | undefined {
	if (last === undefined) return next.on ? sasLine(next) : undefined;
	if (last.on !== next.on || (last.on && next.on && next.until > last.until + RENEWED_MS)) return sasLine(next);
}

/** One bounded, receive-only exchange with the status socket; any failure reads as nothing. */
export function sampleSas(socketPath: string): Promise<string> {
	const { promise, resolve } = Promise.withResolvers<string>();
	let text = "";
	const socket = createConnection({ path: socketPath });
	const finish = (result: string) => {
		clearTimeout(timer);
		socket.destroy();
		resolve(result);
	};
	const timer = setTimeout(() => finish(""), TIMEOUT_MS);
	socket.on("data", (chunk: Buffer) => {
		if (text.length + chunk.length > 256) finish("");
		else text += chunk.toString("latin1");
	});
	socket.once("end", () => finish(text));
	socket.once("error", () => finish(""));
	return promise;
}

export interface SasWatch {
	/** Wait for the first sample, then return the last known lease for the access map. */
	status(): Promise<Sas | undefined>;
	/** What the last poll or touch said; nothing while the status socket gives no valid answer. */
	current(): Sas | undefined;
	beginTouch(): void;
	endTouch(ok: boolean, until?: number): void;
	stop(): void;
}

/** Combine status polls and desk receipts so a lease produces one session line and one expiry warning. */
export function watchSas(
	notice: (line: string) => void,
	sample: (() => Promise<string>) | undefined,
	{
		pollMs = POLL_MS,
		warning,
		clock = Date.now,
		announceInitial = true,
	}: {
		pollMs?: number;
		warning?: (line: string) => void;
		clock?: () => number;
		announceInitial?: boolean;
	} = {},
): SasWatch {
	let last: Sas | undefined;
	let current: Sas | undefined;
	let warned = false;
	let touching = false;
	let generation = 0;
	let stopped = false;
	let timer: NodeJS.Timeout | undefined;
	let receipt: { until: number; seenAt: number } | undefined;
	let awaitingExpiry = false;

	function update(next: Sas, confirmed = false, silent = false) {
		const line = confirmed || (!announceInitial && last === undefined) ? sasLine(next) : sasNotice(last, next);
		if (last === undefined || line) {
			last = next;
			warned = false;
		}
		if (line && !silent) notice(next.on ? `${line}. ${SAS_GUIDANCE}` : line);
	}

	async function poll(firstSample = false) {
		if (!sample) return;
		const started = generation;
		const wire = await sample();
		if (stopped) return;
		if (started === generation) {
			const at = clock();
			const next = sasReading(wire, at);
			// The broker's status may lag a receipt briefly. Do not announce the old lease a second time.
			const settled =
				!receipt ||
				at - receipt.seenAt > 2 * pollMs ||
				(next?.on && Math.abs(next.until - receipt.until) <= STATUS_JITTER_MS);
			if (!next || settled) current = next;
			// While a touch is pending its receipt makes the announcement; only the shown state follows the socket.
			if (next && !touching) {
				if (settled) {
					receipt = undefined;
					// Older receipts omit `until`. Wait for the status socket to show a different lease.
					const renewed =
						awaitingExpiry && next.on && (!last?.on || Math.abs(last.until - next.until) > STATUS_JITTER_MS);
					if (renewed || !next.on) awaitingExpiry = false;
					update(next, renewed, firstSample && !announceInitial);
				}
				const remaining = last?.on ? last.until - at : 0;
				if (!warned && last?.on && remaining > 0 && remaining <= WARNING_MS) {
					warned = true;
					warning?.(`Sas Mode ends at ${hhmm(last.until)} (10 min). /sas renew to extend.`);
				}
			}
		}
		timer = setTimeout(poll, pollMs);
		timer.unref();
	}

	const first = poll(true);
	return {
		async status() {
			await first;
			return last;
		},
		current: () => current,
		beginTouch() {
			touching = true;
			generation++;
		},
		endTouch(ok, until) {
			touching = false;
			generation++;
			if (stopped || !ok) return;
			awaitingExpiry = until === undefined;
			if (until === undefined) return;
			receipt = { until, seenAt: clock() };
			// Without a status socket nothing would later say that this lease ended early.
			if (sample) current = { on: true, until };
			update({ on: true, until }, true);
		},
		stop() {
			stopped = true;
			clearTimeout(timer);
		},
	};
}
