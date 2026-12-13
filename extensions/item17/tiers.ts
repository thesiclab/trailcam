import type { ExtensionUIContext } from "@oh-my-pi/pi-coding-agent";
import { isRecord, operatorApi, requestIdPattern, type Tier } from "./api";

interface TierRow {
  id: string;
  action: string;
  tier: Tier;
  fixed: boolean;
}

interface TierTable {
  rows: TierRow[];
  editable: boolean;
}

const tiers: readonly Tier[] = ["free", "window", "touch"];
const meanings =
  "Free: no approval · Window: requires an open 8h window\nTouch: approval for each request, even during a window";
const tighten = "Tighten immediately";
const loosen = "Request loosening";
const cancel = "Cancel";
const back = "Back to tiers";

function display(value: string): string {
  return value.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, " ").trim();
}

function table(data: unknown): TierTable {
  const invalid = "Invalid approval tier table";
  if (!isRecord(data) || data.v !== 1 || data.ok !== true || !Array.isArray(data.rows))
    throw new Error(invalid);
  const rows: TierRow[] = [];
  const ids = new Set<string>();
  for (const entry of data.rows) {
    if (!isRecord(entry)) throw new Error(invalid);
    const { id, action, tier, fixed } = entry;
    if (
      typeof id !== "string" ||
      !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id) ||
      ids.has(id) ||
      typeof action !== "string" ||
      action.length > 1240 ||
      !display(action) ||
      (tier !== "free" && tier !== "window" && tier !== "touch") ||
      typeof fixed !== "boolean" ||
      (fixed && tier !== "touch")
    )
      throw new Error(invalid);
    ids.add(id);
    rows.push({ id, action, tier, fixed });
  }
  return { rows, editable: data.tier_edit === 1 };
}

export async function showTiers(
  select: NonNullable<ExtensionUIContext["selectLocal"]>,
  notify: ExtensionUIContext["notify"],
  socketPath: string,
  signal: AbortSignal,
  history: { last?: string },
  origin?: string,
): Promise<void> {
  const read = async (lifetime = signal) =>
    table(await operatorApi(socketPath, "tiers", lifetime));
  let submitting = false;
  try {
    let snapshot = await read();
    let result = history.last ? `\nLast tier submission: ${history.last}` : "";
    while (!signal.aborted) {
      // Row identity and the original action are kept separate from display-sanitized labels.
      const labels = snapshot.rows.map((row) => ({
        label: `${row.tier}${row.fixed ? " · fixed" : ""} — ${row.id}`,
        description: display(row.action),
      }));
      const state = snapshot.editable
        ? "Fixed rows cannot be changed."
        : "Browse only: adapter does not advertise tier editing.";
      const picked = await select(
        `Item 17 · Approval tiers\n${meanings}\n${state}${result}\nRows: ${labels.length}`,
        labels.length ? labels : ["Close"],
        {
          signal,
          searchable: labels.length > 0,
          helpText: "Type to search · ↑↓ navigate · Enter select · Esc close",
        },
      );
      const row =
        snapshot.rows[labels.findIndex((option) => option.label === picked)];
      if (!row || signal.aborted) return;
      const heading = `Item 17 · ${row.id}\n${display(row.action)}\nCurrent tier: ${row.tier}`;
      const fromIndex = tiers.indexOf(row.tier);
      const actions = [];
      if (snapshot.editable && !row.fixed) {
        if (fromIndex < tiers.length - 1) actions.push(tighten);
        if (fromIndex > 0) actions.push(loosen);
      }
      const action = await select(
        `${heading}\n${row.fixed ? "Fixed: this row cannot be changed." : meanings}`,
        [...actions, back],
        { signal },
      );
      if (!action || signal.aborted) return;
      if (action === back) continue;
      if (!actions.includes(action)) return;
      const tightening = action === tighten;
      const targets = tightening
        ? tiers.slice(fromIndex + 1)
        : tiers.slice(0, fromIndex);
      const target = await select(
        `${action}\n${row.id}: choose a target (current: ${row.tier})\n${meanings}`,
        [...targets, cancel],
        { signal },
      );
      const to = targets.find((tier) => tier === target);
      if (!to || signal.aborted) return;
      const submit = tightening
        ? "Submit tightening"
        : "Submit loosening request";
      const effect = tightening
        ? "This applies immediately."
        : "The old tier remains until you complete approval on the trusted page.";
      const confirm = await select(
        `${action}\n${row.id}: ${row.tier} → ${to}\n${effect}`,
        [cancel, submit],
        { signal },
      );
      if (confirm !== submit || signal.aborted) return;

      // Catch edits while the selector was open; the service must still compare `from` atomically.
      const fresh = await read();
      if (signal.aborted) return;
      const current = fresh.rows.find((r) => r.id === row.id);
      if (
        !fresh.editable ||
        !current ||
        current.fixed ||
        current.tier !== row.tier ||
        current.action !== row.action
      ) {
        notify(
          "Item 17: the selected row or its restrictions changed. Nothing submitted; reopen /approvals tiers.",
          "warning",
        );
        return;
      }
      submitting = true;
      // After dispatch the adapter can commit even if the operator switches sessions.
      // Keep receipt handling bounded, but independent of the dismissed selector.
      const receipt = AbortSignal.timeout(10000);
      const reply = await operatorApi(
        socketPath,
        { v: 2, row: row.id, from: row.tier, to },
        receipt,
      );
      if (!isRecord(reply) || reply.v !== 1 || reply.ok !== true)
        throw new Error("Invalid tier response");
      if (tightening) {
        if (
          typeof reply.line !== "string" ||
          !reply.line.trim() ||
          "request" in reply ||
          "link" in reply
        ) {
          throw new Error("Invalid immediate tier response");
        }
        snapshot = await read(receipt);
        const updated = snapshot.rows.find((r) => r.id === row.id);
        if (!updated || updated.tier !== to || updated.action !== row.action) {
          history.last = `${row.id}: the table did not confirm the requested tier. Check the trusted approval page before trying again.`;
          notify(`Item 17: ${history.last}`, "warning");
          return;
        }
        result = `\nVerified current tier: ${row.id} — ${updated.tier}.`;
        history.last = result.trim();
        if (signal.aborted) notify(`Item 17: ${result.trim()}`, "info");
        submitting = false;
      } else {
        if (
          typeof reply.request !== "string" ||
          !requestIdPattern.test(reply.request) ||
          typeof reply.link !== "string" ||
          "line" in reply
        )
          throw new Error("Invalid pending tier response");
        const url = origin ? `${origin}/r/${reply.request}` : undefined;
        history.last = `${row.id}: requested ${row.tier} → ${to}; pending approval.${url ? ` ${url}` : ""}`;
        const message = `Item 17 · Loosening requested\n${row.id} remains ${row.tier} pending approval.\nRequest ${reply.request}\n` +
          `Complete on the trusted page with your phone, YubiKey, or existing master recovery.${url ? `\n${url}` : ""}`;
        if (!signal.aborted) await select(message, ["Close"], { signal });
        if (signal.aborted) notify(message, "info");
        return;
      }
    }
  } catch {
    if (submitting || !signal.aborted) {
      if (submitting) history.last = "Tier submission not verified. Check the trusted approval page before trying again.";
      notify(submitting
        ? "Item 17: tier submission not verified. Check the trusted approval page before trying again."
        : `Item 17: approval tiers unavailable. Nothing submitted.${history.last ? ` Last tier submission: ${history.last}` : ""}`,
        "warning");
    }
  }
}
