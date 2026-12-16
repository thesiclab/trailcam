import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { SAS_GUIDANCE, type Sas, sasLine, sasNotice } from "./sas";

/** Where the access map's sources are (all optional) and where `access.md` goes; from `access` in site.json. */
export interface AccessSite {
  file: string;
  tiers?: string;
  window?: string;
  lockup?: string;
  doors?: string;
  keep?: string;
  keys?: string;
  /** The shared door client (`<doorTool> <door> METHOD /path`) for a door file without its own `client`. */
  doorTool?: string;
}

export type Tier = "free" | "window" | "touch";
export interface Row {
  id: string;
  area: string;
  action: string;
  tier: Tier;
  fixed: boolean;
}
/** What the read-only probe at door install found: the read it ran, its answer (an HTTP status, or "ok", "failed"
 * or "declared" from a site's own installer), the kind of access and the account the key acts as. */
export interface Probe {
  path?: string;
  status?: number | string;
  account?: string;
  access?: string;
  at?: number;
  note?: string;
}
export interface Door {
  name: string;
  service: string;
  /** Whether the session may call it (`users` has "session", or the file has no `users`). */
  session: boolean;
  /** The session's command for it: the door's `client`, or `<doorTool> <door>`. */
  command?: string;
  /** The door's test read through `command`, when the file names one. */
  read?: string;
  /** Who else calls it, from `users` (crew, jobs, service, or job class names). */
  others: string[];
  routes: string[];
  /** Who the key acts as, as the door file declares it (the probe's answer wins when it has one). */
  account?: string;
  rows: string[];
  limits: string[];
  probe?: Probe;
}
export interface Keep {
  item: string;
  fields: string[];
  deliver: string;
  row?: string;
  neededBy?: string;
}
/** The session hook's own description of Sas Mode (`guard --rules`). */
export interface HookRules {
  adds: string[];
  allows: string[];
  blocks: { what: string; why: string }[];
}
export type Window = { open: false } | { open: true; until: number };
export interface Facts {
  rows: Row[];
  window: Window;
  sas?: Sas;
  rules?: HookRules;
  doors: Door[];
  keep: Keep[];
  keys?: number;
  missing: string[];
}
export interface Learned {
  thing: string;
  line: string;
  date: string;
  basis: string;
}
/** One heading of the map: its generated lines, and the hash a learned line under it was written against. */
interface Thing {
  key: string;
  title: string;
  lines: string[];
  basis: string;
}
export interface Map {
  text: string;
  /** 1-based line of each thing's heading and of each row's first line, for refusal pointers. */
  thingLine: globalThis.Map<string, number>;
  rowLine: globalThis.Map<string, number>;
  lines: string[];
  things: string[];
}

const FILE_MAX = 1 << 20;
const TIERS: readonly string[] = ["free", "window", "touch"];
const POLL_MS = 2000;
const LEARNED_MAX = 10;
const CHANGES_MAX = 10;

const str = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter(str) : []);
const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0, 16);
const code = (s: string) => `\`${s.replaceAll("`", "'")}\``;

