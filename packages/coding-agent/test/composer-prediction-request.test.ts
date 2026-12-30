import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@thesiclab/trailcam-agent-core";
import * as ai from "@thesiclab/trailcam-ai";
import type { AssistantMessage, Model } from "@thesiclab/trailcam-ai";
import { Settings } from "@thesiclab/trailcam-coding-agent/config/settings";
import { SecretObfuscator } from "@thesiclab/trailcam-coding-agent/secrets/obfuscator";
import type { AgentSession } from "@thesiclab/trailcam-coding-agent/session/agent-session";
import { observeCollabGuests } from "@thesiclab/trailcam-coding-agent/session/collab-private-turn";
import {
	predictionModel,
	predictionQuestion,
	requestPrediction,
} from "@thesiclab/trailcam-coding-agent/session/composer-prediction-request";
import { SessionManager } from "@thesiclab/trailcam-coding-agent/session/session-manager";
import { getProjectAgentDir, TempDir } from "@thesiclab/trailcam-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { withOfficialAnthropicEndpoint } from "./helpers/anthropic-endpoint";

withOfficialAnthropicEndpoint();
afterEach(() => void vi.restoreAllMocks());

const model = (provider: string, id: string, api = "anthropic-messages") =>
	({ provider, id, name: id, api, kind: "chat" }) as unknown as Model;
const chat = model("anthropic", "claude-opus-5-5");
const haiku = model("anthropic", "claude-haiku-5-5");
const other = model("elsewhere", "small", "openai-completions");

function session(settings: Settings, available: Model[], active = chat) {
	return {
		model: active,
		settings,
		sessionId: "one",
		agent: {},
		modelRegistry: { getAvailable: () => available, getApiKey: async () => "key", resolver: () => "key" },
		prepareSimpleStreamOptions: (options: object) => options,
	} as unknown as AgentSession;
}

