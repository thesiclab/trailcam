import { describe, expect, test } from "bun:test";
import { buildModel } from "@thesiclab/trailcam-catalog/build";
import { resolveModelTokenizer } from "@thesiclab/trailcam-catalog/model-tokenizer";
import type { ModelSpec } from "@thesiclab/trailcam-catalog/types";

function spec(id: string): ModelSpec<"openai-completions"> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider: "custom",
		baseUrl: "https://api.example.com/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8_192,
	};
}

describe("resolveModelTokenizer", () => {
	test("routes only tokenizer generations covered by embedded vocabularies", () => {
		expect(resolveModelTokenizer("anthropic/claude-opus-4-7")).toBe("claude-v47");
		expect(resolveModelTokenizer("claude-sonnet-5")).toBe("claude-v5-sonnet");
		expect(resolveModelTokenizer("Qwen/Qwen3.8-27B")).toBe("qwen3");
		expect(resolveModelTokenizer("qwen3-32b")).toBeUndefined();
		expect(resolveModelTokenizer("deepseek-chat")).toBe("deepseek-v3");
		expect(resolveModelTokenizer("deepseek-r1-0528")).toBe("deepseek-v3");
		expect(resolveModelTokenizer("deepseek-r1-distill-qwen-32b")).toBeUndefined();
		expect(resolveModelTokenizer("moonshotai/Kimi-K3")).toBe("kimi-k2");
		expect(resolveModelTokenizer("moonshot-v1-128k")).toBeUndefined();
		expect(resolveModelTokenizer("glm-5.2")).toBe("glm5");
		expect(resolveModelTokenizer("glm-4.7")).toBeUndefined();
		expect(resolveModelTokenizer("gpt-6.1-sol", "openai-codex")).toBe("o200k");
		expect(resolveModelTokenizer("gpt-5.1-codex-max")).toBe("o200k");
		expect(resolveModelTokenizer("openai/gpt-5.5", "openrouter")).toBe("o200k");
		expect(resolveModelTokenizer("gpt-4-turbo")).toBe("cl100k");
		expect(resolveModelTokenizer("gpt-4-0613")).toBe("cl100k");
		expect(resolveModelTokenizer("gpt-3.5-turbo")).toBe("cl100k");
		expect(resolveModelTokenizer("gpt-4.1")).toBeUndefined();
		expect(resolveModelTokenizer("gpt-4o")).toBeUndefined();
		expect(resolveModelTokenizer("gpt-realtime-2.1")).toBeUndefined();
		expect(resolveModelTokenizer("openai/gpt-oss-120b")).toBeUndefined();
		expect(resolveModelTokenizer("yolo")).toBeUndefined();
		expect(resolveModelTokenizer("yolo-auto/yolo", "yolo-auto")).toBe("qwen3");
	});
	test("uses the generic estimate for Gemini ids, including variants and nested gateways", () => {
		expect(resolveModelTokenizer("gemini-2.0-flash-lite-001", "google-vertex")).toBe("o200k-estimate");
		expect(resolveModelTokenizer("openrouter/google/gemini-3.1-flash-lite")).toBe("o200k-estimate");
		expect(resolveModelTokenizer("gemini-4-neon-xhigh")).toBe("o200k-estimate");
		expect(resolveModelTokenizer("gemini-flash-latest")).toBe("o200k-estimate");
	});

	test("routes MiMo, MiniMax text models and the Llama 4 vocabulary's users, not their siblings", () => {
		expect(resolveModelTokenizer("xiaomi/mimo-v2.6-pro", "openrouter")).toBe("qwen2");
		expect(resolveModelTokenizer("mimo-v2-flash")).toBe("qwen2");
		expect(resolveModelTokenizer("minimax/minimax-m3.1-flash", "openrouter")).toBe("minimax");
		expect(resolveModelTokenizer("MiniMax-M4")).toBe("minimax");
		expect(resolveModelTokenizer("minimax/minimax-m4", "openrouter")).toBe("minimax");
		expect(resolveModelTokenizer("MiniMax-M2.7-highspeed")).toBe("minimax");
		expect(resolveModelTokenizer("MiniMaxAI/MiniMax-M1-80k")).toBe("minimax");
		expect(resolveModelTokenizer("minimax-h3")).toBeUndefined();
		expect(resolveModelTokenizer("hailuo-3")).toBeUndefined();
		expect(resolveModelTokenizer("muse-spark-1.3-contributor")).toBe("llama4");
		expect(resolveModelTokenizer("meta/muse-wonder-1.0", "openrouter")).toBe("llama4");
		expect(resolveModelTokenizer("muse-ember")).toBe("llama4");
		expect(resolveModelTokenizer("meta-models/Muse-Glimmer-30B")).toBe("llama4");
		expect(resolveModelTokenizer("meta-llama/llama-4-maverick-17b-128e-instruct", "groq")).toBe("llama4");
		expect(resolveModelTokenizer("meta-llama/llama-3.3-70b-instruct")).toBeUndefined();
	});

	test("uses the generic estimate for Gemma, including local and hosted variants", () => {
		expect(resolveModelTokenizer("gemma3:4b", "ollama")).toBe("o200k-estimate");
		expect(resolveModelTokenizer("google/gemma-4-31B-it")).toBe("o200k-estimate");
		expect(resolveModelTokenizer("Gemma-4-31B-Claude-4.6-Opus-Reasoning-Distilled", "nanogpt")).toBe(
			"o200k-estimate",
		);
	});

	test("buildModel materializes wire-model tokenizer policy and preserves explicit policy", () => {
		expect(buildModel(spec("deepseek-v4-pro")).tokenizer).toBe("deepseek-v3");
		expect(buildModel({ ...spec("alias"), requestModelId: "deepseek-v4-pro" }).tokenizer).toBe("deepseek-v3");
		expect(buildModel({ ...spec("deepseek-v4-pro"), tokenizer: "qwen3" }).tokenizer).toBe("qwen3");
		const alias = { ...spec("gemini-3-flash-preview"), requestModelId: "google/gemini-3.1-pro-preview" };
		expect(buildModel(alias).tokenizer).toBe("o200k-estimate");
		expect(buildModel({ ...alias, tokenizer: "cl100k" }).tokenizer).toBe("cl100k");
		expect(buildModel({ ...alias, requestModelId: "unclassified-wire-id" }).tokenizer).toBeUndefined();
	});
});
