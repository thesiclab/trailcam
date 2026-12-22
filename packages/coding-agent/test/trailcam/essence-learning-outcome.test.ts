import { expect, test } from "bun:test";
import type {
	ExtensionContext,
	ExtensionCornerCard,
	TerminalInputHandler,
} from "../../src/extensibility/extensions/types";
import { recordedOutcome, showOutcome } from "../../src/trailcam/essence/outcome";

const output = (edits: number) => JSON.stringify({ schemaVersion: 2, requestHash: "h", edits: Array(edits).fill({}) });

test("a recorded range reports saved, proposed, refused or nothing to learn with its reason", () => {
	expect(recordedOutcome(output(2), {}, "approved")).toEqual([
		"saved",
		"2 changes applied; undo in /essence → Changes",
	]);
	expect(recordedOutcome(output(1), undefined, "pending")).toEqual([
		"proposed",
		"1 change wait for review in /essence → Changes",
	]);
	// Edits the companion skipped (old text no longer found) were not learned.
	expect(recordedOutcome(output(1), { skipped: [{ index: 0, reason: "old text not found" }] }, "approved")).toEqual([
		"nothing to learn",
		"no lasting change in this range",
	]);
	expect(recordedOutcome(output(0), {}, "pending")).toEqual(["nothing to learn", "no lasting change in this range"]);
	expect(recordedOutcome(output(1), {}, "rejected")).toEqual(["refused", "you rejected this range before"]);
});

test("with Essence 3.11.0 the card names each fact's label and says which wait for review", () => {
	const facts = [
		{ label: "change", held: false },
		{ label: "correction", held: false },
		{ label: "ambiguous", held: true },
	];
	expect(recordedOutcome(output(0), { facts }, "approved", 1)).toEqual([
		"saved",
		"remember this saved; 1 change, 1 correction applied; 1 ambiguous fact waits for review; see in /essence → Changes",
	]);
	expect(recordedOutcome(output(0), { facts: [facts[2]] }, "pending")).toEqual([
		"proposed",
		"1 ambiguous fact waits for review; see in /essence → Changes",
	]);
	expect(recordedOutcome(output(0), {}, "pending", 1)).toEqual([
		"saved",
		"remember this saved; undo in /essence → Changes",
	]);
});

test("the outcome card is quiet: it never consumes a key and goes at the next key press or the next outcome", () => {
	const cards: (readonly ExtensionCornerCard[] | undefined)[] = [];
	const handlers = new Set<TerminalInputHandler>();
	const ctx = {
		ui: {
			setCornerCards: (key: string, shown: readonly ExtensionCornerCard[] | undefined) => {
				expect(key).toBe("essence-learning");
				cards.push(shown);
			},
			onTerminalInput: (h: TerminalInputHandler) => {
				handlers.add(h);
				return () => handlers.delete(h);
			},
		},
	} as unknown as ExtensionContext;
	showOutcome(ctx, "saved", "1 change applied");
	expect(cards.at(-1)).toEqual([{ text: "Essence learning: saved · 1 change applied", tone: "success" }]);
	showOutcome(ctx, "failed", "provider (provider_failure)\u0007");
	expect(cards.at(-1)).toEqual([{ text: "Essence learning: failed · provider (provider_failure)�", tone: "error" }]);
	expect(handlers.size).toBe(1);
	const [press] = handlers;
	expect(press!("x")).toBeUndefined();
	expect(cards.at(-1)).toBeUndefined();
	expect(handlers.size).toBe(0);
});