describe("the model that guesses", () => {
	const chosen = (available: Model[], settings: Record<string, unknown> = {}, active = chat) => {
		const picked = predictionModel(session(Settings.isolated(settings), available, active));
		return picked && `${picked.provider}/${picked.id}`;
	};

	it("uses the chat model without a role and never picks an unrequested catalog favorite", () => {
		expect(chosen([chat, haiku, other])).toBe("anthropic/claude-opus-5-5");
		expect(chosen([chat, other])).toBe("anthropic/claude-opus-5-5");
		// Another company's small model is not used, whatever its name.
		expect(chosen([chat, model("elsewhere", "claude-haiku-5-5")])).toBe("anthropic/claude-opus-5-5");
		// An address Trailcam cannot verify: only the chat model itself is known to go there.
		expect(chosen([other, model("elsewhere", "claude-haiku-5-5")], {}, other)).toBe("elsewhere/small");
	});

	it("is the user's tiny model when they name one exactly, also at another company", () => {
		const all = [chat, haiku, other];
		expect(chosen(all, { modelRoles: { tiny: "elsewhere/small" } })).toBe("elsewhere/small");
		expect(chosen(all, { modelRoles: { tiny: "elsewhere/gone,elsewhere/small" } })).toBe("elsewhere/small");
		for (const tiny of ["small", "@smol", "elsewhere/gone"])
			expect(chosen(all, { modelRoles: { tiny, smol: "elsewhere/small" } })).toBeUndefined();
		expect(chosen(all, { modelRoles: { tiny: "elsewhere/small" }, "models.offline": true })).toBeUndefined();
		expect(
			chosen(all, { modelRoles: { tiny: "elsewhere/small" }, disabledProviders: ["elsewhere"] }),
		).toBeUndefined();
	});

	it("uses an exact private role before the default and pauses on an unavailable selection", () => {
		const custom = model("anthropic", "custom");
		const all = [chat, haiku, custom, other];
		const target = "anthropic/custom";
		expect(chosen(all, { modelRoles: { default: target } })).toBe(target);
		expect(chosen(all, { modelRoles: { default: target, smol: "anthropic/claude-haiku-5-5" } })).toBe(
			"anthropic/claude-haiku-5-5",
		);
		expect(chosen(all, { modelRoles: { default: target, smol: "anthropic/gone" } })).toBeUndefined();
		expect(chosen(all, { modelRoles: { default: "elsewhere/small" } })).toBeUndefined();
	});

	it("is an Ollama cloud model only for a cloud chat or when the user names it, and never offline", () => {
		const ollama = (id: string) => ({
			...model("ollama", id, "openai-completions"),
			baseUrl: "http://127.0.0.1:1/v1",
		});
		const [local, cloud, sized] = [
			ollama("qwen3:32b"),
			ollama("gemini-3.5-flash:cloud"),
			ollama("gemini-3.5-flash:8b-cloud"),
		];
		const all = [local, cloud, sized];
		const named = { modelRoles: { tiny: "ollama/gemini-3.5-flash:cloud" } };
		const offline = { "models.offline": true };
		expect(chosen(all, {}, local)).toBe("ollama/qwen3:32b");
		expect(chosen(all, named, local)).toBe("ollama/gemini-3.5-flash:cloud");
		expect(chosen(all, { ...named, ...offline }, local)).toBeUndefined();
		expect(
			chosen(all, { ...offline, modelRoles: { tiny: `${named.modelRoles.tiny},ollama/qwen3:32b` } }, local),
		).toBe("ollama/qwen3:32b");
		expect(chosen([cloud], {}, cloud)).toBe("ollama/gemini-3.5-flash:cloud");
		expect(chosen([cloud], { ...named, ...offline }, cloud)).toBeUndefined();
	});

	it("uses only the active route for offline predictions at an unverifiable address", () => {
		const redirected = { ...other, id: "redirected", baseUrl: "https://different.invalid" };
		const active = { ...other, baseUrl: "https://active.invalid" };
		const pick = (modelRoles: Record<string, string>) =>
			predictionModel(
				session(Settings.isolated({ modelRoles, "models.offline": true }), [haiku, redirected, active], active),
			);
		expect(pick({ tiny: "anthropic/claude-haiku-5-5,elsewhere/redirected" })).toBeUndefined();
		expect(pick({ tiny: "elsewhere/small" })).toBe(active);
		expect(pick({ default: "elsewhere/small" })).toBe(active);
		expect(pick({ smol: "elsewhere/redirected" })).toBeUndefined();
	});

	it("is never named by a project", async () => {
		using dir = TempDir.createSync("trailcam-prediction-model-");
		const cwd = dir.join("project");
		const agentDir = dir.join("agent");
		const tiny = "modelRoles:\n  tiny: elsewhere/small\n";
		await Bun.write(`${getProjectAgentDir(cwd)}/config.yml`, tiny);
		const id = async () =>
			predictionModel(session(await Settings.loadReadOnly({ agentDir, cwd }), [chat, haiku, other]))?.id;
		expect(await id()).toBe(chat.id);
		await Bun.write(`${agentDir}/config.yml`, tiny);
		expect(await id()).toBe("small");
	});
});

