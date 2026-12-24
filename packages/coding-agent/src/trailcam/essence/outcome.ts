import { isRecord } from "@oh-my-pi/pi-utils";
import type { ExtensionContext } from "../../extensibility/extensions/types";

export type Outcome = "saved" | "proposed" | "refused" | "failed" | "nothing to learn";
const KEY = "essence-learning";
const SHOWN_MS = 30_000;
const tones = {
	saved: "success",
	proposed: "info",
	"nothing to learn": "info",
	refused: "warning",
	failed: "error",
} as const;
let dismiss: (() => void) | undefined;

/**
 * One quiet corner card per learning run, never focused: it goes at the next key press or after 30 seconds.
 * Learning runs only in the interactive terminal, which has corner cards.
 */
export function showOutcome(ctx: ExtensionContext, outcome: Outcome, reason: string): void {
	const ui = ctx.ui;
	if (!ui.setCornerCards) return;
	dismiss?.();
	const text = `Essence learning: ${outcome} · ${reason}`.replace(/[\p{Cc}\p{Cf}]/gu, "�");
	ui.setCornerCards(KEY, [{ text, tone: tones[outcome] }]);
	const done = () => {
		clearTimeout(timer);
		off();
		ui.setCornerCards?.(KEY, undefined);
		if (dismiss === done) dismiss = undefined;
	};
	const timer = setTimeout(done, SHOWN_MS);
	timer.unref?.();
	// Never consumes the key: the press still reaches the composer.
	const off = ui.onTerminalInput(() => {
		done();
		return undefined;
	});
	dismiss = done;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const changes = (n: number) => plural(n, "change");
/** "1 change, 2 corrections, 1 ambiguous fact": learned facts by label (Essence 3.11.0 and later). */
function byLabel(facts: readonly Record<string, unknown>[]): string[] {
	const counts = new Map<string, number>();
	for (const f of facts) if (typeof f.label === "string") counts.set(f.label, (counts.get(f.label) ?? 0) + 1);
	return [...counts].map(([label, n]) => plural(n, label === "ambiguous" ? "ambiguous fact" : label));
}
/**
 * A recorded proposal's outcome: the edits the companion kept, and whether they were applied.
 * `output` is the model answer the companion has just accepted, so it is valid JSON; `reply` is its record reply.
 * With Essence 3.11.0 the reply lists each learned fact with its label and whether it waits for review, and
 * `remembered` counts the "remember this" messages saved before the model ran.
 */
export function recordedOutcome(output: string, reply: unknown, status: string, remembered = 0): [Outcome, string] {
	const parsed: unknown = JSON.parse(output);
	const r = isRecord(reply) ? reply : {};
	const edits = isRecord(parsed) && Array.isArray(parsed.edits) ? parsed.edits.length : 0;
	// Essence with cards: a lesson the agent must first ask about changed nothing.
	const kept = [r.skipped, r.ask].reduce<number>((n, left) => n - (Array.isArray(left) ? left.length : 0), edits);
	if (status === "rejected") return ["refused", "you rejected this range before"];
	const facts = Array.isArray(r.facts) ? r.facts.filter(isRecord) : [];
	if (!facts.length && !remembered) {
		if (kept <= 0) return ["nothing to learn", "no lasting change in this range"];
		return status === "approved"
			? ["saved", `${changes(kept)} applied; undo in /essence → Changes`]
			: ["proposed", `${changes(kept)} wait for review in /essence → Changes`];
	}
	const applied = facts.filter(f => f.held !== true);
	const held = facts.filter(f => f.held === true);
	const learned = [...byLabel(applied), ...(kept > 0 ? [plural(kept, "landscape edit")] : [])];
	const parts = remembered ? [`remember this saved${remembered > 1 ? ` ×${remembered}` : ""}`] : [];
	if (learned.length) parts.push(`${learned.join(", ")} ${status === "approved" ? "applied" : "wait for review"}`);
	if (held.length) parts.push(`${byLabel(held).join(", ")} wait${held.length === 1 ? "s" : ""} for review`);
	const outcome: Outcome =
		remembered || (learned.length && status === "approved")
			? "saved"
			: learned.length || held.length
				? "proposed"
				: "nothing to learn";
	if (outcome === "nothing to learn") return [outcome, "no lasting change in this range"];
	return [
		outcome,
		`${parts.join("; ")}; ${outcome === "saved" && !held.length ? "undo" : "see"} in /essence → Changes`,
	];
}
