import { describe, expect, test } from "bun:test";
import { fixtureModel } from "./helpers/ucatalog1";
import { buildModel } from "@thesiclab/trailcam-catalog/build";
import type { ModelSpec } from "@thesiclab/trailcam-catalog/types";

// A model that only live discovery knows arrives text-only, non-reasoning,
// unpriced and without limits; the rules must restore the model card.
//   https://platform.claude.com/docs/en/models/opus-5-6/overview
//   https://platform.claude.com/docs/en/models/sonnet-5-6/overview
function discovered(id: string): ModelSpec<"anthropic-messages"> {
	return fixtureModel(id, "anthropic-messages", "anthropic", {
		baseUrl: "https://api.anthropic.com",
		reasoning: false,
		contextWindow: null,
		maxTokens: null,
	});
}

describe("anthropic Claude 5.6 discovered rows", () => {
	test.each([
		["claude-opus-5-6", { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }],
		["claude-sonnet-5-6", { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }],
	] as const)("%s resolves to its model card", (id, cost) => {
		const built = buildModel(discovered(id));
		expect(built).toMatchObject({
			reasoning: true,
			input: ["text", "image"],
			contextWindow: 1_000_000,
			maxTokens: 128_000,
			cost,
		});
		expect(built.thinking).toMatchObject({
			mode: "anthropic-adaptive",
			efforts: ["low", "medium", "high", "xhigh", "max"],
			defaultLevel: "medium",
			requiresEffort: true,
		});
	});

	test("only Sonnet 5.5 accepts between_tools thinking", () => {
		expect(buildModel(discovered("claude-sonnet-5-5")).compat.supportsBetweenToolsThinking).toBe(true);
		expect(buildModel(discovered("claude-sonnet-5-6")).compat.supportsBetweenToolsThinking).toBe(false);
	});
});