describe("what is sent", () => {
	let clock = 0;
	const typed = (content: string, extra: object = {}) =>
		({
			role: "user",
			attribution: "user",
			content,
			richText: [content],
			timestamp: ++clock,
			...extra,
		}) as AgentMessage;
	const reply = (content: string | AssistantMessage["content"]) =>
		({
			...createAssistantMessage(""),
			content: typeof content === "string" ? [{ type: "text", text: content }] : content,
			timestamp: ++clock,
		}) as AgentMessage;
	const question = (messages: AgentMessage[], obfuscator?: SecretObfuscator, manager = SessionManager.inMemory()) =>
		predictionQuestion({ messages, obfuscator, sessionManager: manager });

	it("is one request to the small model with only the question", async () => {
		const complete = vi.spyOn(ai, "completeSimple").mockResolvedValue(createAssistantMessage("yes"));
		const from = session(Settings.isolated({ modelRoles: { tiny: `anthropic/${haiku.id}` } }), [chat, haiku]);
		const text = question([typed("fix the bug"), reply("Fixed. Shall I run the tests?")])!;

		await requestPrediction(from, predictionModel(from)!, text, false, new AbortController().signal, () => {});

		expect(complete).toHaveBeenCalledTimes(1);
		const [asked, context] = complete.mock.calls[0]!;
		expect(asked.id).toBe("claude-haiku-5-5");
		expect(context.tools).toBeUndefined();
		expect(context.systemPrompt!.join()).toContain("NO_PREDICTION");
		expect(context.messages).toHaveLength(1);
		expect(JSON.stringify(context.messages)).toContain("Shall I run the tests?");
	});

	it("is the last six typed messages with the reply before each, cut to a bounded size", () => {
		const long = Array.from({ length: 40 }, (_, i) => [
			typed(`ask-${i}. ${"a".repeat(20_000)}`),
			reply(`answer-${i}. ${"b".repeat(20_000)}`),
		]).flat();
		const text = question(long)!;
		expect([...text.matchAll(/ask-(\d+)/g)].map(m => Number(m[1]))).toEqual([34, 35, 36, 37, 38, 39]);
		expect([...text.matchAll(/answer-(\d+)/g)].map(m => Number(m[1]))).toEqual([33, 34, 35, 36, 37, 38, 39]);
		expect(text.length).toBeLessThan(8_000);
	});

	it("leaves out tool calls and results, attachments, hidden notes and messages from others", () => {
		const text = question([
			typed("read it PASTED", { richText: ["read it ", { type: "paste", n: 1, content: "PASTED" }] }),
			reply([
				{ type: "thinking", thinking: "THOUGHT" },
				{ type: "toolCall", id: "a", name: "bash", arguments: { command: "CALL" } },
			]),
			{
				role: "toolResult",
				toolCallId: "a",
				toolName: "bash",
				content: [{ type: "text", text: "RESULT" }],
				isError: false,
				timestamp: ++clock,
			},
			{ role: "custom", customType: "note", content: "HIDDEN", display: false, timestamp: ++clock },
			typed("AGENT", { attribution: "agent" }),
			// The prompt of a built-in command such as `/commit`, or a repeat by `/loop`.
			typed("COMMAND", { richText: undefined }),
			typed("SYNTHETIC", { synthetic: true }),
			reply("I read it."),
		])!;
		expect(text).toContain("read it");
		expect(text).toContain("I read it.");
		expect(text).not.toMatch(/PASTED|THOUGHT|CALL|RESULT|HIDDEN|AGENT|COMMAND|SYNTHETIC/);
	});

	it("hides known secrets and secret-shaped values, also where a text is cut", () => {
		const known = "predictionfixture".repeat(2);
		const shaped = `ghp_${"a1B2".repeat(9)}`;
		const obfuscator = new SecretObfuscator([{ type: "plain", content: known }]);
		// The cut keeps the first two thirds: the secrets start at every offset around it.
		for (let pad = 280; pad < 340; pad += 4) {
			const text = question(
				[
					typed(`${"x ".repeat(pad / 2)}${known} ${shaped}${" y".repeat(400)}`),
					reply(`Used ${known} and ${shaped}.`),
				],
				obfuscator,
			)!;
			expect(text).not.toContain(known.slice(0, 10));
			expect(text).not.toContain(shaped.slice(0, 10));
		}
	});

	it("is nothing without a typed message or a reply", () => {
		expect(question([])).toBeUndefined();
		expect(question([typed("hello")])).toBeUndefined();
		expect(question([typed("go on", { attribution: "agent" }), reply("Done.")])).toBeUndefined();
	});

	it("leaves private turns out while a collab guest is connected", () => {
		const manager = SessionManager.inMemory();
		let guest = false;
		observeCollabGuests(manager, () => guest);
		const add = (message: AgentMessage, isPrivate: boolean) => {
			const id = manager.appendMessage(message as Parameters<SessionManager["appendMessage"]>[0]);
			if (isPrivate) manager.getEntry(id)!.privateTurn = "turn";
			return message;
		};
		const secret = [add(typed("PRIVATE ask"), true), add(reply("PRIVATE answer"), true)];
		const open = [add(typed("open ask"), false), add(reply("open answer"), false)];

		expect(question([...secret, ...open], undefined, manager)).toContain("PRIVATE answer");
		guest = true;
		const text = question([...secret, ...open], undefined, manager)!;
		expect(text).toContain("open answer");
		expect(text).not.toContain("PRIVATE");
		// The reply to answer is private itself.
		expect(question([...open, ...secret], undefined, manager)).toBeUndefined();
	});
});
