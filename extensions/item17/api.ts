import { createConnection } from "node:net";
import * as path from "node:path";

export type Tier = "free" | "window" | "touch";
export interface TierChange {
  v: 2;
  row: string;
  from: Tier;
  to: Tier;
}

export const requestIdPattern = /^q[0-9]{14}-[0-9a-f]{8}$/;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isAbsolutePath(value: unknown): value is string {
  return typeof value === "string" && path.isAbsolute(value) && !value.includes("\0");
}

const emptyBodyOps = ["reviews", "window/begin", "tiers", "sas/devices", "sas/off", "sas/status"] as const;

/** The terminal can read state, begin requests, and turn Sas Mode off, but never signs a request itself. */
export type Operation =
  | (typeof emptyBodyOps)[number]
  | { status: string }
  | { sas: "on" | "renew"; credential?: string; minutes?: number }
  | TierChange;

/** Send one line and read only the first reply line, bounded in both time and bytes. */
export async function socketJsonLine(
  socketPath: string,
  line: string,
  maxBytes: number,
  signal: AbortSignal,
): Promise<unknown> {
  if (!isAbsolutePath(socketPath)) throw new Error("Invalid socket path");
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
  deadline.throwIfAborted();
  const answer = Promise.withResolvers<Buffer>();
  const socket = createConnection({ path: socketPath });
  const abort = () => answer.reject(deadline.reason);
  deadline.addEventListener("abort", abort, { once: true });
  const chunks: Buffer[] = [];
  let size = 0;
  socket.once("connect", () => socket.write(`${line}\n`));
  socket.on("data", (chunk: Buffer) => {
    const end = chunk.indexOf(0x0a);
    size += end < 0 ? chunk.length : end;
    if (size > maxBytes) {
      answer.reject(new Error("Oversize socket reply"));
    } else if (end < 0) {
      chunks.push(chunk);
    } else {
      const last = chunk.subarray(0, end);
      if (chunks.length) chunks.push(last);
      answer.resolve(chunks.length ? Buffer.concat(chunks, size) : last);
    }
  });
  socket.on("error", answer.reject);
  socket.once("close", () => answer.reject(new Error("Socket closed without a complete reply")));
  try {
    const bytes = await answer.promise;
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } finally {
    deadline.removeEventListener("abort", abort);
    socket.destroy();
  }
}

export async function operatorApi(
  socketPath: string,
  operation: Operation,
  signal: AbortSignal,
): Promise<unknown> {
  let op: string;
  let body: Record<string, unknown>;
  if (typeof operation === "string") {
    if (!emptyBodyOps.includes(operation)) throw new Error("Unsupported approval operation");
    op = operation;
    body = {};
  } else if ("status" in operation) {
    if (!requestIdPattern.test(operation.status)) throw new Error("Unsupported approval operation");
    op = "status";
    body = { request: operation.status };
  } else if ("sas" in operation) {
    op = operation.sas === "on" ? "sas/begin" : "sas/renew";
    body = { credential_id: operation.credential, minutes: operation.minutes };
  } else {
    op = "tier/begin";
    body = { v: 2, row: operation.row, from: operation.from, to: operation.to };
  }
  const line = JSON.stringify({ v: 1, op, body });
  if (Buffer.byteLength(line) + 1 > 64 * 1024) throw new Error("Oversize approval request");
  return socketJsonLine(socketPath, line, 512 * 1024, signal);
}
