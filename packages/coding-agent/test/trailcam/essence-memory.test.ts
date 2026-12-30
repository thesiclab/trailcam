import { beginCollabTurn, endCollabTurn, observeCollabGuests } from "../../src/session/collab-private-turn";
import { getPrivateChatReference } from "../../src/session/private-chat-reference";
import { buildModel } from "@thesiclab/trailcam-catalog/build";
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EssenceClient } from "../../src/trailcam/essence/client";
import { EssenceProfile } from "../../src/trailcam/essence/consent";
import { Content, budget } from "../../src/trailcam/essence/content";
import { LearningOwners } from "../../src/trailcam/essence/learning-owners";
import { MemoryRuntime } from "../../src/trailcam/essence/memory";
import { choosePageModel, pageModel } from "../../src/trailcam/essence/page-picker";
import { Settings } from "../../src/config/settings";
import { getProjectAgentDir } from "@thesiclab/trailcam-utils";
import type { ExtensionAPI, ExtensionContext } from "../../src/extensibility/extensions/types";

const model = {
	provider: "openai-codex",
	api: "openai-codex-responses",
	id: "chat",
	baseUrl: "http://127.0.0.1:1/v1",
};
test("context follows the chat model, replaces the previous projection, never the transcript", async () => {
	const home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "trailcam-memory-")));
	try {
		const profile = new EssenceProfile(home, "notes", join(home, "project"));
		// The companion ships this script; the receipt runs it unchanged.
		const shipped = join(home, "hooks", "session-start-verify.sh");
		fs.mkdirSync(join(home, "hooks"));
		fs.writeFileSync(shipped, "#!/bin/bash\n");
		const owners = new LearningOwners(join(home, "hooks"));
		const token = owners.declare("SessionStart", "trusted receipt", `bash ${shipped}`, [shipped])!;
		const unrelated = owners.declare("SessionStart", "other receipt", "git status")!;
		const bound = {
			mode: "fresh",
			scope: "personal",
			learning: false,
			path: profile.freshPath,
			context: { landscape: "landscape:rules" },
		} as const;
		fs.mkdirSync(profile.freshPath, { recursive: true, mode: 0o700 });
		await profile.save(undefined, bound);
		let marker = "initial identity",
			id = "first",
			resumed = false;
		const events: unknown[] = [];
		const branch: unknown[] = [];
		const client = new EssenceClient(async req => {
			let result: unknown;
			if (req.op === "describe")
				result = {
					packageVersion: "3.8.0",
					protocol: { major: 1, minor: 0 },
					storeFormats: { read: [1], write: [1] },
					capabilities: { store: 1, context: 1, recentSketches: 1, browse: 1 },
				};
			else if (req.op === "store.inspect")
				result = {
					kind: "native",
					format: 1,
					writable: true,
					migrationRequired: false,
					documents: { portrait: 1, landscapes: 3, months: 4 },
				};
			else if (req.op === "context.select") {
				events.push(req.args.event);
				result = {
					items:
						req.args.event === "input"
							? [
									{
										id: "landscape:fruit",
										text: "matched orchard",
										omitted: false,
									},
								]
							: [
									{ id: "portrait", text: marker, omitted: true },
									...(req.args.actionLandscape
										? [{ id: req.args.actionLandscape, text: "selected rule", omitted: false }]
										: []),
									...(req.args.sketchBytes === 3072
										? [{ id: "month:2026-12", text: "- newest sketch", omitted: true }]
										: []),
								],
					omittedIds: [],
				};
			} else if (req.op === "browse.list") {
				const cursor = req.args.cursor;
				result = {
					items: (cursor === 0 ? ["a", "b"] : ["c", "d"]).map(id => ({
						id: `landscape:${id}`,
						title: id,
						triggers: ["release notes"],
					})),
					nextCursor: cursor === 0 ? 2 : null,
				};
			} else throw Error("unexpected operation");
			return { v: 1, id: req.id, ok: true, result };
		});
		const listeners = new Map<string, Function>();
		const pi = {
			on: (name: string, f: Function) => listeners.set(name, f),
			registerTool() {},
			getActiveTools: () => [],
			async setActiveTools() {},
		} as unknown as ExtensionAPI;
		const notices: string[] = [];
		const sessionManager = {
			getSessionFile: () => "persisted.jsonl",
			getSessionId: () => id,
			getEntriesView: () => [],
			getHeader: () => ({}),
			getBranch: () => (resumed ? [{ type: "message", message: { role: "user" } }, ...branch] : branch),
		};
		const ctx = {
			hasUI: true,
			mode: "tui",
			model,
			ui: { notify: (message: string) => notices.push(message) },
			sessionManager,
		} as unknown as ExtensionContext;
		const memory = new MemoryRuntime(() => profile, client, owners);
		memory.register(pi);
		const fire = (key: string, args = {}) => listeners.get(key)!(args, ctx);
		const projection = () => getPrivateChatReference(ctx.sessionManager)?.read();
		const start = fire("session_start");
		const firstTurn = fire("before_agent_start", {
			reason: "prompt",
			prompt: "apple",
			systemPrompt: [],
		});
		await firstTurn;
		await start;
		expect(await projection()).toContain("initial identity");
		expect(await projection()).toContain("matched orchard");
		expect(await projection()).toContain("[month:2026-12]\n- newest sketch");
		beginCollabTurn(sessionManager);
		const details = () => {
			const portions: object[] = [];
			const projected = getPrivateChatReference(ctx.sessionManager)!.read((source, portion) => {
				if (portion) {
					expect(JSON.stringify(source)).not.toContain(portion.name);
					portions.push(portion);
				}
				return true;
			});
			return { projected, portions };
		};
		const capture = details();
		expect(capture.portions).toEqual([
			{ name: "month:2026-12", text: "- newest sketch", frame: "[month:2026-12]\n- newest sketch" },
			{ name: "landscape:fruit", text: "matched orchard", frame: "[landscape:fruit]\nmatched orchard" },
		]);
		expect(capture.projected).toContain("selected rule"); // Present on wire but never eligible for inspection.
		const closeRoom = observeCollabGuests(ctx.sessionManager, () => false);
		expect(details().portions).toEqual([]); // Even an empty collaboration room is not owner-only.
		closeRoom();
		ctx.redactJobLabel = s => s.replace("matched orchard", "[hidden]");
		expect(details().portions).toHaveLength(1);
		endCollabTurn(ctx.sessionManager);
		// "Who you are" is the Identity, once, and never the plain line beside it.
		const count = (needle: string) => projection()!.split(needle).length - 1;
		expect(projection()).toContain("# Who you are\n[portrait]\ninitial identity");
		expect([count("# Who you are"), count("initial identity"), count("Be a friendly, direct engineer.")]).toEqual([
			1, 1, 0,
		]);
		const previousTurn = getPrivateChatReference(ctx.sessionManager)!;
		// A prompt sent before Essence was turned on still says who: the block brings the Identity without a second heading.
		const said = ["# Who you are\nBe a friendly, direct engineer. Use plain words, and say so when you don't know."];
		await fire("before_agent_start", { reason: "continue", prompt: "", systemPrompt: said });
		expect([count("# Who you are"), count("initial identity")]).toEqual([0, 1]);
		await fire("before_agent_start", { reason: "continue", prompt: "", systemPrompt: [] });
		// An empty Identity leaves the plain line, under the same heading.
		marker = "### 1. IDENTITY\n\n<!-- Who the agent is. -->\n";
		await fire("session_compact");
		expect([count("# Who you are"), count("# Who you are\nBe a friendly, direct engineer.")]).toEqual([1, 1]);
		marker = "compacted identity";
		await fire("session_compact");
		expect(projection()).toContain(marker);
		expect(previousTurn.read()).toBeUndefined();
		expect(await projection()).not.toContain("matched orchard");
		id = "second";
		expect(await projection()).toBeUndefined();
		marker = "switched";
		await fire("session_switch");
		expect(projection()).toContain(marker);
		resumed = true;
		marker = "resumed";
		await fire("session_start");
		expect(projection()).toContain(marker);
		expect(events).toEqual(["start", "input", "compact", "compact", "switch", "resume"]);
		// Diagnostics, cache replay and compaction conversion do not opt into private chat.
		expect(listeners.get("context")?.({ messages: [] }, ctx)).toBeUndefined();
		// The Essence hook native replaced stays suppressed; an unrelated hook keeps running.
		expect(owners.compatibility(token)).toBe(false);
		expect(owners.compatibility(unrelated)).toBe(true);
		// A new chat model gets the memory on its next prompt, under its own destination.
		ctx.model = { ...model, id: "other", requestModelId: "aliased-target" } as typeof ctx.model;
		expect(projection()).toBeUndefined();
		marker = "followed the chat model";
		await fire("before_agent_start", { reason: "prompt", prompt: "apple", systemPrompt: [] });
		expect(projection()).toContain(marker);
		expect(getPrivateChatReference(ctx.sessionManager)).toMatchObject({
			model: "openai-codex/other",
			wireModel: "aliased-target",
		});
		// A destination Trailcam cannot verify gets nothing, and the person is told once.
		ctx.model = { ...model, provider: "openrouter", api: "openai-completions" } as typeof ctx.model;
		await fire("before_agent_start", { reason: "prompt", prompt: "apple", systemPrompt: [] });
		await fire("before_agent_start", { reason: "prompt", prompt: "apple", systemPrompt: [] });
		expect(getPrivateChatReference(ctx.sessionManager)).toBeUndefined();
		expect(notices.filter(n => n.includes("not sent to openrouter/chat"))).toHaveLength(1);
		ctx.model = model as typeof ctx.model;
		Object.assign(ctx.ui, { select: async () => "Clear action rules" });
		await memory.menu("context", ctx, bound, await client.describe(), false);
		expect(profile.read()).toMatchObject({ mode: "fresh", context: {} });
		expect(events.at(-1)).toBe("switch");
		expect(projection()).not.toContain("selected rule");
		// These landscapes were not returned by the budgeted context selection.
		const reread = async (prompt: string) => {
			const result = await fire("before_agent_start", { reason: "prompt", prompt, systemPrompt: [] });
			branch.push({ type: "message", message: { role: "user" } });
			if (result?.message) branch.push({ type: "custom_message", ...result.message });
			return result?.message;
		};
		expect(await reread("prerelease notes and release notepad")).toBeUndefined();
		const message = await reread("Check the RELEASE NOTES, please");
		expect(message).toMatchObject({ customType: "essence-reread", display: false, attribution: "agent" });
		const ids = (content: string) =>
			Array.from(content.matchAll(/^\[Reread: (landscape:[a-d])\] Read it in full before you reply\./gm), m => m[1]);
		expect(ids(message.content)).toEqual(["landscape:a", "landscape:b", "landscape:c"]);
		branch.push(
			{
				type: "message",
				message: {
					role: "assistant",
					stopReason: "toolUse",
					content: ["b", "c"].map(id => ({
						type: "toolCall",
						name: "essence_read",
						arguments: { id: `landscape:${id}` },
					})),
				},
			},
			{ type: "message", message: { role: "assistant", stopReason: "stop", content: [] } },
		);
		const reminder = await reread("Thanks");
		expect(reminder.content).toBe(
			"[Reread missed: landscape:a] You were asked to read it in full and did not. Read it now before you reply.",
		);
		branch.push({ type: "message", message: { role: "assistant", stopReason: "stop", content: [] } });
		const nextMatch = await reread("release notes");
		expect(ids(nextMatch.content)).toEqual(["landscape:d"]);
		expect(nextMatch.content).not.toContain("[Reread missed:");
		expect(await reread("release notes")).toBeUndefined();
		branch.push({ type: "compaction" });
		await fire("session_compact");
		expect(ids((await reread("release notes")).content)).toEqual(["landscape:a", "landscape:b", "landscape:c"]);
		await profile.save(profile.read(), { mode: "off" });
		expect(await reread("release notes")).toBeUndefined();
		expect(projection()).toBeUndefined();
	} finally {
		fs.rmSync(home, { recursive: true, force: true });
	}
});

