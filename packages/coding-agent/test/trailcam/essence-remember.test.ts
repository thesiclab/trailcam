import { afterEach, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as ai from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ExtensionAPI, ExtensionContext } from "../../src/extensibility/extensions/types";
import { observeCollabGuests } from "../../src/session/collab-private-turn";
import { EssenceClient } from "../../src/trailcam/essence/client";
import { type Consent, EssenceProfile } from "../../src/trailcam/essence/consent";
import { LearningOwners } from "../../src/trailcam/essence/learning-owners";
import { MemoryRuntime } from "../../src/trailcam/essence/memory";

const homes: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

const secret = `ghp_${"a1B2".repeat(9)}`;
const wish = "Remember that the spare key is in the blue box.";
const claude = (id: string) =>
	buildModel({
		provider: "anthropic",
		api: "anthropic-messages",
		id,
		name: id,
		baseUrl: "https://api.anthropic.com",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 64_000,
	});
const other = (provider: string, id: string) =>
	buildModel({
		provider,
		api: "openai-completions",
		id,
		name: id,
		baseUrl: "http://127.0.0.1:1/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 32_000,
		maxTokens: 4_000,
	});
const small = claude("claude-haiku-5-5");
const chat = claude("claude-opus-5-6");
const elsewhere = [other("ollama", "claude-haiku-5-5"), other("openrouter", "anthropic/claude-haiku-5.5")];

type Reply = string | Error | "never" | "cut";
interface Setup {
	reply?: Reply;
	mode?: "fresh" | "read-only" | "off";
	model?: ai.Model;
	models?: ai.Model[];
	guest?: boolean;
	kind?: "main" | "sub";
	propose?: boolean;
}

/** A chat with a made-up store; the fake model answers every question with `reply`. */
async function open({
	reply = "yes",
	mode = "fresh",
	model = chat,
	models = [...elsewhere, chat, small],
	guest = false,
	kind = "main",
	propose = true,
}: Setup = {}) {
	const home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "trailcam-remember-")));
	homes.push(home);
	const asked: { model: string; text: string }[] = [];
	vi.spyOn(ai, "completeSimple").mockImplementation(async (to, context) => {
		asked.push({ model: `${to.provider}/${to.id}`, text: JSON.stringify(context.messages) });
		if (reply instanceof Error) throw reply;
		if (reply === "never") return Promise.withResolvers<ai.AssistantMessage>().promise;
		return {
			role: "assistant",
			content: [{ type: "text", text: reply === "cut" ? "yes" : reply }],
			stopReason: reply === "cut" ? "length" : "stop",
		} as ai.AssistantMessage;
	});
	const profile = new EssenceProfile(home, "notes", join(home, "project"));
	fs.mkdirSync(profile.freshPath, { recursive: true, mode: 0o700 });
	// Learning is off in every chat here: remembering does not depend on it.
	const consent: Consent =
		mode === "off" ? { mode } : { mode, scope: "personal", learning: false, path: profile.freshPath };
	await profile.save(undefined, consent);
	const client = new EssenceClient(async req => ({
		v: 1,
		id: req.id,
		ok: true,
		result:
			req.op === "describe"
				? {
						packageVersion: "5.0.0",
						protocol: { major: 1, minor: 1 },
						storeFormats: { read: [1], write: [1] },
						capabilities: { store: 1, context: 1, browse: 1, cards: 1, proposal: 1 },
					}
				: req.op === "store.inspect"
					? {
							kind: "native",
							format: 1,
							writable: true,
							migrationRequired: false,
							documents: { portrait: 1, landscapes: 1, months: 0 },
						}
					: { items: [], omittedIds: [] },
	}));
	const listeners = new Map<string, Function>();
	let active: string[] = [];
	const pi = {
		on: (name: string, f: Function) => listeners.set(name, f),
		registerTool() {},
		getActiveTools: () => active,
		async setActiveTools(names: string[]) {
			active = propose ? names : names.filter(name => name !== "essence_propose");
		},
	} as unknown as ExtensionAPI;
	const ctx = {
		agent: { kind, id: "Main" },
		hasUI: true,
		mode: "tui",
		model,
		modelRegistry: { getAvailable: () => models, resolver: () => "fixture" },
		ui: { notify() {} },
		sessionManager: {
			getSessionFile: () => "persisted.jsonl",
			getSessionId: () => "one",
			getHeader: () => ({}),
			getEntriesView: () => [],
			getBranch: () => [
				{
					type: "message",
					id: "a",
					message: {
						role: "assistant",
						content: [{ type: "text", text: `The shed is locked. ${secret}` }],
					},
				},
			],
		},
	} as unknown as ExtensionContext;
	new MemoryRuntime(() => profile, client, new LearningOwners()).register(pi);
	observeCollabGuests(ctx.sessionManager, () => guest);
	await listeners.get("session_start")!({}, ctx);
	const type = (text: string, source = "interactive") => listeners.get("input")!({ text, source }, ctx);
	/** The hidden notes the agent gets in front of its answer. */
	const answer = async (prompt: string): Promise<string[]> => {
		const result = await listeners.get("before_agent_start")!({ reason: "prompt", prompt, systemPrompt: [] }, ctx);
		if (!result?.message) return [];
		expect(result.message.display).toBeFalse();
		return result.message.content.match(/^\[Essence\].*/gm) ?? [];
	};
	const say = async (text: string, source?: string) => {
		await type(text, source);
		return answer(text);
	};
	return { asked, type, answer, say };
}

