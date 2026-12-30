import { expect, test } from "bun:test";
import { convertAnthropicMessages } from "@thesiclab/trailcam-ai/providers/anthropic";
import { convertMessages } from "@thesiclab/trailcam-ai/providers/google-shared";
import type { Context, Model, ToolCall } from "@thesiclab/trailcam-ai/types";
import { dispatchReceipts } from "@thesiclab/trailcam-ai/utils/dispatch-receipt";
import { transportFetch } from "@thesiclab/trailcam-ai/utils/transport-fetch";
import { withEnv } from "../../../ai/test/helpers";
import { bedrockTestModel } from "../../../ai/test/helpers/bedrock-stream";
import { assistantMessage, toolResult } from "../../../ai/test/helpers/tai8";
import { bedrockRequest } from "../../../ai/test/helpers/uai4";
import { geminiModel, testModel, userMessage } from "../../../ai/test/helpers/uai7";
import { parseInternalUrl } from "../../src/internal-urls/parse";
import { TrailcamProtocolHandler } from "../../src/internal-urls/trailcam-protocol";
import { convertToLlm } from "../../src/session/messages";
import { fileSource, requestReceipt, workingMemory } from "../../src/session/working-memory";

const endpoint = "http://127.0.0.1:1";
const anthropic = testModel({
	api: "anthropic-messages",
	provider: "anthropic",
	id: "claude-sonnet-4-5",
	baseUrl: endpoint,
});
const path = "fixture-a482.txt";
const call: ToolCall = { type: "toolCall", id: "toolu_fixture", name: "read", arguments: { path } };
const marker = "RESULT-a2f5-π";
const sourceId = fileSource(path).id;
function history(model: Model, missing = false): Context {
	return {
		messages: [
			userMessage("Read the fixture", 1),
			assistantMessage([call], { api: model.api, provider: model.provider, model: model.id, timestamp: 2 }),
			...(missing ? [] : [toolResult(call.id, marker, { toolName: "read", timestamp: 3 })]),
			userMessage("Continue", 4),
		],
	};
}

test("a local CA failure neither creates a first receipt nor replaces a previous dispatch", async () => {
	const view = workingMemory({ getSessionId: () => "fixture-CA" });
	let fetchCalls = 0;
	const send = transportFetch(anthropic, async () => {
		fetchCalls++;
		return new Response();
	});
	const attempt = (instructions?: string) =>
		dispatchReceipts.run(
			body => {
				const receipt = requestReceipt({ messages: [] }, body);
				return () => view.publish(receipt);
			},
			() => send(endpoint, { method: "POST", body: JSON.stringify({ instructions, messages: [] }) }),
		);
	const fail = () =>
		withEnv({ NODE_EXTRA_CA_CERTS: `${import.meta.dir}/absent-ca-fixture-4a29.pem` }, async () => {
			await expect(attempt()).rejects.toThrow("NODE_EXTRA_CA_CERTS path does not exist");
		});
	await fail();
	expect(fetchCalls).toBe(0);
	expect(view.last()).toBeUndefined();
	await withEnv({ NODE_EXTRA_CA_CERTS: undefined }, async () => {
		await attempt("SYNTHETIC");
	});
	const previous = view.last();
	expect(previous?.sources.map(s => s.id)).toContain("instructions");
	await fail();
	expect(fetchCalls).toBe(1);
	expect(view.last()).toBe(previous);
});

test.each(["google-generative-ai", "google-vertex"] as const)(
	"%s: only an identified native result is attributed",
	api => {
		const model = geminiModel(api, { id: "gemini-3.5-flash", baseUrl: endpoint });
		const ctx = history(model);
		const contents = convertMessages(model, ctx);
		const native = contents.flatMap(c => c.parts ?? []).find(p => p.functionResponse)?.functionResponse;
		expect(native?.response?.output).toBe(marker);
		const receipt = requestReceipt(ctx, { contents });
		const file = receipt.sources.find(s => s.id === sourceId);
		if (api === "google-generative-ai") {
			expect(native?.id).toBe(call.id);
			expect(file?.bytes).toBe(Buffer.byteLength(marker));
			expect(receipt.partial).toBe(false);
		} else {
			expect(native?.id).toBeUndefined();
			expect(file).toBeUndefined();
			expect(receipt.partial).toBe(true);
		}
	},
);

test("Bedrock: toolConfig.tools reports definitions without inspecting them", () => {
	const tools = [
		{
			get toolSpec(): never {
				throw new Error("fixture definition must not be read");
			},
		},
	];
	const receipt = requestReceipt({ messages: [] }, { messages: [], toolConfig: { tools } });
	expect(receipt.sources).toEqual([
		{ id: "tools", label: "Tool definitions", group: "Fixed", form: "protected", closable: false },
	]);
	expect(receipt.partial).toBe(false);
	expect(requestReceipt({ messages: [] }, { messages: [], toolConfig: { tools: [] } }).sources).toEqual([]);
});

test("Bedrock: a reasoningContent block reports only opaque presence", () => {
	// No reasoning value exists; attempting to read the property fails the test.
	const block = {
		get reasoningContent(): never {
			throw new Error("fixture value must not be read");
		},
	};
	const receipt = requestReceipt({ messages: [] }, { messages: [{ role: "assistant", content: [block] }] });
	expect(receipt.sources.find(s => s.id === "opaque")).toEqual({
		id: "opaque",
		label: "Protected provider context",
		group: "Fixed",
		form: "protected",
		closable: false,
	});
	expect(receipt.partial).toBe(true);
});