test("rejects a companion that exceeds the host budget in multibyte text or projects a sketch to chat", async () => {
	for (const item of [
		{ id: "portrait", text: "雪".repeat(budget / 2), omitted: false },
		{ id: "month:2024-02", text: "not chat data", omitted: false },
	]) {
		const local = new Content(
			new EssenceClient(async req => ({
				v: 1,
				id: req.id,
				ok: true,
				result: { items: [item], omittedIds: [] },
			})),
			"/unused",
			"/unused/consent",
			() => {},
		);
		await expect(local.select("resume", budget)).rejects.toThrow(expect.objectContaining({ code: "transport" }));
	}
});

/** One message to a made-up store whose ranking picks the orchard; `answer` is the model's line, null for no answer. */
async function pickPage(
	answer: string | null,
	provider = "anthropic",
	{
		guest = false,
		share = true,
		choice = "anthropic/claude-haiku-5-5",
	}: { guest?: boolean; share?: boolean; choice?: string | boolean } = {},
) {
	const secret = `ghp_${"a1B2".repeat(9)}`;
	const home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "trailcam-picker-")));
	const questions: string[] = [];
	const server = Bun.serve({
		port: 0,
		async fetch(req) {
			questions.push(await req.text());
			if (answer === null) await Bun.sleep(20_000);
			if (req.url.endsWith("/chat/completions")) {
				const chunk = (delta: object, finish_reason: string | null) =>
					`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "small", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
				return new Response(
					`${chunk({ role: "assistant", content: answer }, null)}${chunk({}, "stop")}data: [DONE]\n\n`,
					{
						headers: { "content-type": "text/event-stream" },
					},
				);
			}
			const events = [
				{
					type: "message_start",
					message: {
						id: "m",
						type: "message",
						role: "assistant",
						model: "claude-haiku-5-5",
						content: [],
						stop_reason: null,
						usage: { input_tokens: 1, output_tokens: 0 },
					},
				},
				{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
				{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: answer } },
				{ type: "content_block_stop", index: 0 },
				{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
				{ type: "message_stop" },
			];
			return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
				headers: { "content-type": "text/event-stream" },
			});
		},
	});
	try {
		const profile = new EssenceProfile(home, "notes", join(home, "project"));
		fs.mkdirSync(profile.freshPath, { recursive: true, mode: 0o700 });
		await profile.save(undefined, { mode: "fresh", scope: "personal", learning: false, path: profile.freshPath });
		const client = new EssenceClient(async req => {
			const page = (id: string) => ({ id, text: `the page ${id}`, omitted: false });
			const result =
				req.op === "describe"
					? {
							packageVersion: "3.14.0",
							protocol: { major: 1, minor: 1 },
							storeFormats: { read: [1], write: [1] },
							capabilities: { store: 1, context: 1, browse: 1, cards: 1, landscapeShortlist: 1 },
						}
					: req.op === "store.inspect"
						? {
								kind: "native",
								format: 1,
								writable: true,
								migrationRequired: false,
								documents: { portrait: 1, landscapes: 2, months: 0 },
							}
						: req.args.event !== "input"
							? { items: [page("portrait")], omittedIds: [] }
							: {
									items: [page(String(req.args.landscape ?? "landscape:orchard")), page("cards:orchard")],
									omittedIds: [],
									shortlist: [
										{ id: "landscape:orchard", about: `The fruit trees. ${secret}` },
										{ id: "landscape:kitchen", about: "Cooking and baking." },
									],
								};
			return { v: 1, id: req.id, ok: true, result };
		});
		const listeners = new Map<string, Function>();
		const pi = {
			on: (name: string, f: Function) => listeners.set(name, f),
			registerTool() {},
			getActiveTools: () => [],
			async setActiveTools() {},
		} as unknown as ExtensionAPI;
		const haiku = buildModel({
			provider: "anthropic",
			api: "anthropic-messages",
			id: "claude-haiku-5-5",
			name: "Claude Haiku 5.5",
			baseUrl: server.url.origin,
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 64_000,
		});
		const local = (name: string) =>
			buildModel({
				provider: name,
				api: "openai-completions",
				id: "small",
				name: "Small",
				baseUrl: `${server.url.origin}/v1`,
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 32_000,
				maxTokens: 4_000,
			});
		const models = [haiku, local("ollama"), local("openrouter")];
		const settings = Settings.isolated({ "essence.pageModel": choice });
		const ctx = {
			hasUI: true,
			mode: "tui",
			model: provider === "anthropic" ? { ...haiku, id: "chat" } : model,
			modelRegistry: {
				find: (name: string, id: string) => models.find(m => m.provider === name && m.id === id),
				resolver: () => "fixture",
			},
			ui: { notify() {} },
			sessionManager: {
				getSessionFile: () => "persisted.jsonl",
				getSessionId: () => "one",
				getHeader: () => ({}),
				getBranch: () => [
					{
						type: "message",
						id: "a",
						message: { role: "user", attribution: "user", content: `Bake the pear cake. ${secret}` },
					},
					{
						type: "message",
						id: "b",
						message: { role: "assistant", content: [{ type: "text", text: "The cake is in the oven." }] },
					},
				],
			},
		} as unknown as ExtensionContext;
		new MemoryRuntime(
			() => profile,
			client,
			new LearningOwners(),
			() => share,
			undefined,
			ctx => pageModel(ctx, settings),
		).register(pi);
		observeCollabGuests(ctx.sessionManager, () => guest);
		await listeners.get("session_start")!({}, ctx);
		const started = performance.now();
		await listeners.get("before_agent_start")!({ reason: "prompt", prompt: "is it done?", systemPrompt: [] }, ctx);
		const ms = performance.now() - started;
		expect(questions.join()).not.toContain(secret);
		const shown = getPrivateChatReference(ctx.sessionManager)!.read() ?? "";
		if (share) expect(shown).toContain("the page cards:orchard");
		return { pages: [...shown.matchAll(/the page (landscape:\w+)/g)].map(m => m[1]), questions, ms };
	} finally {
		await server.stop(true);
		fs.rmSync(home, { recursive: true, force: true });
	}
}

test("the page the model is sure of is shown instead of the ranking's own", async () => {
	const { pages, questions } = await pickPage("kitchen / high");
	expect(pages).toEqual(["landscape:kitchen"]);
	expect(questions).toHaveLength(1);
	const [question] = questions;
	for (const text of [
		"- kitchen: Cooking and baking.",
		"Bake the pear cake.",
		"The cake is in the oven.",
		"is it done?",
	])
		expect(question).toContain(text);
});

test("a medium answer shows no landscape", async () => {
	expect((await pickPage("kitchen / medium")).pages).toEqual([]);
});

test("a slow model leaves the message to the ranking after 3 seconds", async () => {
	const { pages, questions, ms } = await pickPage(null);
	expect(pages).toEqual(["landscape:orchard"]);
	expect(questions).toHaveLength(1);
	expect(ms).toBeGreaterThan(2_500);
	expect(ms).toBeLessThan(3_500);
});

test.each(["anthropic/claude-haiku-5-5", "ollama/small"])(
	"a chat on another provider uses the picked model %s",
	async choice => {
		const { pages, questions } = await pickPage("kitchen / high", "openai-codex", { choice });
		expect(pages).toEqual(["landscape:kitchen"]);
		expect(questions).toHaveLength(1);
	},
);

test.each([
	["off", "anthropic"],
	["an old false", "anthropic"],
	["an old true outside Anthropic, where nobody picked it", "openai-codex"],
	["a model whose address cannot be verified", "anthropic"],
])("%s asks no model and keeps the ranking", async (name, provider) => {
	const choice =
		name === "off" ? "off" : name === "an old false" ? false : name.startsWith("an old true") || "openrouter/small";
	const { pages, questions } = await pickPage("kitchen / high", provider, { choice });
	expect(pages).toEqual(["landscape:orchard"]);
	expect(questions).toEqual([]);
});

test("an old true still asks Claude Haiku 5.5 in an Anthropic chat", async () => {
	const { pages, questions } = await pickPage("kitchen / high", "anthropic", { choice: true });
	expect(pages).toEqual(["landscape:kitchen"]);
	expect(questions).toHaveLength(1);
});

test("old switches load from config.yml, and a project cannot choose the page model", async () => {
	const temp = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "trailcam-page-model-")));
	try {
		const agentDir = join(temp, "agent");
		const cwd = join(temp, "project");
		const haiku = { provider: "anthropic", api: "anthropic-messages", id: "claude-haiku-5-5" };
		const ctx = {
			model: { ...haiku, id: "chat" },
			modelRegistry: { find: (_: string, id: string) => ({ ...haiku, id }) },
		} as unknown as ExtensionContext;
		await Bun.write(join(getProjectAgentDir(cwd), "config.yml"), "essence:\n  pageModel: anthropic/project\n");
		const chosen = async (own: string) => {
			await Bun.write(join(agentDir, "config.yml"), own);
			return pageModel(ctx, await Settings.loadReadOnly({ agentDir, cwd }))?.id;
		};
		expect(await chosen("essence:\n  pageModel: true\n")).toBe("claude-haiku-5-5");
		expect(await chosen("essence:\n  pageModel: false\n")).toBeUndefined();
		expect(await chosen("{}\n")).toBeUndefined();
	} finally {
		fs.rmSync(temp, { recursive: true, force: true });
	}
});

test("no question goes out while a collab guest is connected", async () => {
	expect((await pickPage("kitchen / high", "anthropic", { guest: true })).questions).toEqual([]);
});

test("no question goes out while the Essence notice is unanswered", async () => {
	expect((await pickPage("kitchen / high", "anthropic", { share: false })).questions).toEqual([]);
});

test("the landscape list is asked for apart from the documents and passed on as the companion wrote it", async () => {
	const landscapeList = "Your landscapes, one page per area of work:\n- landscape:orchard: The fruit trees.\n";
	const local = new Content(
		new EssenceClient(async req => {
			expect(req.args).toMatchObject({ event: "compact", listBytes: 512 });
			const items = [{ id: "portrait", text: "me", omitted: false }];
			return { v: 1, id: req.id, ok: true, result: { items, omittedIds: [], landscapeList } };
		}),
		"/unused",
		"/unused/consent",
		() => {},
	);
	const { documents, list } = await local.select("compact", budget, undefined, undefined, 0, true, 512);
	expect(list).toBe(landscapeList);
	expect([...documents.keys()]).toEqual(["portrait"]);
});

test("newest sketches stay inside their share and arrive at most once", async () => {
	const select = (items: unknown[]) =>
		new Content(
			new EssenceClient(async req => {
				expect(req.args).toMatchObject({ sketchBytes: 16 });
				return { v: 1, id: req.id, ok: true, result: { items, omittedIds: [] } };
			}),
			"/unused",
			"/unused/consent",
			() => {},
		).select("start", budget, undefined, undefined, 16);
	const sketch = { id: "month:2026-12", text: "- newest", omitted: true };
	const { documents, omitted } = await select([{ id: "portrait", text: "me", omitted: false }, sketch]);
	expect(documents.get("month:2026-12")).toBe("- newest");
	expect([...omitted]).toEqual([]);
	for (const items of [[{ ...sketch, text: "x".repeat(17) }], [sketch, { ...sketch, id: "month:2026-11" }]])
		await expect(select(items)).rejects.toThrow(expect.objectContaining({ code: "transport" }));
});

test("a local Ollama chat is offered no cloud model of its own, and offline none picks the page", async () => {
	const ollama = (id: string) => ({ ...model, provider: "ollama", api: "openai-completions", id });
	const [local, cloud] = [ollama("qwen3:32b"), ollama("gemini-3.5-flash:cloud")];
	const offered: { options: string[]; selected: number }[] = [];
	const ctx = {
		model: local,
		modelRegistry: { getAvailable: () => [local, cloud], find: () => cloud },
		ui: {
			select: async (_title: string, options: string[], { initialIndex }: { initialIndex: number }) =>
				void offered.push({ options, selected: initialIndex }),
		},
	} as unknown as ExtensionContext;
	await choosePageModel(ctx, Settings.isolated({}));
	expect(offered[0]!.selected).toBe(0);
	expect(offered[0]!.options.slice(1)).toEqual([
		"ollama/qwen3:32b",
		"ollama/gemini-3.5-flash:cloud: your messages will also go to Ollama's cloud",
	]);
	const saved = { "essence.pageModel": "ollama/gemini-3.5-flash:cloud" };
	expect(pageModel(ctx, Settings.isolated(saved))?.id).toBe(cloud.id);
	for (const chat of [local, cloud])
		expect(
			pageModel(
				{ ...ctx, model: chat } as unknown as ExtensionContext,
				Settings.isolated({ ...saved, "models.offline": true }),
			),
		).toBeUndefined();
});
