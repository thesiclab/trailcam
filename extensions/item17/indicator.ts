import { setTimeout as wait } from "node:timers/promises";
import type { ExtensionCornerCard, ExtensionUIContext } from "@oh-my-pi/pi-coding-agent";
import { isRecord, operatorApi, requestIdPattern } from "./api";
import {
  operatorSasReading, type Sas, sasAlreadyOn, sasLength, SAS_OFF, SAS_UPGRADE, sasUntil,
} from "./sas";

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
  what: "approval" | "sas_on";
  request: string | null;
  text: string;
}
const now = () => Math.floor(Date.now() / 1000);
const unavailable = "Item 17: approval state unavailable";
const RESULT_MS = 15000;
const text = (v: unknown, max: number): v is string =>
  typeof v === "string" &&
  v.length > 0 &&
  v.length <= max &&
  !/[\p{C}\p{Zl}\p{Zp}]/u.test(v);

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
    (a.what !== "approval" && a.what !== "sas_on") ||
    !(a.request === null || (typeof a.request === "string" && requestIdPattern.test(a.request))) ||
    !text(a.text, 120)
  )
    return;
  return { what: a.what, request: a.request, text: a.text };
}

function windowText(until: number | null) {
  return until && until > now()
    ? `Window open until ${new Date(until * 1000).toLocaleTimeString()}.`
    : "Window closed.";
}
export function approvalsText(q: Queue | undefined) {
  if (!q || now() - q.at > 60) return unavailable;
  return [
    `Item 17: ${q.reviews.length ? `${q.reviews.length} waiting` : "nothing waits for approval"}. ${windowText(q.window_until)}`,
    ...q.reviews.map((r) => `${r.who} · ${r.tier} · ${r.operation}`),
  ].join("\n");
}

type Tone = NonNullable<ExtensionCornerCard["tone"]>;
export interface Outcome {
  word: "approved" | "refused" | "expired";
  tone: Tone;
}

/** The approved / refused / expired word for a request's status, else none (still waiting). */
export function outcome(data: unknown, id: string): Outcome | undefined {
  if (!isRecord(data) || data.ok !== true || data.request !== id) return;
  if (data.state === "refused") return { word: "refused", tone: "error" };
  if (data.state === "expired") return { word: "expired", tone: "warning" };
  if (["ok", "granted", "window", "used"].includes(data.state as string)) return { word: "approved", tone: "success" };
}

type UI = Pick<ExtensionUIContext, "setCornerCards" | "notify" | "setStatus">;

/**
 * The one-line cards at the top right: what the YubiKey signs now, then results, then the other waiting requests.
 * All card text comes from the approval service, never from the model.
 */