function hhmm(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function day(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : undefined;
const objs = (v: unknown): Obj[] => (Array.isArray(v) ? v.map(obj).filter((o): o is Obj => o !== undefined) : []);
const opt = (v: unknown): string | undefined => (str(v) ? v : undefined);
const int = (v: unknown): number | undefined => (Number.isSafeInteger(v) ? (v as number) : undefined);

/** A small JSON object file, else nothing: a missing or unreadable source is reported, never guessed. */
function readJson(file: string | undefined): Obj | undefined {
  if (!file) return;
  try {
    if (fs.statSync(file).size > FILE_MAX) return;
    return obj(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch {
    return;
  }
}

function readRows(doc: Obj | undefined): Row[] | undefined {
  if (!Array.isArray(doc?.rows)) return;
  return objs(doc.rows).flatMap(r =>
    str(r.id) && typeof r.tier === "string" && TIERS.includes(r.tier)
      ? [{ id: r.id, area: opt(r.area) ?? "other", action: opt(r.action) ?? r.id, tier: r.tier as Tier, fixed: r.fixed === true }]
      : [],
  );
}

/** The approval window as the gate reads it: opened, not past `not_after`, and not ended by a later lock up. */
export function readWindow(windowFile: string | undefined, lockupFile: string | undefined, now: number): Window {
  const w = readJson(windowFile);
  const s = Math.floor(now / 1000);
  const opened = int(w?.opened);
  const notAfter = int(w?.not_after);
  if (opened === undefined || notAfter === undefined || opened > s || notAfter <= s) return { open: false };
  const lock = readJson(lockupFile);
  const at = int(lock?.at);
  if (lock !== undefined && !(at !== undefined && opened > at)) return { open: false };
  return { open: true, until: notAfter * 1000 };
}

/** The door files `door add` installed (`<door>.json`: framework docs/doors.md v1, or a site's own door files with
 * `users`, `routes` and `client`) and each one's probe answer. */
function readDoors(dir: string | undefined, tool: string | undefined): Door[] | undefined {
  if (!dir) return;
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter(f => f.endsWith(".json") && !f.endsWith(".probe.json")).sort();
  } catch {
    return;
  }
  const doors: Door[] = [];
  for (const f of names) {
    const d = readJson(path.join(dir, f));
    if (d?.v !== 1) continue;
    const name = opt(d.door) ?? path.basename(f, ".json");
    const p = readJson(path.join(dir, `${name}.probe.json`));
    // `users` (a site's own doors): "session" and who else calls it; without it the session is the caller.
    const users = Array.isArray(d.users) ? strs(d.users) : ["session"];
    // The shared door tool calls doors the framework built (they name an `upstream`); a site's own door names its
    // `client`, or has none (an MCP server's door: the session reaches it through its MCP tools).
    const command = opt(d.client) ?? (tool && str(d.upstream) ? `${tool} ${name}` : undefined);
    const test = obj(d.test);
    doors.push({
      name,
      service: opt(d.service) ?? name,
      session: users.includes("session"),
      command,
      read: command && str(test?.path) ? `${command} ${opt(test.method) ?? "GET"} ${test.path}` : undefined,
      others: users.filter(u => u !== "session"),
      routes: strs(d.routes),
      account: opt(d.account),
      // A row is its id in the tier list, or (framework door files) an object carrying it.
      rows: (Array.isArray(d.rows) ? d.rows : []).flatMap(r => (str(r) ? [r] : str(obj(r)?.id) ? [obj(r)?.id as string] : [])),
      limits: strs(d.limits),
      probe: p && {
        path: opt(p.path),
        status: int(p.status) ?? opt(p.status),
        account: opt(p.account),
        access: opt(p.access),
        // Unix seconds, or (a site's own installer) an ISO time.
        at: int(p.at) ?? (str(p.at) && Number.isFinite(Date.parse(p.at)) ? Math.floor(Date.parse(p.at) / 1000) : undefined),
        note: opt(p.note),
      },
    });
  }
  return doors;
}

function readKeep(doc: Obj | undefined): Keep[] | undefined {
  if (!Array.isArray(doc?.items)) return;
  return objs(doc.items).flatMap(k =>
    str(k.item)
      ? [{ item: k.item, fields: strs(k.fields), deliver: opt(k.deliver) ?? "unknown", row: opt(k.row), neededBy: opt(k.needed_by) }]
      : [],
  );
}

/** The hook's `--rules` answer, else nothing (an older hook answers something else or nothing). */
export function hookRules(wire: string): HookRules | undefined {
  let r: Obj | undefined;
  try {
    r = obj(JSON.parse(wire));
  } catch {
    return;
  }
  const sas = r?.v === 1 ? obj(r.sas) : undefined;
  if (!sas || !Array.isArray(sas.blocks)) return;
  return {
    adds: strs(sas.adds),
    allows: strs(sas.allows),
    blocks: objs(sas.blocks).flatMap(b => (str(b.what) && str(b.why) ? [{ what: b.what, why: b.why }] : [])),
  };
}

/** Ask the configured guard for its Sas Mode rules, bounded; any failure reads as unknown. */
export async function askRules(guard: string[]): Promise<HookRules | undefined> {
  try {
    const child = Bun.spawn([...guard, "--rules"], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const timer = setTimeout(() => child.kill(), 2000);
    const out = await new Response(child.stdout).text();
    clearTimeout(timer);
    return (await child.exited) === 0 ? hookRules(out) : undefined;
  } catch {
    return;
  }
}

/** Every source, read now. `sas` and `rules` come from the caller (a socket and a subprocess). */
export function readFacts(site: AccessSite, sas: Sas | undefined, rules: HookRules | undefined, now = Date.now()): Facts {
  const missing: string[] = [];
  const rows = readRows(readJson(site.tiers));
  if (site.tiers && !rows) missing.push(`the tier list (${site.tiers})`);
  const doors = readDoors(site.doors, site.doorTool);
  if (site.doors && !doors) missing.push(`the doors (${site.doors})`);
  const keep = readKeep(readJson(site.keep));
  if (site.keep && !keep) missing.push(`the vault keep list (${site.keep})`);
  const k = int(readJson(site.keys)?.count);
  return {
    rows: rows ?? [],
    window: readWindow(site.window, site.lockup, now),
    sas,
    rules,
    doors: doors ?? [],
    keep: keep ?? [],
    keys: k !== undefined && k >= 0 ? k : undefined,
    missing,
  };
}

/** One row as the agent should read it: what, its tier, and whether it works now or what unblocks it. */
export function rowLine(f: Facts, id: string): string {
  const row = f.rows.find(r => r.id === id);
  if (!row) return `${code(id)}: not in the tier list, so it counts as Touch: needs a touch each time.`;
  const tier = row.fixed ? "Touch (fixed)" : row.tier[0].toUpperCase() + row.tier.slice(1);
  let now: string;
  if (row.tier === "free") now = "works now";
  else if (row.tier === "touch" || row.fixed)
    now = "needs a touch each time: the operator approves the request in Trailcam";
  else if (f.window.open) now = `works now (the window is open until ${hhmm(f.window.until)})`;
  else now = "needs the approval window (closed): ask the operator to open it (Ctrl+Alt+W or /window), then call again";
  return `${code(row.id)} ${row.action}: ${tier}, ${now}.`;
}

function things(f: Facts): Thing[] {
  const out: Thing[] = [];
  const tierOf = (ids: string[]) => ids.map(id => f.rows.find(r => r.id === id) ?? id);

  const sasLines: string[] = [];
  if (!f.rules) sasLines.push("What Sas Mode allows and blocks: unknown (the session hook does not describe its rules).");
  else {
    const on = f.sas?.on === true;
    for (const a of f.rules.adds) sasLines.push(`${on ? "Adds now" : "Adds when on"}: ${a}`);
    for (const a of f.rules.allows) sasLines.push(`Still works in Sas Mode: ${a}`);
    for (const b of f.rules.blocks)
      sasLines.push(`${on ? "Does not work now (Sas Mode is on)" : "Does not work in Sas Mode"}: ${b.what}. Why: ${b.why}`);
  }
  out.push({ key: "sas", title: "Sas Mode", lines: sasLines, basis: hash(f.rules ?? null) });

  const owned = new Set<string>();
  for (const d of f.doors) {
    const p = d.probe;
    const lines: string[] = [];
    const probe = `the probe${p?.path ? ` of ${code(p.path)}` : ""}${p?.at ? ` at install, ${day(p.at * 1000)}` : " at install"}`;
    const account = p?.account ?? d.account;
    const actsAs = account ? `, acts as ${account}` : "";
    const s = p?.status;
    if (!p) lines.push(`Access: unknown${actsAs}: no probe was recorded at install.`);
    else if (s === "ok" || (typeof s === "number" && s >= 200 && s < 300))
      lines.push(`Access: ${p.access ?? "unknown kind"}${actsAs} (${probe}).`);
    else if (s === "failed" || typeof s === "number")
      lines.push(
        `Access: unknown${actsAs}: ${probe} ${s === "failed" ? `failed${p.note ? ` (${p.note})` : ""}` : `answered ${s}`}.`,
      );
    else lines.push(`Access: ${p.access ?? "unknown kind"}${actsAs}, as declared, not probed${p.note ? ` (${p.note})` : ""}.`);
    const via = d.routes.length ? ` (gateway route ${d.routes.join(", ")})` : "";
    if (!d.session) lines.push(`Use: the session cannot call it; only ${d.others.join(", ") || "nobody"} can${via}.`);
    else if (d.read) lines.push(`Use: ${code(d.read)} (a read; other methods and paths the same way).`);
    else if (d.command) lines.push(`Use: ${code(d.command)} with its own commands.`);
    else lines.push(`Use: no command of its own: the session reaches it through its MCP tools${via}.`);
    if (d.session && d.others.length) lines.push(`Also called by: ${d.others.join(", ")}.`);
    for (const id of d.rows) {
      owned.add(id);
      lines.push(rowLine(f, id));
    }
    for (const l of d.limits) lines.push(`Does not work: ${l}`);
    out.push({ key: `door:${d.name}`, title: d.service, lines, basis: hash([d, tierOf(d.rows)]) });
  }

  const areas = new globalThis.Map<string, Row[]>();
  for (const r of f.rows) if (!owned.has(r.id)) areas.set(r.area, [...(areas.get(r.area) ?? []), r]);
  for (const [area, rows] of [...areas].sort(([a], [b]) => a.localeCompare(b)))
    out.push({ key: `area:${area}`, title: `Actions: ${area}`, lines: rows.map(r => rowLine(f, r.id)), basis: hash(rows) });

  for (const k of f.keep) {
    const fields = k.fields.includes("*") ? "every field" : k.fields.join(", ") || "none listed";
    const lines = [`Fields: ${fields}${k.fields.length > 1 ? ` (${k.fields.length} values)` : ""}.`];
    if (k.deliver === "door-only") lines.push("Does not work: the session cannot read it; only its door uses it.");
    else if (k.deliver === "pipe") lines.push("Delivered by pipe: the value goes into a command, never onto the screen.");
    else lines.push(`Delivered: ${k.deliver}.`);
    if (k.neededBy) lines.push(`Needed by: ${k.neededBy}.`);
    if (k.row) lines.push(rowLine(f, k.row));
    out.push({ key: `vault:${k.item}`, title: `Vault item ${k.item}`, lines, basis: hash([k, tierOf(k.row ? [k.row] : [])]) });
  }
  return out;
}

/** Learned lines still true: one whose thing is gone or changed since it was learned is dropped. */
export function keepLearned(f: Facts, learned: Learned[]): { kept: Learned[]; dropped: Learned[] } {
  const basis = new globalThis.Map(things(f).map(t => [t.key, t.basis]));
  const kept: Learned[] = [];
  const dropped: Learned[] = [];
  for (const l of learned) (basis.get(l.thing) === l.basis ? kept : dropped).push(l);
  return { kept, dropped };
}

/** The basis a new learned line under `thing` is written against, or nothing when the map has no such thing. */
export function basisOf(f: Facts, thing: string): string | undefined {
  return things(f).find(t => t.key === thing)?.basis;
}

/** `access.md`: generated lines per thing, then that thing's learned lines, kept apart and marked. */
export function render(f: Facts, learned: Learned[], now = Date.now()): Map {
  const lines = [
    "# Access map: what I can do right now",
    "",
    `Generated by Trailcam on ${day(now)} at ${hhmm(now)} from the live system. Do not edit it: every change rewrites it.`,
    'Lines marked "learned" are the agent\'s own findings (the `access_note` tool, or a failed door call); one is dropped when the thing it is under changes.',
    "",
    `- ${f.sas ? sasLine(f.sas) : "Sas Mode: unknown (no status)"}.`,
    f.window.open
      ? `- The approval window is open until ${hhmm(f.window.until)}: Window rows work now.`
      : "- The approval window is closed: Window rows need it. Ask the operator to open it (Ctrl+Alt+W or /window).",
  ];
  if (f.keys !== undefined) lines.push(`- Keys exposed in this session: ${f.keys}.`);
  for (const m of f.missing) lines.push(`- Not read: ${m} is missing or unreadable, so this map leaves it out.`);
  const thingLine = new globalThis.Map<string, number>();
  const rowLine = new globalThis.Map<string, number>();
  const all = things(f);
  for (const t of all) {
    lines.push("", `## ${t.title} [${t.key}]`, "");
    thingLine.set(t.key, lines.length - 1);
    for (const l of t.lines) {
      lines.push(`- ${l}`);
      const id = /^`([^`]+)`/.exec(l)?.[1];
      if (id && !rowLine.has(id)) rowLine.set(id, lines.length);
    }
    for (const l of learned.filter(x => x.thing === t.key)) lines.push(`- learned ${l.date}: ${l.line}`);
  }
  return { text: `${lines.join("\n")}\n`, thingLine, rowLine, lines, things: all.map(t => t.key) };
}

/** What changed between two readings, in short phrases for the notice. */
export function changes(a: Facts, b: Facts): string[] {
  const out: string[] = [];
  // The first reading after an unknown one is news either way; later ones only on a change or a renewal.
  const sas = b.sas && (a.sas ? sasNotice(a.sas, b.sas) : sasLine(b.sas));
  if (sas) out.push(sas);
  if (a.window.open !== b.window.open || (a.window.open && b.window.open && a.window.until !== b.window.until))
    out.push(b.window.open ? `the approval window is open until ${hhmm(b.window.until)}` : "the approval window is closed");
  const doorsA = new globalThis.Map(a.doors.map(d => [d.name, d]));
  const doorsB = new globalThis.Map(b.doors.map(d => [d.name, d]));
  for (const [n, d] of doorsB)
    if (!doorsA.has(n)) out.push(`door ${n} added`);
    else if (hash(doorsA.get(n)) !== hash(d)) out.push(`door ${n} changed`);
  for (const n of doorsA.keys()) if (!doorsB.has(n)) out.push(`door ${n} removed`);
  const rowsA = new globalThis.Map(a.rows.map(r => [r.id, r]));
  const rowsB = new globalThis.Map(b.rows.map(r => [r.id, r]));
  for (const [id, r] of rowsB) {
    const o = rowsA.get(id);
    if (!o) out.push(`row ${id} added (${r.tier})`);
    else if (o.tier !== r.tier || o.fixed !== r.fixed) out.push(`row ${id} is ${r.tier} (was ${o.tier})`);
  }
  for (const id of rowsA.keys()) if (!rowsB.has(id)) out.push(`row ${id} removed`);
  const keepA = new Set(a.keep.map(k => hash(k)));
  const keepB = new Set(b.keep.map(k => hash(k)));
  for (const k of b.keep) if (!keepA.has(hash(k))) out.push(`vault item ${k.item} added or changed`);
  for (const k of a.keep) if (!keepB.has(hash(k)) && !b.keep.some(x => x.item === k.item)) out.push(`vault item ${k.item} removed`);
  if (hash(a.rules ?? null) !== hash(b.rules ?? null)) out.push("the Sas Mode rules changed");
  if (a.keys !== b.keys && b.keys !== undefined) out.push(`keys exposed in this session: ${b.keys}`);
  if (hash(a.missing) !== hash(b.missing)) out.push(b.missing.length ? `not read: ${b.missing.join(", ")}` : "every source is read");
  return out;
}

export function summary(f: Facts): string {
  const parts = [
    f.sas ? sasLine(f.sas) : "Sas Mode unknown",
    f.window.open ? `the approval window is open until ${hhmm(f.window.until)}` : "the approval window is closed",
    f.doors.length ? `doors: ${f.doors.map(d => d.name).join(", ")}` : "no doors",
    `${f.keep.length} vault items`,
  ];
  if (f.keys !== undefined) parts.push(`keys exposed: ${f.keys}`);
  return parts.join("; ");
}

function bounded(list: string[]): string {
  return list.length > CHANGES_MAX
    ? `${list.slice(0, CHANGES_MAX).join("; ")}; and ${list.length - CHANGES_MAX} more`
    : list.join("; ");
}

/** The learned lines file beside `access.md`. */
export function learnedFile(site: AccessSite): string {
  return path.join(path.dirname(site.file), "access-learned.json");
}

function loadLearned(file: string): Learned[] {
  return objs(readJson(file)?.lines).flatMap(l =>
    str(l.thing) && str(l.line) && str(l.date) && str(l.basis)
      ? [{ thing: l.thing, line: l.line, date: l.date, basis: l.basis }]
      : [],
  );
}

function writeFile(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** Does this failed call go through a door? Its client (for the shared door tool, followed by the door's name), or
 * the door's name as an MCP server. */
export function doorOf(f: Facts, toolName: string, input: unknown): Door | undefined {
  const text = `${toolName}\n${JSON.stringify(input ?? {})}`;
  return f.doors.find(d => {
    if (toolName.startsWith(`mcp__${d.name}__`)) return true;
    if (!d.session || !d.command) return false;
    const [client, ...rest] = d.command.split(" ");
    const words = [path.basename(client), ...rest].map(w => RegExp.escape(w)).join("\\s+");
    return new RegExp(`(^|[\\s"'/;|&(])${words}(?=$|[\\s"';|&)])`).test(text);
  });
}

export interface AccessMap {
  /** Re-read everything (the hook's rules too), write the file and tell the model: session start, compaction. */
  refresh(): Promise<void>;
  /** Read the sources once; when something changed, rewrite the file and tell the model what changed. */
  check(): Promise<void>;
  /** Add a learned line under a thing; returns an error text when the thing is not in the map. */
  learn(thing: string, line: string): string | undefined;
  /** A failed call: a door call adds a learned line; returns the pointer to append, if the failure has a line. */
  failed(toolName: string, input: Record<string, unknown>, text: string): string | undefined;
  /** The pointer to the map line a refusal is about, if any. */
  pointer(text: string): string | undefined;
  stop(): void;
}

/**
 * Keep `access.md` current: read every source on each poll, rewrite the file and send one short notice when
 * something changed. The hook's rules are asked at refresh (start, compaction), not on every poll.
 */
export function accessMap(
  site: AccessSite,
  rules: () => Promise<HookRules | undefined>,
  sas: () => Promise<Sas | undefined>,
  notice: (line: string) => void,
  pollMs = POLL_MS,
  clock: () => number = Date.now,
): AccessMap {
  const lfile = learnedFile(site);
  let facts: Facts | undefined;
  let map: Map | undefined;
  let hookRule: HookRules | undefined;
  let lastSas: Sas | undefined;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;

  /** Write the map for `next`; returns the learned lines dropped because their thing changed. */
  function write(next: Facts): Learned[] {
    const { kept, dropped } = keepLearned(next, loadLearned(lfile));
    if (dropped.length) writeFile(lfile, `${JSON.stringify({ v: 1, lines: kept }, null, 1)}\n`);
    facts = next;
    map = render(next, kept, clock());
    writeFile(site.file, map.text);
    return dropped;
  }
  const droppedText = (d: Learned[]) => d.map(l => `learned line dropped (${l.thing} changed): ${l.line}`);

  async function read(): Promise<Facts> {
    const s = await sas();
    if (s) lastSas = s;
    return readFacts(site, lastSas, hookRule, clock());
  }

  async function tick() {
    try {
      await self.check();
    } catch {
      // A source that cannot be read this time is read again at the next poll.
    }
    if (stopped) return;
    timer = setTimeout(tick, pollMs);
    timer.unref();
  }

  const self: AccessMap = {
    async refresh() {
      clearTimeout(timer);
      hookRule = await rules();
      const next = await read();
      if (stopped) return;
      const dropped = droppedText(write(next));
      const guidance = next.sas?.on ? ` ${SAS_GUIDANCE}` : "";
      notice(
        `Access map: ${site.file}. Now: ${summary(next)}.${dropped.length ? ` Changed: ${bounded(dropped)}.` : ""} Read it before you say what you can or cannot do; record a new finding with access_note.${guidance}`,
      );
      timer = setTimeout(tick, pollMs);
      timer.unref();
    },
    async check() {
      if (stopped || !facts) return;
      const next = await read();
      const changed = changes(facts, next);
      if (stopped || !changed.length) return;
      const guidance = next.sas?.on && !facts.sas?.on ? ` ${SAS_GUIDANCE}` : "";
      notice(`Access map changed (${site.file}): ${bounded([...changed, ...droppedText(write(next))])}.${guidance}`);
    },
    learn(thing, line) {
      const basis = facts && basisOf(facts, thing);
      if (!facts || !basis) return `No ${thing} in the access map. Things: ${map?.things.join(", ") ?? "none yet"}.`;
      const text = line.replace(/\s+/g, " ").trim().slice(0, 300);
      if (!text) return "The learned line is empty.";
      const all = loadLearned(lfile).filter(l => !(l.thing === thing && l.line === text));
      const mine = [...all.filter(l => l.thing === thing), { thing, line: text, date: day(clock()), basis }];
      const lines = [...all.filter(l => l.thing !== thing), ...mine.slice(-LEARNED_MAX)];
      writeFile(lfile, `${JSON.stringify({ v: 1, lines }, null, 1)}\n`);
      write(facts);
    },
    failed(toolName, input, text) {
      if (!facts) return;
      const door = doorOf(facts, toolName, input);
      if (door) {
        const first = text.split("\n").map(s => s.trim()).find(Boolean)?.slice(0, 200) ?? "no message";
        const command = typeof input.command === "string" ? input.command : toolName;
        self.learn(`door:${door.name}`, `${code(command.replace(/\s+/g, " ").slice(0, 100))} failed: ${first}`);
      }
      return self.pointer(text) ?? (door ? pointerTo(`door:${door.name}`) : undefined);
    },
    pointer(text) {
      if (!map) return;
      if (/\bsas-background\b|^Sas Mode:/m.test(text)) return pointerTo("sas");
      let best: string | undefined;
      for (const id of map.rowLine.keys())
        if ((!best || id.length > best.length) && new RegExp(`(^|[^\\w-])${RegExp.escape(id)}(?![\\w-])`).test(text))
          best = id;
      if (!best) return;
      const n = map.rowLine.get(best) ?? 0;
      return `Access map, ${site.file} line ${n}: ${map.lines[n - 1].slice(2)}`;
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
  return self;

  function pointerTo(thing: string): string | undefined {
    const n = map?.thingLine.get(thing);
    if (!map || !n) return;
    const body = map.lines.slice(n + 1).findIndex(l => !l.startsWith("- "));
    const lines = map.lines.slice(n + 1, body < 0 ? undefined : n + 1 + body).slice(0, 6);
    return `Access map, ${site.file} line ${n}: ${map.lines[n - 1].slice(3)}\n${lines.join("\n")}`;
  }
}