test("a yes puts one hidden note before the answer, asked of the small model of the chat model's company", async () => {
	const { asked, say } = await open();
	expect(await say(`${wish} ${secret}`)).toHaveLength(1);
	expect(asked.map(q => q.model)).toEqual(["anthropic/claude-haiku-5-5"]);
	expect(asked[0]!.text).toContain("the spare key is in the blue box");
	expect(asked[0]!.text).toContain("The shed is locked.");
	expect(asked[0]!.text).not.toContain(secret);
});

test.each<[string, Reply]>([
	["a no", "no"],
	["an unreadable answer", "The person may want that."],
	["an answer that was cut off", "cut"],
	["an error", new Error("offline")],
])("%s gives no note", async (_name, reply) => {
	const { asked, say } = await open({ reply });
	expect(await say(wish)).toEqual([]);
	expect(asked).toHaveLength(1);
});

test("a model that does not answer holds the message for 3 seconds at most", async () => {
	const { asked, say } = await open({ reply: "never" });
	const started = performance.now();
	expect(await say(wish)).toEqual([]);
	expect(asked).toHaveLength(1);
	expect(performance.now() - started).toBeLessThan(3_500);
});

test("only the whole word asks a model, in any case", async () => {
	const { asked, say } = await open();
	for (const text of ["The key is in the box.", "I remembered the key.", "Remembering names is hard."])
		expect(await say(text)).toEqual([]);
	expect(asked).toEqual([]);
	expect(await say("REMEMBER the blue box, please")).toHaveLength(1);
});

test.each<[string, Setup]>([
	["Essence is off", { mode: "off" }],
	["the store is read-only", { mode: "read-only" }],
	["the chat model's address cannot be verified", { model: elsewhere[1] }],
	["essence_propose is not available", { propose: false }],
	["a collab guest is connected", { guest: true }],
	["a helper is running", { kind: "sub" }],
])("no model is asked when %s", async (_name, setup) => {
	const { asked, say } = await open(setup);
	expect(await say(wish)).toEqual([]);
	expect(asked).toEqual([]);
});

test("slash commands and messages nobody typed ask no model", async () => {
	const { asked, say, answer } = await open();
	expect(await say("/plan remember the blue box")).toEqual([]);
	expect(await say(wish, "extension")).toEqual([]);
	expect(await say(wish, "rpc")).toEqual([]);
	expect(await answer(wish)).toEqual([]);
	expect(asked).toEqual([]);
});

test("without a small model of its company the chat model is asked, never another company's", async () => {
	const { asked, say } = await open({ models: [...elsewhere, chat] });
	expect(await say(wish)).toHaveLength(1);
	expect(asked.map(q => q.model)).toEqual(["anthropic/claude-opus-5-6"]);
});

test("a queued message is asked about when its turn comes, and once when that turn is prepared again", async () => {
	const { asked, type, answer } = await open();
	await type(wish);
	await type("And water the plants.");
	expect(await answer("And water the plants.")).toEqual([]);
	expect(asked).toEqual([]);
	expect(await answer(wish)).toHaveLength(1);
	expect(await answer(wish)).toHaveLength(1);
	expect(asked).toHaveLength(1);
});
