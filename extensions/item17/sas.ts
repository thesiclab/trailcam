import { createConnection } from "node:net";

/** Sas Mode as the credential status socket reports it; `until` is a wall-clock time in ms. */
export type Sas = { on: false } | { on: true; until: number };

const POLL_MS = 2000;
const TIMEOUT_MS = 250;
// A lease renewed between two polls moves its end by far more than the poll jitter.
const RENEWED_MS = 60_000;

export const SAS_GUIDANCE =
  "For the operator's authorized request, use the existing Sas capabilities before handing work back. " +
  "If the normal path is unavailable, check for an authorized Sas path. Do not ask again for approval already given, " +
  "rewrite installed software to get access, or disable enforcement. If still blocked, report the exact blocker.";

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

export function sasLine(s: Sas): string {
  if (!s.on) return "Sas Mode is OFF";
  const d = new Date(s.until);
  const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return `Sas Mode is ON (until ${hhmm})`;
}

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

/** Poll Sas Mode and call `notice` with one short line whenever the model should hear of a change. */
export function watchSas(
  notice: (line: string) => void,
  sample: () => Promise<string>,
  pollMs = POLL_MS,
): () => void {
  let last: Sas | undefined;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  async function poll() {
    const next = sasReading(await sample());
    if (stopped) return;
    if (next) {
      const line = sasNotice(last, next);
      last = next;
      if (line) notice(next.on ? `${line}. ${SAS_GUIDANCE}` : line);
    }
    timer = setTimeout(poll, pollMs);
    timer.unref();
  }
  void poll();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
