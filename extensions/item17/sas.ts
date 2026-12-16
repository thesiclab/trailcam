import { createConnection } from "node:net";
import { isRecord } from "./api";

interface Lengths {
  min: number;
  default: number;
  max: number;
}

/** Sas Mode as reported by the status service; `until` is a wall-clock time in ms. */
export type Sas = ({ on: false } | { on: true; until: number }) & { lengths?: Lengths };

export const DEFAULT_SAS_RENEW_SHORTCUT = "ctrl+alt+r";
export const SAS_OFF = "Sas Mode is off; use /sas on";
export const SAS_UPGRADE = "Item 17: this framework does not report Sas Mode duration limits. Update it to renew or choose a length.";

/** `undefined` selects the framework default; `null` is invalid input. */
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

const positiveInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

export function sasUntil(value: unknown): number | undefined {
  return positiveInt(value) && value <= 8.64e12 ? value * 1000 : undefined;
}

/** A pre-renewal reply still supplies the lease state, but advertises no duration controls. */
export function operatorSasReading(data: unknown): Sas | undefined {
  if (!isRecord(data) || data.v !== 1 || data.ok !== true) return;
  const { min_minutes: min, default_minutes: standard, max_minutes: max } = data;
  const lengths = positiveInt(min) && positiveInt(standard) && positiveInt(max) && min <= standard && standard <= max
    ? { min, default: standard, max }
    : undefined;
  const extra = lengths ? { lengths } : {};
  if (data.on === false && data.until === null) return { on: false, ...extra };
  const until = sasUntil(data.until);
  if (data.on === true && until !== undefined) return { on: true, until, ...extra };
}

const POLL_MS = 2000;
const TIMEOUT_MS = 250;
// A lease renewed between two polls moves its end by far more than the poll jitter.
const RENEWED_MS = 60_000;
const WARNING_MS = 10 * 60_000;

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

export function sasAlreadyOn(until: number | undefined, renewable: boolean): string {
  return `Sas Mode is already on${until === undefined ? "" : ` until ${hhmm(until)}`}${renewable ? "; use /sas renew" : ""}`;
}

/** The line to tell the model, if any: a change, a renewal, or Sas Mode already on at the first reading. */
export function sasNotice(last: Sas | undefined, next: Sas): string | undefined {
  if (last === undefined) return next.on ? sasLine(next) : undefined;
  if (last.on !== next.on || (last.on && next.on && (
    // The framework projects a boottime deadline to integer wall-clock seconds; it can round by one second.
    last.lengths && next.lengths ? Math.abs(next.until - last.until) > 1000 : next.until > last.until + RENEWED_MS
  ))) return sasLine(next);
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

/** Poll Sas Mode and call `notice` with one short line whenever the model should hear of a change. */
export function watchSas(
  notice: (line: string) => void,
  sample: () => Promise<string | Sas | undefined>,
  pollMs = POLL_MS,
  warning?: (line: string) => void,
) {
  let last: Sas | undefined;
  let warned = false;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  async function poll() {
    const value = await sample();
    const next = typeof value === "string" ? sasReading(value) : value;
    if (stopped) return;
    if (next) {
      const line = sasNotice(last, next);
      if (!last || line) warned = false;
      if (!last || line || !last.lengths || !next.lengths) last = next;
      if (line) notice(line);
      if (!warned && warning && next.on && next.lengths) {
        const remaining = next.until - Date.now();
        if (remaining > 0 && remaining <= WARNING_MS) {
          warned = true;
          warning(`Sas Mode ends at ${hhmm(next.until)} (10 min). /sas renew to extend.`);
        }
      }
    }
    timer = setTimeout(poll, pollMs);
    timer.unref();
  }
  const first = poll();
  return {
    async status() {
      await first;
      return last;
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