test("Bedrock: a native toolResult from the captured request identifies the read", async () => {
	const model = bedrockTestModel({ baseUrl: endpoint });
	const ctx = history(model);
	const body = await bedrockRequest(model, ctx, { cacheRetention: "none" });
	expect(JSON.stringify(body)).toContain(marker);
	const receipt = requestReceipt(ctx, body);
	expect(receipt.sources.find(s => s.id === sourceId)?.bytes).toBe(Buffer.byteLength(marker));
	expect(receipt.partial).toBe(false);
});

test("distinct attested public slices share an ID but remain separately inspectable", async () => {
	const path = "trailcam://theme-notes.md";
	const resource = await new TrailcamProtocolHandler().resolve(parseInternalUrl(path));
	const details = { ...resource.details, meta: { source: { type: "internal", value: path } } };
	const slices = [resource.content.slice(0, 8), resource.content.slice(-28).trim(), "PRIVATE-HOOK-15e"];
	const calls = slices.map((_, i) => ({ ...call, id: `toolu_slice_${i}`, arguments: { path } }));
	const ctx: Context = {
		messages: [
			assistantMessage(calls),
			...calls.map(c => toolResult(c.id, resource.content, { toolName: "read", details })),
		],
	};
	const wire = {
		messages: [
			{
				role: "user",
				content: calls.map((c, i) => ({ type: "tool_result", tool_use_id: c.id, content: slices[i] })),
			},
		],
	};
	const receipt = requestReceipt(ctx, wire);
	expect(
		receipt.sources
			.filter(s => s.id === fileSource(path).id)
			.flatMap(s => (s.publicExcerpt ? [s.publicExcerpt] : [])),
	).toEqual(slices.slice(0, 2));
	expect(JSON.stringify(receipt)).not.toContain(slices[2]!);
});

test("identical attachment bytes cannot identify which source survived selection", () => {
	const image = { type: "image" as const, mimeType: "image/png", data: "YWJj" };
	const messages = convertToLlm([userMessage([image], 11), userMessage([image], 12)]);
	const outgoing = { type: "image", source: { data: image.data } };
	const receipt = (...content: unknown[]) => requestReceipt({ messages }, { messages: [{ role: "user", content }] });
	const ambiguous = receipt(outgoing);
	expect(ambiguous.partial).toBe(true);
	expect(ambiguous.sources.some(s => s.form === "attachment")).toBe(false);
	const all = receipt(outgoing, outgoing);
	expect(all.sources.filter(s => s.form === "attachment")).toHaveLength(2);
	expect(all.partial).toBe(false);
	for (const unproven of [
		{ type: "input_image", file_id: "UNMATCHED" },
		{ type: "unknown_media", blob: "PRIVATE-BLOB" },
	]) {
		const extra = receipt(outgoing, outgoing, unproven);
		expect(extra.partial).toBe(true);
		expect(JSON.stringify(extra)).not.toMatch(/UNMATCHED|PRIVATE-BLOB|YWJj/);
	}
});

test("a structural read summary is not described as a file or complete excerpt", () => {
	const ctx: Context = {
		messages: [
			assistantMessage([call]),
			toolResult(call.id, marker, {
				toolName: "read",
				details: {
					meta: { source: { type: "path", value: path } },
					summary: { lines: 3, elidedSpans: 1, elidedLines: 5 },
				},
			}),
		],
	};
	const receipt = requestReceipt(ctx, { messages: convertAnthropicMessages(ctx.messages, anthropic, false) });
	expect(receipt.sources.find(s => s.id === sourceId)).toMatchObject({ form: "summary", group: "Manual" });
	expect(receipt.sources.find(s => s.id === "conversation")).toMatchObject({ group: "Conversation", closable: false });
	expect(JSON.stringify(receipt)).not.toContain(marker);
});

test("steering must not inherit attachment proofs from the request it interrupts", () => {
	const image = { type: "image" as const, mimeType: "image/png", data: "c3RlZXI=" };
	const messages = convertToLlm([userMessage([image], 3)]);
	const receipt = requestReceipt(
		{ messages },
		{
			type: "response.steer",
			previous_response_id: "resp_fixture",
			input: [
				{ role: "user", content: [{ type: "input_image", image_url: `data:image/png;base64,${image.data}` }] },
			],
		},
	);
	expect(receipt.partial).toBe(true);
	expect(receipt.sources.map(s => s.id)).toEqual(["conversation"]);
});

test("Anthropic: a synthesized missing-result diagnostic is never recorded as a file read", () => {
	const ctx = history(anthropic, true);
	const messages = convertAnthropicMessages(ctx.messages, anthropic, false);
	expect(JSON.stringify(messages)).toContain("No result provided");
	const receipt = requestReceipt(ctx, { messages });
	expect(receipt.sources.find(s => s.id === sourceId)).toBeUndefined();
	expect(receipt.sources.find(s => s.id === "tool-diagnostic")).toMatchObject({ form: "protected", closable: false });
});
