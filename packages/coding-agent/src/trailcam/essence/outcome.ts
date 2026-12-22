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

const changes = (n: number) => `${n} change${n === 1 ? "" : "s"}`;
/**
 * A recorded proposal's outcome: the edits the companion kept, and whether they were applied.
 * `output` is the model answer the companion has just accepted, so it is valid JSON.
 */
export function recordedOutcome(output: string, skipped: unknown, status: string): [Outcome, string] {
	const parsed: unknown = JSON.parse(output);
	const edits = isRecord(parsed) && Array.isArray(parsed.edits) ? parsed.edits.length : 0;
	const kept = edits - (Array.isArray(skipped) ? skipped.length : 0);
	if (status === "rejected") return ["refused", "you rejected this range before"];
	if (kept <= 0) return ["nothing to learn", "no lasting change in this range"];
	return status === "approved"
		? ["saved", `${changes(kept)} applied; undo in /essence → Changes`]
		: ["proposed", `${changes(kept)} wait for review in /essence → Changes`];
}
