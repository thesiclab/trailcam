import { getPrivateChatReference } from "../../src/session/private-chat-reference";
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EssenceClient } from "../../src/trailcam/essence/client";
import { EssenceProfile } from "../../src/trailcam/essence/consent";
import { Content, budget } from "../../src/trailcam/essence/content";
import { LearningOwners } from "../../src/trailcam/essence/learning-owners";
import { MemoryRuntime } from "../../src/trailcam/essence/memory";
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
		const ctx = {
			hasUI: true,
			mode: "tui",
			model,
			ui: { notify: (message: string) => notices.push(message) },
			sessionManager: {
				getSessionFile: () => "persisted.jsonl",
				getSessionId: () => id,
				getHeader: () => ({}),
				getBranch: () => (resumed ? [{ type: "message", message: { role: "user" } }, ...branch] : branch),
			},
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
		const previousTurn = getPrivateChatReference(ctx.sessionManager)!;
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
		expect(events).toEqual(["start", "input", "compact", "switch", "resume"]);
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
