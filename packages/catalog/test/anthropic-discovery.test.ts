import { expect, it } from "bun:test";
import { anthropicModelManagerOptions } from "@thesiclab/trailcam-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@thesiclab/trailcam-catalog/types";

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
});
