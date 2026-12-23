import { afterEach, expect, it, vi } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import * as bundledCatalog from "@oh-my-pi/pi-catalog/models";
import { anthropicModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";

afterEach(() => {
	vi.restoreAllMocks();
});

it("discovers /v1/models from a bare host and merges vision for bundled and unbundled Claude", async () => {
	const baseUrl = "https://api.anthropic.com";
	const catalog = "https://catalog.stencil.so/models.json.zstd";
	const bundled = "claude-opus-5";
	const fresh = "claude-test-vision-1";
	const requests: string[] = [];
	const fetch: FetchImpl = async input => {
		const url = String(input);
		requests.push(url);
		if (url === `${baseUrl}/v1/models`)
			return Response.json({ data: [bundled, fresh].map(id => ({ type: "model", id, display_name: id })) });
		if (url === catalog)
			return Response.json({
				anthropic: {
					models: {
						[fresh]: { tool_call: true, reasoning: true, modalities: { input: ["text", "image"] } },
					},
				},
			});
		return new Response(null, { status: 404 });
	};
	const models = await anthropicModelManagerOptions({ apiKey: "sk-ant-test", baseUrl, fetch }).fetchDynamicModels?.();
	expect(requests.sort()).toEqual([`${baseUrl}/v1/models`, catalog]);
	for (const id of [bundled, fresh]) {
		expect(models?.find(model => model.id === id)).toMatchObject({ baseUrl, input: ["text", "image"] });
	}
});

<<<<<<< 34a41d25cd597ece2ce9bab347c38bdbe5443b56
it("discovers provider models without contacting the shared catalog when it is disabled", async () => {
	const previous = process.env.PI_MODELS_CATALOG_URL;
	process.env.PI_MODELS_CATALOG_URL = "";
	try {
		const requests: string[] = [];
		const fetch: FetchImpl = async input => {
			requests.push(String(input));
			return Response.json({ data: [{ id: "claude-test", type: "model", display_name: "Test Claude" }] });
		};
		const models = await anthropicModelManagerOptions({ apiKey: "sk-ant-test", fetch }).fetchDynamicModels?.();
		expect(requests).toEqual(["https://api.anthropic.com/v1/models"]);
		expect(models?.find(model => model.id === "claude-test")?.name).toBe("Test Claude");
	} finally {
		if (previous === undefined) delete process.env.PI_MODELS_CATALOG_URL;
		else process.env.PI_MODELS_CATALOG_URL = previous;
	}
=======
it("keeps a bundled Claude model text-only when /v1/models reports image input", async () => {
	const [model] = bundledCatalog.getBundledModels("anthropic");
	vi.spyOn(bundledCatalog, "getBundledModels").mockReturnValue([{ ...model!, input: ["text"] }]);
	const fetch: FetchImpl = async input =>
		String(input).endsWith("/v1/models")
			? Response.json({
					data: [{ type: "model", id: model!.id, capabilities: { image_input: { supported: true } } }],
				})
			: new Response(null, { status: 404 });
	const models = await anthropicModelManagerOptions({ apiKey: "sk-ant-test", fetch }).fetchDynamicModels?.();
	expect(models?.map(({ id, input }) => ({ id, input }))).toEqual([{ id: model!.id, input: ["text"] }]);
});

it("fills the limits and image input no catalog has yet from /v1/models", async () => {
	const baseUrl = "https://api.anthropic.com";
	const bundled = "claude-opus-5";
	const unlisted = "claude-test-unlisted-1";
	const partial = "claude-test-partial-1";
	const textOnly = "claude-test-text-1";
	const ruled = "claude-fable-5-9";
	const fetch: FetchImpl = async input => {
		if (String(input) !== `${baseUrl}/v1/models`)
			return Response.json({
				anthropic: { models: { [partial]: { tool_call: true, limit: { context: 600_000 } } } },
			});
		return Response.json({
			data: [bundled, unlisted, partial, textOnly, ruled].map(id => ({
				type: "model",
				id,
				display_name: id,
				max_input_tokens: 700_000,
				max_tokens: 90_000,
				capabilities: { image_input: { supported: id !== textOnly } },
			})),
		});
	};
	const models = await anthropicModelManagerOptions({ apiKey: "sk-ant-test", baseUrl, fetch }).fetchDynamicModels?.();
	const reported = { contextWindow: 700_000, maxTokens: 90_000, input: ["text", "image"] };
	expect(models?.find(model => model.id === unlisted)).toMatchObject(reported);
	expect(models?.find(model => model.id === textOnly)).toMatchObject({ ...reported, input: ["text"] });
	// models.dev lists this one without modalities or an output limit.
	expect(models?.find(model => model.id === partial)).toMatchObject({ ...reported, contextWindow: 600_000 });
	// Limits omp states itself, in a bundled row or a rule, outrank the endpoint's.
	const own = { contextWindow: 1_000_000, maxTokens: 128_000 };
	expect(models?.find(model => model.id === bundled)).toMatchObject(own);
	expect(buildModel(models!.find(model => model.id === ruled)!)).toMatchObject(own);
>>>>>>> 6259f6795b7c0f28665ff973957047270044e850
});
