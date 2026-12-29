import { expect, it } from "bun:test";
import { StreamPaintEncoder } from "@thesiclab/trailcam-coding-agent/stream/paint-encoder";
import { StreamRedactor } from "@thesiclab/trailcam-coding-agent/stream/redactor";

const SIZE = { columns: 80, rows: 24 };

it("StreamPaintEncoder redacts rows and drains viewport deltas and ordered resets", () => {
	const encoder = new StreamPaintEncoder(SIZE, new StreamRedactor([/secret-[a-z]+/g], []));
	const drain = (viewport: string[], reset = false, history: string[] = []) => {
		encoder.push({ history, viewport, reset, alt: false, cursor: null, ...SIZE });
		return encoder.drain();
	};

	expect(drain(["\x1b[31msecret-token\x1b[0m", "two", "three", "four"])).toEqual([
		{ t: "viewport", rows: ["••••••", "two", "three", "four"] },
	]);
	expect(drain(["\x1b[31msecret-token\x1b[0m", "TWO", "three", "four"])).toEqual([
		{ t: "patch", ops: [[1, "TWO"]], rows: 4 },
	]);
	expect(drain(["ONE", "TWO", "THREE", "FOUR"])).toEqual([{ t: "viewport", rows: ["ONE", "TWO", "THREE", "FOUR"] }]);
	expect(drain(["new", "screen"], true, ["old secret-line"])).toEqual([
		{ t: "reset" },
		{ t: "history", rows: ["old ••••••"] },
		{ t: "viewport", rows: ["new", "screen"] },
	]);
	expect(encoder.drain()).toEqual([]);
});
