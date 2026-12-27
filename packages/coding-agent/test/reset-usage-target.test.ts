import { describe, expect, it } from "bun:test";
import { parseResetUsageTarget } from "../src/slash-commands/helpers/reset-usage";

describe("saved-reset targets", () => {
	it("resolves provider aliases", () => {
		expect(parseResetUsageTarget("codex/Active", "/usage reset")).toEqual({
			provider: "openai-codex",
			account: "active",
		});
	});

	it("lists every reset provider when the provider is unknown", () => {
		const parsed = parseResetUsageTarget("gemini/1", "/usage reset");
		expect(parsed).toEqual({
			error: 'Unknown reset provider "gemini". Use anthropic or openai-codex.',
		});
	});
});