export class OperatorQueue {
  current?: Queue;
  #asking?: Asking;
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
    const nextStatus = q ? `Item 17: ${q.reviews.length} waiting · ${windowText(q.window_until)}` : unavailable;
    if (nextStatus !== this.#status) this.ui.setStatus("item17", (this.#status = nextStatus));
    if (q) {
      for (const r of q.reviews) this.#seen.set(r.id, r);
      for (const [id, r] of this.#seen)
        if (!q.reviews.some((x) => x.id === id)) {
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
    if (result && !this.#stopped) this.result(`${r.operation} — ${result.word}`, result.tone);
  }
  result(textLine: string, tone: Tone) {
    this.#results.unshift({ card: { text: textLine, tone }, until: Date.now() + RESULT_MS });
    this.draw();
  }
  draw() {
    if (this.#stopped) return;
    const time = Date.now();
    this.#results = this.#results.filter((r) => r.until > time);
    const cards: ExtensionCornerCard[] = [];
    const key = this.#asking;
    if (key) cards.push({ text: `${key.text} — touch YubiKey`, tone: "warning" });
    cards.push(...this.#results.map((r) => r.card));
    for (const r of this.current?.reviews ?? [])
      if (r.id !== key?.request) cards.push({ text: `${r.operation} — waiting`, tone: "info" });
    const drawn = cards.map((c) => `${c.tone}\0${c.text}`).join("\n");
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
  sasStatus(): Promise<Sas | undefined>;
  sas(action: "on" | "off" | "renew", minutes?: number): Promise<void>;
  stop(): void;
}

export function monitor(
  socketPath: string,
  ui: UI,
  signers?: string,
): OperatorMonitor {
  const life = new AbortController();
  const status = (id: string) => operatorApi(socketPath, { status: id }, life.signal);
  const queue = new OperatorQueue(ui, status);
  const sasStatus = () => operatorApi(socketPath, "sas/status", life.signal).then(operatorSasReading, () => undefined);
  let timer: NodeJS.Timeout | undefined;
  let starting = false;
  let sasBusy = false;
  async function tick() {
    let q: Queue | undefined;
    let key: Asking | undefined;
    try {
      q = reading(await operatorApi(socketPath, "reviews", life.signal));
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
    timer = setTimeout(tick, 1000);
    timer.unref();
  }
  void tick();
  return {
    queue,
    sasStatus,
    async requestWindow() {
      if (starting || life.signal.aborted) return;
      if (queue.current?.window_until && queue.current.window_until > now() && now() - queue.current.at <= 60) {
        ui.notify(windowText(queue.current.window_until), "info");
        return;
      }
      starting = true;
      try {
        const reply = await operatorApi(socketPath, "window/begin", life.signal);
        if (life.signal.aborted) return;
        if (!isRecord(reply) || reply.v !== 1 || reply.ok !== true) throw new Error();
        if (typeof reply.window_until === "number" && Number.isSafeInteger(reply.window_until) && reply.window_until > now()) {
          ui.notify(windowText(reply.window_until), "info");
        } else if (typeof reply.request !== "string" || !requestIdPattern.test(reply.request)) {
          throw new Error();
        }
      } catch {
        if (!life.signal.aborted) ui.notify("Item 17: window request not confirmed.", "warning");
      } finally {
        starting = false;
      }
    },
    async sas(action, minutes) {
      if (life.signal.aborted) return;
      if (action === "off") {
        const reply = await operatorApi(socketPath, "sas/off", life.signal).catch(() => undefined);
        if (life.signal.aborted) return;
        if (isRecord(reply) && reply.v === 1 && reply.ok === true) queue.result("Sas Mode off", "success");
        else queue.result("Sas Mode off — failed", "error");
        return;
      }
      if (sasBusy) return;
      sasBusy = true;
      try {
        const current = await sasStatus();
        if (life.signal.aborted) return;
        if (!current) throw new Error("Invalid Sas Mode state");
        if (action === "on" && current.on)
          return queue.result(sasAlreadyOn(current.until, !!current.lengths), "info");
        if (action === "renew" && !current.on) return ui.notify(SAS_OFF, "info");
        const lengths = current.lengths;
        if (!lengths && (action === "renew" || minutes !== undefined)) return ui.notify(SAS_UPGRADE, "warning");
        if (minutes !== undefined) {
          if (!Number.isSafeInteger(minutes)) return ui.notify("Sas Mode length must be a whole number of minutes.", "warning");
          if (lengths && minutes < lengths.min)
            return ui.notify(`Sas Mode length must be at least ${sasLength(lengths.min)}.`, "warning");
          if (lengths && minutes > lengths.max)
            return ui.notify(`Sas Mode length can be at most ${sasLength(lengths.max)}.`, "warning");
        }

        const devices = await operatorApi(socketPath, "sas/devices", life.signal);
        if (life.signal.aborted) return;
        if (!isRecord(devices) || devices.v !== 1) throw new Error("Invalid Sas Mode devices");
        let credential: string | undefined;
        if (devices.ok === true && Array.isArray(devices.devices)) {
          const desk = devices.devices.find(
            (entry): entry is { id: string } =>
              isRecord(entry) && text(entry.id, 2048) && entry.policy === "desk-touch",
          );
          if (!desk) return queue.result(`Sas Mode ${action} — no desk YubiKey set up`, "error");
          credential = desk.id;
        } else if (devices.ok !== false || devices.reason !== "not_eligible" || devices.text !== "Sas Mode does not use a vault") {
          return queue.result(`Sas Mode ${action} — could not read YubiKeys`, "error");
        }
        const reply = await operatorApi(socketPath, { sas: action, credential, minutes }, life.signal);
        if (life.signal.aborted) return;
        if (isRecord(reply) && reply.v === 1 && reply.ok === false) {
          if (reply.reason === "sas_on") return queue.result(sasAlreadyOn(sasUntil(reply.until), !!lengths), "info");
          if (reply.reason === "sas_off") return ui.notify(SAS_OFF, "info");
          if (reply.reason === "length_invalid" || reply.reason === "length_below_min" || reply.reason === "length_over_max")
            return ui.notify(text(reply.text, 200) ? reply.text : "Sas Mode length was refused.", "warning");
          return queue.result(`Sas Mode ${action} — refused`, "error");
        }
        if (
          !isRecord(reply) ||
          reply.v !== 1 ||
          reply.ok !== true ||
          typeof reply.request !== "string" ||
          !requestIdPattern.test(reply.request) ||
          (reply.card !== "full" && reply.card !== "short") ||
          typeof reply.text !== "string" ||
          !reply.text.trim()
        ) throw new Error("Invalid Sas Mode request");

        // The first card can span several lines; corner cards are single-line and truncate.
        ui.notify(reply.text.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ch => ch === "\n" ? ch : " "), "info");
        while (!life.signal.aborted) {
          const state = await status(reply.request);
          if (life.signal.aborted) return;
          if (
            !isRecord(state) ||
            state.v !== 1 ||
            state.ok !== true ||
            state.request !== reply.request ||
            typeof state.state !== "string"
          )
            throw new Error("Invalid Sas Mode status");
          if (state.state === "ok") return queue.result(action === "on" ? "Sas Mode on" : "Sas Mode renewed", "success");
          if (state.state === "refused" || state.state === "expired")
            return queue.result(`Sas Mode ${action} — refused`, "error");
          await wait(1000, undefined, { signal: life.signal, ref: false });
        }
      } catch {
        if (!life.signal.aborted) ui.notify(unavailable, "warning");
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
