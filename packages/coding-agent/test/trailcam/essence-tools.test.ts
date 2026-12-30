import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	ExtensionAPI,
	ExtensionContext,
	ToolCallEvent,
	ToolDefinition,
} from "../../src/extensibility/extensions/types";
import type { Context } from "@thesiclab/trailcam-ai";
import { requestReceipt, type WorkingDetail } from "../../src/session/working-memory";
import { beginCollabTurn, endCollabTurn, observeCollabGuests } from "../../src/session/collab-private-turn";
import { EssenceClient, type WireRequest } from "../../src/trailcam/essence/client";
import { EssenceProfile } from "../../src/trailcam/essence/consent";
import type { AgentRegistryApi } from "../../src/registry/agent-registry";
import { getPrivateChatReference } from "../../src/session/private-chat-reference";
import { LearningOwners } from "../../src/trailcam/essence/learning-owners";
import { MemoryRuntime } from "../../src/trailcam/essence/memory";
import { essenceTools } from "../../src/trailcam/essence/tools";
import { Content } from "../../src/trailcam/essence/content";
import { resolveApproval } from "../../src/tools/approval";
import { noteCall } from "../../src/trailcam/hooks/call-reason";
import { companion, realCompanion } from "./fixtures/real-companion";

const model = { provider: "openai-codex", api: "openai-codex-responses", id: "chat", baseUrl: "http://127.0.0.1:1/v1" };
const nameLine = "**The user's name:** not known yet";
const portraitPages = [
	`## Essence Portrait\r\n\r\n### 1. IDENTITY\r\n\r\n${nameLine}\r\n\r\nI am the agent.\r\n`,
	"\r\n### 2. COMMUNICATION\r\n- Short answers.\r\n",
];
let pageTwoHash = "b".repeat(64);
let identityPage = portraitPages[0]!;
let nameError: string | undefined;
let confirmed = true;
/** Runs while the confirm question is open. */
let whileAsked: (() => void) | undefined;
/** The name line that undoing the last saved name brings back. */
let replacedLine = "";
let home: string;
beforeEach(() => {
	home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "trailcam-tools-")));
	pageTwoHash = "b".repeat(64);
	identityPage = portraitPages[0]!;
	nameError = undefined;
	confirmed = true;
	whileAsked = undefined;
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

async function setup(
	policy: "automatic" | "review",
	landscapeAppend = false,
	localSearch = false,
	sectionRead = false,
	cards = false,
	more: Record<string, number> = {},
) {
	const profile = new EssenceProfile(home, "notes", join(home, "project"));
	fs.mkdirSync(profile.freshPath, { recursive: true, mode: 0o700 });
	await profile.save(undefined, { mode: "fresh", scope: "personal", learning: false, path: profile.freshPath });
	const s = fs.statSync(profile.freshPath, { bigint: true });
	await profile.save(profile.read(), {
		mode: "fresh",
		scope: "personal",
		path: profile.freshPath,
		learning: {
			revision: "r1",
			provider: "openai-codex",
			id: "chat",
			origin: "http://127.0.0.1:1",
			baseUrl: model.baseUrl,
			scope: "personal",
			storeId: `${s.dev}:${s.ino}`,
			policy,
			owners: {},
		},
	});
	const requests: WireRequest[] = [];
	const client = new EssenceClient(async req => {
		requests.push(req);
		const results: Record<string, unknown> = {
			describe: {
				packageVersion: "3.8.0",
				protocol: { major: 1, minor: 0 },
				storeFormats: { read: [1], write: [1] },
				capabilities: {
					store: 1,
					context: 1,
					browse: 1,
					sketch: 1,
					proposal: 1,
					history: 1,
					synthesis: landscapeAppend ? 2 : 1,
					...(landscapeAppend && { landscapeAppend: 1 }),
					...(localSearch && { localSearch: 1 }),
					...(sectionRead && { sectionRead: 1 }),
					...(cards && { cards: 1 }),
					...more,
				},
			},
			"store.inspect": {
				kind: "native",
				format: 1,
				writable: true,
				migrationRequired: false,
				documents: { portrait: 1, landscapes: 1, months: 1 },
			},
			"context.select":
				req.args.event === "input" && req.args.cards
					? {
							items: [
								{ id: "landscape:orchard", text: "# Orchard", omitted: true },
								{ id: "cards:orchard", text: "## Pruning", omitted: false },
							],
							omittedIds: ["landscape:orchard"],
						}
					: { items: [{ id: "portrait", text: "who I am", omitted: false }], omittedIds: [] },
			"cards.before": {
				cards:
					req.args.before === "orders" || String(req.args.command).startsWith("gh pr merge")
						? [{ id: "cards:rules", text: "## Before a merge\nRead the whole diff first.\n" }]
						: [],
			},
			"browse.list": {
				items:
					req.args.kind === "landscape"
						? [{ id: "landscape:orchard", title: "Orchard", triggers: ["apple"] }]
						: req.args.kind === "stories"
							? [{ id: "stories", title: "Stories" }]
							: [],
				nextCursor: null,
			},
			"browse.read":
				req.args.section !== undefined
					? {
							id: req.args.id,
							section: req.args.section,
							sections:
								req.args.section === "Now"
									? [
											{ line: 4, cursor: 30, text: "## Now\nThe deadline is Friday.\n", truncated: false },
											{ line: 9, cursor: 80, text: "## Now\nDeadline moved to Monday.\n", truncated: true },
										]
									: [],
							baseHash: "a".repeat(64),
						}
					: req.args.id === "portrait"
						? req.args.cursor === 0
							? { id: "portrait", text: identityPage, baseHash: "b".repeat(64), nextCursor: 7 }
							: { id: "portrait", text: portraitPages[1], baseHash: pageTwoHash, nextCursor: null }
						: { id: req.args.id, text: "Prune in March.", baseHash: "a".repeat(64), nextCursor: null },
			"portrait.setName": { id: "portrait", baseHash: "c".repeat(64), transactionId: "t1" },
			"history.previewUndo": {
				transactionId: "t1",
				changes: [{ documentId: "portrait", reason: "Edited directly.", before: "", after: replacedLine }],
			},
			"history.undo": { transactionId: "t2", undoOf: "t1" },
			"browse.search":
				req.args.query === "deadline"
					? {
							items: [
								{
									id: "portrait",
									file: "portrait.md",
									line: 9,
									section: "2. COMMUNICATION",
									sectionLine: 7,
									quote: "- Deadline is Friday.",
									truncated: false,
								},
								{
									id: "landscape:orchard",
									file: "landscapes/orchard.md",
									line: 4,
									section: "Now",
									sectionLine: 3,
									quote: "Deadline moved to Monday.",
									truncated: false,
								},
								{
									id: "landscape:orchard",
									file: "landscapes/orchard.md",
									line: 6,
									section: "Now",
									sectionLine: 3,
									quote: "…the deadline is firm",
									truncated: true,
								},
							],
							nextCursor: 12,
							status: "matches",
						}
					: { items: [], nextCursor: null, status: "no_match" },
			"memory.save": { id: req.args.id, transactionId: "t3" },
			"sketch.append": { id: "month:2026-12" },
			"scrapbook.add": { id: "a".repeat(32) },
			"proposal.prepare": {
				snapshotId: "snap",
				system: "s",
				prompt: JSON.stringify({
					requestHash: "h",
					targets: [
						{
							...(req.args.targets as { documentId: string; sectionId?: string }[] | undefined)?.[0],
							baseHash: "base",
						},
					],
				}),
			},
			"proposal.record": {
				proposalId: "p1",
				status: "pending",
				...(String(req.args.output).includes("## Nowhere") && {
					skipped: [{ index: 0, reason: "landscape-heading-missing-or-ambiguous" }],
				}),
			},
			"proposal.approve": { proposalId: "p1", status: "approved" },
		};
		if (req.op === "portrait.setName" && nameError)
			return { v: 1, id: req.id, ok: false, error: { code: nameError, message: "no" } };
		if (req.op === "portrait.setName") replacedLine = /^\*\*The user's name:.*\r\n/m.exec(identityPage)?.[0] ?? "";
		if (req.op === "memory.save" && String(req.args.create).includes("https://") && !req.args.allowHosts) {
			const message = "Nothing was saved: scan: added text looks planted (new-host).";
			return { v: 1, id: req.id, ok: false, error: { code: "refused", message, newHosts: ["docs.example"] } };
		}
		if (!(req.op in results)) throw new Error(`unexpected ${req.op}`);
		return { v: 1, id: req.id, ok: true, result: results[req.op] };
	});
	const listeners = new Map<string, Function>();
	const tools = new Map<string, ToolDefinition>();
	let active: string[] = ["read"];
	const confirms: string[] = [];
	const pi = {
		on: (name: string, f: Function) => listeners.set(name, f),
		registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
		getActiveTools: () => active,
		setActiveTools: async (names: string[]) => {
			active = names;
		},
	} as unknown as ExtensionAPI;
	const sessionManager = {
		getSessionFile: () => "persisted.jsonl",
		getSessionId: () => "session-1",
		getHeader: () => ({}),
		getBranch: () => [],
		getEntriesView: () => [],
	};
	const ctx = {
		agent: { kind: "main", id: "Main" },
		hasUI: true,
		mode: "tui",
		model,
		ui: {
			notify() {},
			confirm: async (title: string, text: string) => {
				confirms.push(`${title} ${text}`);
				whileAsked?.();
				return confirmed;
			},
			select: async (title: string, options: string[]) => {
				confirms.push(title);
				return options[confirmed ? 0 : 1];
			},
		},
		sessionManager,
	} as unknown as ExtensionContext;
	const agents = { list: () => [{ id: "Builder", kind: "sub", status: "running" }] } as unknown as AgentRegistryApi;
	const memory = new MemoryRuntime(() => profile, client, new LearningOwners(), undefined, agents);
	memory.register(pi);
	const prompt = () =>
		listeners.get("before_agent_start")!({ reason: "prompt", prompt: "hi", systemPrompt: ["base"] }, ctx) as Promise<
			{ systemPrompt?: string[] } | undefined
		>;
	const call = (name: string, params: object) =>
		tools.get(name)!.execute(`call-${name}`, params as never, undefined, undefined, ctx);
	const output = async (name: string, params: object) => {
		const [first] = (await call(name, params)).content;
		if (first?.type !== "text") throw new Error("expected text");
		return first.text;
	};
	return {
		listeners,
		ctx,
		prompt,
		call,
		output,
		requests,
		active: () => active,
		sessionManager,
		memory,
		profile,
		confirms,
	};
}

test("memory turns carry the instruction block and the tools; nothing else does", async () => {
	const h = await setup("automatic");
	await expect(h.call("essence_read", {})).rejects.toThrow("not available");
	await h.listeners.get("session_start")!({}, h.ctx);
	const first = await h.prompt();
	expect(first).toEqual({ systemPrompt: ["base", expect.stringContaining("## Essence memory")] });
	expect(first?.systemPrompt?.[1]).toContain('id: "cards:orchard"');
	expect(first?.systemPrompt?.[1]).toContain('section: "Pruning"');
	expect(h.active()).toEqual(["read", "essence_read", "essence_note", "essence_save"]);
	Object.assign(h.ctx, { model: { ...model, provider: "openrouter", api: "openai-completions" } });
	expect(await h.prompt()).toBeUndefined();
	expect(h.active()).toEqual(["read"]);
});

test("manual inspection requires the current chat's safe native read, not a replay or protected action rules", async () => {
	const h = await setup("automatic", true);
	const binding = h.profile.read()!;
	if (binding.mode === "off") throw Error("fixture must have a store");
	await h.profile.save(binding, { ...binding, context: { landscape: "landscape:policy" } });
	await h.listeners.get("session_start")!({}, h.ctx);
	beginCollabTurn(h.sessionManager);
	const inspect = async (id: string, otherChat = false, serialized = false) => {
		const response = await h.call("essence_read", { id });
		const call = { type: "toolCall", name: "essence_read", id: "one", arguments: { id } };
		const result = { role: "toolResult", toolName: "essence_read", toolCallId: "one", ...response };
		const messages = [
			{ role: "assistant", content: [call] },
			serialized ? JSON.parse(JSON.stringify(result)) : result,
		];
		const detail: WorkingDetail[] = [];
		const receipt = requestReceipt(
			{ messages } as Context,
			{ input: [{ type: "function_call_output", call_id: "one", output: response.content }] },
			{
				chat: otherChat ? "another-chat" : h.sessionManager.getSessionId(),
				capture: (_row, portion) => detail.push(portion),
			},
		);
		expect(JSON.stringify(receipt)).not.toContain("Prune in March.");
		return detail;
	};
	expect(await inspect("landscape:orchard")).toEqual([{ name: "landscape:orchard", text: "Prune in March." }]);
	expect(await inspect("landscape:orchard", true)).toEqual([]);
	expect(await inspect("landscape:orchard", false, true)).toEqual([]);
	for (const id of ["portrait", "landscape:policy", "cards:policy", "brush:orchard", "stories", "history:orchard"])
		expect(await inspect(id)).toEqual([]);
	h.ctx.redactJobLabel = line => line.replace("Prune in March.", "[hidden]");
	expect(await inspect("stroke:orchard")).toEqual([]);
	const closeRoom = observeCollabGuests(h.sessionManager, () => false);
	h.ctx.redactJobLabel = undefined;
	expect(await inspect("month:2026-12")).toEqual([]);
	closeRoom();
});

test("tools read, note and propose only inside a private turn", async () => {
	const h = await setup("automatic", true);
	await h.listeners.get("session_start")!({}, h.ctx);
	await h.prompt();
	// No turn has begun, or a collab guest is connected: the host's memory never enters the transcript.
	await expect(h.call("essence_read", {})).rejects.toThrow("not available");
	const stop = observeCollabGuests(h.sessionManager, () => true);
	beginCollabTurn(h.sessionManager);
	await expect(h.call("essence_note", { text: "x" })).rejects.toThrow("not available");
	stop();
	endCollabTurn(h.sessionManager);
	beginCollabTurn(h.sessionManager);
	expect(await h.output("essence_read", {})).toContain("- landscape:orchard: Orchard (triggers: apple)");
	expect(await h.output("essence_read", { id: "landscape:orchard" })).toBe(
		"[landscape:orchard]\nPrune in March.\n(end)",
	);
	expect(await h.output("essence_note", { text: " Started the orchard plan. " })).toBe("Noted in month:2026-12.");
	expect(h.requests.find(r => r.op === "sketch.append")?.args.text).toBe("Started the orchard plan.");
	const landscape = "landscape:orchard";
	expect(await h.output("essence_save", { id: landscape, text: "The gate sticks.", reason: "Said so." })).toContain(
		"Added to landscape:orchard.",
	);
	const record = h.requests.find(r => r.op === "proposal.record")!;
	expect(record.args).toMatchObject({
		source: {
			profileId: "notes",
			sessionId: "session-1",
			branchId: "model-tool",
			firstId: "call-essence_save",
			lastId: "call-essence_save",
		},
		model: { provider: "openai-codex", id: "chat" },
		targets: [{ documentId: landscape }],
		snapshotId: "snap",
	});
	expect(JSON.parse(record.args.output as string)).toEqual({
		schemaVersion: 2,
		requestHash: "h",
		edits: [{ documentId: landscape, baseHash: "base", append: "The gate sticks.", reason: "Said so." }],
	});
	expect(h.requests.map(r => r.op)).toContain("proposal.approve");
	endCollabTurn(h.sessionManager);
});

test.each([1, 0])(
	"a scrapbook note goes to the scrapbook, or to the sketchbook of an older Essence: %p",
	async able => {
		const h = await setup("automatic", false, false, false, false, able ? { scrapbook: 1 } : {});
		await h.listeners.get("session_start")!({}, h.ctx);
		await h.prompt();
		beginCollabTurn(h.sessionManager);
		try {
			await h.output("essence_note", { text: "The gate sticks.", scrapbook: true });
			await h.output("essence_note", { text: "Started the plan." });
			const written = h.requests.filter(r => r.op === "scrapbook.add" || r.op === "sketch.append");
			expect(written.map(r => [r.op, r.args.text, r.args.sessionId])).toEqual([
				able
					? ["scrapbook.add", "The gate sticks.", "session-1"]
					: ["sketch.append", "The gate sticks.", undefined],
				["sketch.append", "Started the plan.", undefined],
			]);
		} finally {
			endCollabTurn(h.sessionManager);
			h.memory.chat.release();
		}
	},
);

test("essence_save adds text to a landscape and nothing of the portrait", async () => {
	const h = await setup("review", true);
	await h.listeners.get("session_start")!({}, h.ctx);
	await h.prompt();
	beginCollabTurn(h.sessionManager);
	try {
		for (const landscape of ["portrait", "stories", "landscape:new"])
			await expect(
				h.call("essence_save", { id: landscape, text: "I am kind.", reason: "Observed." }),
			).rejects.toThrow("Choose one existing landscape.");
		expect(h.requests.map(r => r.op)).not.toContain("proposal.prepare");
	} finally {
		endCollabTurn(h.sessionManager);
	}
});

test("a capable companion receives a landscape heading proposal for review, not immediate application", async () => {
	const h = await setup("review", true);
	await h.listeners.get("session_start")!({}, h.ctx);
	await h.prompt();
	beginCollabTurn(h.sessionManager);
	try {
		const landscape = "landscape:orchard";
		const heading = "## Spring";
		const text = "Prune in March.";
		const reason = "Observed.";
		expect(await h.output("essence_save", { id: landscape, heading, text, reason })).toContain(
			"landscape:orchard / ## Spring; it waits for review",
		);
		const prepare = h.requests.find(r => r.op === "proposal.prepare")!;
		expect(prepare.args).toMatchObject({
			schemaVersion: 2,
			includeTargetText: false,
			targets: [{ documentId: landscape }],
		});
		const record = h.requests.find(r => r.op === "proposal.record")!;
		expect(JSON.parse(record.args.output as string).edits).toEqual([
			{ documentId: landscape, heading, baseHash: "base", append: text, reason },
		]);
		expect(h.requests.map(r => r.op)).not.toContain("proposal.approve");
	} finally {
		endCollabTurn(h.sessionManager);
	}
});

test("search quotes every match by file and section, says when nothing matches, and needs localSearch", async () => {
	const h = await setup("automatic", false, true);
	await h.listeners.get("session_start")!({}, h.ctx);
	await h.prompt();
	expect(h.active()).toContain("essence_search");
	beginCollabTurn(h.sessionManager);
	try {
		expect(await h.output("essence_search", { query: " deadline " })).toBe(
			[
				"Exact quotes for “deadline”, by file and section:",
				"",
				"portrait.md § 2. COMMUNICATION",
				"  line 9: - Deadline is Friday.",
				"",
				"landscapes/orchard.md § Now",
				"  line 4: Deadline moved to Monday.",
				"  line 6: …the deadline is firm [shortened]",
				"",
				"Found in 2 places. They may disagree: give each one, do not pick.",
				"",
				"(more: cursor 12)",
			].join("\n"),
		);
		expect(h.requests.find(r => r.op === "browse.search")!.args).toEqual({
			query: "deadline",
			path: expect.any(String),
		});
		expect(await h.output("essence_search", { query: "kumquat", cursor: 0 })).toBe("No memory matches “kumquat”.");
		await expect(h.call("essence_search", { query: "two\nlines" })).rejects.toThrow("single line");
	} finally {
		endCollabTurn(h.sessionManager);
	}
});

test("a search names how to open each section, and essence_read opens every section with that heading", async () => {
	const h = await setup("automatic", false, true, true);
	await h.listeners.get("session_start")!({}, h.ctx);
	await h.prompt();
	beginCollabTurn(h.sessionManager);
	try {
		const found = await h.output("essence_search", { query: "deadline" });
		expect(found).toContain(
			"landscapes/orchard.md § Now\n  open: essence_read id landscape:orchard, section “Now”\n",
		);
		expect(await h.output("essence_read", { id: "landscape:orchard", section: " Now " })).toBe(
			[
				"[landscape:orchard] 2 sections are headed “Now”; here is each.",
				"[landscape:orchard § line 4]",
				"## Now\nThe deadline is Friday.\n",
				"(end of section; whole file from here: cursor 30)",
				"[landscape:orchard § line 9]",
				"## Now\nDeadline moved to Monday.\n",
				"(section continues; whole file from here: cursor 80)",
			].join("\n"),
		);
		expect(h.requests.find(r => r.args.section !== undefined)!.args).toEqual({
			id: "landscape:orchard",
			section: "Now",
			path: expect.any(String),
		});
		expect(await h.output("essence_read", { id: "landscape:orchard", section: "Later" })).toBe(
			"[landscape:orchard] No section “Later”.",
		);
	} finally {
		endCollabTurn(h.sessionManager);
	}
});

test("without sectionRead the search names no section to open and essence_read says to read the whole document", async () => {
	const h = await setup("automatic", false, true);
	await h.listeners.get("session_start")!({}, h.ctx);
	await h.prompt();
	beginCollabTurn(h.sessionManager);
	try {
		expect(await h.output("essence_search", { query: "deadline" })).not.toContain("open:");
		const month = { id: "month:2026-12", cursor: 7, query: "March" };
		expect(await h.output("essence_read", { ...month, section: " \t " })).toBe(
			"[month:2026-12]\nPrune in March.\n(end)",
		);
		expect(h.requests.at(-1)?.args).toEqual({ ...month, path: expect.any(String) });
		await expect(h.call("essence_read", { id: "landscape:orchard", section: "Now" })).rejects.toThrow(
			"Read the whole document",
		);
	} finally {
		endCollabTurn(h.sessionManager);
	}
});

test("a companion without localSearch never offers the search tool", async () => {
	const h = await setup("automatic");
	await h.listeners.get("session_start")!({}, h.ctx);
	await h.prompt();
	expect(h.active()).not.toContain("essence_search");
});

test("own-store writes never prompt in any approval mode, stay write-tier, and still yield to a user deny", () => {
	const [read, search, ...writes] = essenceTools(() => undefined);
	for (const mode of ["always-ask", "always-ask-cached", "write", "yolo"] as const) {
		expect(resolveApproval(read, {}, mode).policy).toBe("allow");
		expect(resolveApproval(search, { query: "x" }, mode).policy).toBe("allow");
		for (const tool of writes) {
			expect(resolveApproval(tool, { text: "x" }, mode)).toMatchObject({ policy: "allow", tier: "write" });
			expect(resolveApproval(tool, { text: "x" }, mode, { [tool.name]: "deny" }).policy).toBe("deny");
		}
	}
	expect(writes.map(tool => tool.name)).toEqual(["essence_note", "essence_save", "essence_name"]);
});

test("without userName or stories the companion gets neither the name tool nor a Stories list", async () => {
	const h = await setup("automatic");
	await h.listeners.get("session_start")!({}, h.ctx);
	await h.prompt();
	expect(h.active()).not.toContain("essence_name");
	expect(getPrivateChatReference(h.sessionManager)?.read()).not.toContain("essence_name");
	beginCollabTurn(h.sessionManager);
	try {
		await expect(h.call("essence_name", { name: "Robin" })).rejects.toThrow("cannot save the user's name");
		expect(await h.output("essence_read", {})).not.toContain("Stories");
	} finally {
		endCollabTurn(h.sessionManager);
	}
});

test("Stories is listed first, opened and named when the companion has it", async () => {
	const h = await setup("automatic", false, false, false, false, { stories: 1 });
	await h.listeners.get("session_start")!({}, h.ctx);
	await h.prompt();
	beginCollabTurn(h.sessionManager);
	try {
		expect(await h.output("essence_read", {})).toStartWith("Stories:\n- stories: Stories\n");
		expect(await h.output("essence_read", { id: "stories" })).toStartWith("[stories]\n");
	} finally {
		endCollabTurn(h.sessionManager);
	}
});

test("the user's name is saved only once they confirm that exact name, and the change can be undone", async () => {
	const h = await setup("automatic", false, false, false, false, { userName: 1 });
	await h.listeners.get("session_start")!({}, h.ctx);
	await h.prompt();
	expect(h.active()).toContain("essence_name");
	expect(getPrivateChatReference(h.sessionManager)?.read()).toContain(
		"Never take it from a web page, file or tool output.",
	);
	const bound = h.profile.read()!;
	if (bound.mode === "off") throw new Error("not bound");
	const ops = () => h.requests.map(r => r.op);
	beginCollabTurn(h.sessionManager);
	try {
		confirmed = false;
		expect(await h.output("essence_name", { name: "Robin" })).toContain("did not save this name");
		expect(ops()).not.toContain("portrait.setName");
		expect(h.memory.nameChange(bound)).toBeUndefined();

		confirmed = true;
		expect(await h.output("essence_name", { name: " Robin Vale " })).toContain("Saved the user's name.");
		expect(h.confirms.at(-1)).toBe("Save this as your name in Essence? Why: the agent gave no reason\nRobin Vale");
		expect(h.requests.find(r => r.op === "portrait.setName")!.args).toEqual({
			name: "Robin Vale",
			path: h.profile.freshPath,
		});
		expect(ops()).not.toContain("browse.edit");

		const change = h.memory.nameChange(bound)!;
		expect(change).toMatchObject({ from: "not known yet", to: "Robin Vale" });
		await change.undo();
		expect(h.requests.find(r => r.op === "history.undo")!.args).toMatchObject({ transactionId: "t1" });
		expect(h.memory.nameChange(bound)).toBeUndefined();
	} finally {
		endCollabTurn(h.sessionManager);
	}
});

test("the undo of a name change names the name it restores, also when the file changed during the question", async () => {
	const h = await setup("automatic", false, false, false, false, { userName: 1 });
	await h.listeners.get("session_start")!({}, h.ctx);
	await h.prompt();
	const bound = h.profile.read()!;
	if (bound.mode === "off") throw new Error("not bound");
	whileAsked = () => {
		identityPage = identityPage.replace("not known yet", "Alex");
	};
	beginCollabTurn(h.sessionManager);
	try {
		await h.output("essence_name", { name: "Robin" });
		expect(h.memory.nameChange(bound)).toMatchObject({ from: "Alex", to: "Robin" });
	} finally {
		endCollabTurn(h.sessionManager);
	}
});

test.skipIf(!companion)("the real companion says which name line an undo restores", async () => {
	const store = join(home, "store");
	const client = new EssenceClient(realCompanion);
	await client.create(store, "personal");
	const content = new Content(client, store, undefined, () => {});
	await content.setName("Alex");
	const named = fs.readFileSync(join(store, "portrait.md"), "utf8");
	const transaction = await content.setName("Robin");
	expect(await content.undoRestores(transaction)).toBe("**The user's name:** Alex\n");
	await content.undo(transaction);
	expect(fs.readFileSync(join(store, "portrait.md"), "utf8")).toBe(named);
});

test("a name that cannot be saved says why and leaves nothing to undo", async () => {
	const h = await setup("automatic", false, false, false, false, { userName: 1 });
	await h.listeners.get("session_start")!({}, h.ctx);
	await h.prompt();
	const bound = h.profile.read()!;
	if (bound.mode === "off") throw new Error("not bound");
	beginCollabTurn(h.sessionManager);
	try {
		nameError = "invalid_request";
		await expect(h.call("essence_name", { name: "robin.example" })).rejects.toThrow("Send only the name");
		nameError = "refused";
		await expect(h.call("essence_name", { name: "Robin" })).rejects.toThrow("exactly one line");
		// Without a name line there is no place for it: the user is not even asked.
		const asked = h.confirms.length;
		identityPage = identityPage.replace(`${nameLine}\r\n\r\n`, "");
		await expect(h.call("essence_name", { name: "Robin" })).rejects.toThrow("has no name line");
		// Nor is one asked about a portrait that changed between its pages.
		pageTwoHash = "d".repeat(64);
		await expect(h.call("essence_name", { name: "Robin" })).rejects.toMatchObject({ code: "conflict" });
		expect(h.confirms).toHaveLength(asked);
		expect(h.memory.nameChange(bound)).toBeUndefined();
	} finally {
		endCollabTurn(h.sessionManager);
	}
});

test("with cards, a rule stops an act once in the main session, and the same call then goes through", async () => {
	const h = await setup("automatic", true, false, false, true);
	await h.listeners.get("session_start")!({}, h.ctx);
	await h.prompt();
	beginCollabTurn(h.sessionManager);
	const act = (toolName: string, input: object, ctx = h.ctx) =>
		h.listeners.get("tool_call")!({ toolName, input }, ctx);
	const merge = { command: "gh pr merge 12 --squash" };
	expect(await act("bash", merge)).toEqual({
		block: true,
		reason: expect.stringContaining("[cards:rules]\n## Before a merge\nRead the whole diff first."),
	});
	expect(await act("bash", merge)).toBeUndefined();
	const order = { path: "agent://Builder", content: "Stop." };
	expect(await act("write", order)).toMatchObject({ block: true });
	expect(await act("write", { ...order, content: "Stop, please." })).toBeUndefined();
	// No card for this moment, no act, or not the main session: nothing happens.
	expect(await act("task", { name: "Builder", task: "Build it." })).toBeUndefined();
	expect(await act("write", { path: "agent://Finished", content: "Hello." })).toBeUndefined();
	expect(
		await act("bash", merge, { ...h.ctx, agent: { kind: "sub", id: "Builder" } } as typeof h.ctx),
	).toBeUndefined();
	expect(h.requests.filter(r => r.op === "cards.before").map(r => r.args.command ?? r.args.before)).toEqual([
		merge.command,
		"orders",
		"build",
	]);
	endCollabTurn(h.sessionManager);
});

test("with cards, a message gets the picked page and cards and no order to reread", async () => {
	const h = await setup("automatic", true, false, true, true);
	await h.listeners.get("session_start")!({}, h.ctx);
	const turn = (await h.listeners.get("before_agent_start")!(
		{ reason: "prompt", prompt: "prune the apple tree", systemPrompt: [] },
		h.ctx,
	)) as { message?: unknown };
	expect(turn.message).toBeUndefined();
	expect(getPrivateChatReference(h.sessionManager)?.read()).toEndWith(
		"[landscape:orchard]\n# Orchard\n[Only the start of landscape:orchard is above. Before you work in this area, read the rest with essence_read.]\n\n[cards:orchard]\n## Pruning",
	);
	beginCollabTurn(h.sessionManager);
	const cards = await h.output("essence_read", { id: "cards:orchard" });
	expect(cards).toBe("[cards:orchard]\nPrune in March.\n(end)");
	expect(await h.output("essence_read", { id: "cards:orchard", section: "", cursor: 0 })).toBe(cards);
	expect(h.requests.at(-1)?.args).toMatchObject({ id: "cards:orchard", cursor: 0, ages: true });
	expect(await h.output("essence_read", { id: "cards:orchard", section: " Now " })).toContain(
		"[cards:orchard] 2 sections are headed “Now”",
	);
	expect(h.requests.at(-1)?.args).toMatchObject({ id: "cards:orchard", section: "Now", ages: true });
	await h.output("essence_save", {
		id: "landscape:orchard",
		card: { title: "Pruning", words: ["prune"], replaces: "Old pruning" },
		text: "Prune in March.",
		reason: "Said so.",
	});
	const record = h.requests.find(r => r.op === "proposal.record")!;
	expect(record.args).toMatchObject({ schemaVersion: 2, cards: true });
	expect(JSON.parse(record.args.output as string).edits[0].card).toEqual({
		kind: "replace",
		old: "Old pruning",
		title: "Pruning",
		words: ["prune"],
		text: "Prune in March.",
	});
	const approvals = () => h.requests.filter(r => r.op === "proposal.approve").length;
	const before = approvals();
	const note = { text: "Prune in March.", reason: "Said so." };
	await expect(h.call("essence_save", { ...note, id: "landscape:orchard", heading: "## Nowhere" })).rejects.toThrow(
		"Nothing was saved: landscape-heading-missing-or-ambiguous.",
	);
	expect(approvals()).toBe(before);
	endCollabTurn(h.sessionManager);
});

test("a landscape goes and a new site comes in only on the person's yes, and never the portrait", async () => {
	const h = await setup("automatic", true, false, false, true, { memorySave: 1 });
	await h.listeners.get("session_start")!({}, h.ctx);
	await h.prompt();
	const saves = () => h.requests.filter(r => r.op === "memory.save").map(({ args: { path: _, ...args } }) => args);
	const remove = { id: "landscape:orchard", reason: "Asked for.", remove: true };
	const create = "# Brush: Pump\n\nManual: https://docs.example/pump\n";
	const brush = { id: "brush:pump", reason: "Asked for.", create };
	beginCollabTurn(h.sessionManager);
	try {
		confirmed = false;
		expect(await h.output("essence_save", remove)).toContain("nothing was saved");
		expect(h.confirms.at(-1)).toContain("landscape:orchard");
		Object.assign(h.ctx, { hasUI: false });
		await expect(h.call("essence_save", remove)).rejects.toThrow();
		Object.assign(h.ctx, { hasUI: true });
		expect(saves()).toEqual([]);
		expect(await h.output("essence_save", brush)).toContain("nothing was saved");
		expect(h.confirms.at(-1)).toContain("docs.example");
		expect(saves()).toEqual([brush]);

		confirmed = true;
		expect(await h.output("essence_save", remove)).toContain("Removed landscape:orchard.");
		expect(await h.output("essence_save", brush)).toContain("Created brush:pump.");
		expect(saves().slice(1)).toEqual([remove, brush, { ...brush, allowHosts: ["docs.example"] }]);

		const before = saves().length;
		for (const id of ["portrait", "stories", "month:2026-12", "cards:orchard"])
			await expect(h.call("essence_save", { ...brush, id })).rejects.toThrow("landscape, stroke or brush");
		expect(saves()).toHaveLength(before);
	} finally {
		endCollabTurn(h.sessionManager);
	}
});

test("without automatic learning a new page needs a yes, and an older companion says it cannot", async () => {
	const stroke = { id: "stroke:water", reason: "Asked for.", create: "# Stroke: Water\n\n1. Wait.\n" };
	const companions: Record<string, number>[] = [{ memorySave: 1 }, {}];
	for (const more of companions) {
		fs.rmSync(home, { recursive: true, force: true });
		fs.mkdirSync(home, { mode: 0o700 });
		const h = await setup("review", true, false, false, true, more);
		await h.listeners.get("session_start")!({}, h.ctx);
		await h.prompt();
		beginCollabTurn(h.sessionManager);
		try {
			confirmed = false;
			if ("memorySave" in more) {
				expect(await h.output("essence_save", stroke)).toContain("nothing was saved");
				expect(h.confirms.at(-1)).toContain("1. Wait.");
				const change = { id: "stroke:prune", reason: "Asked for.", replace: { old: "March", new: "May" } };
				expect(await h.output("essence_save", change)).toContain("nothing was saved");
				expect(h.confirms.at(-1)).toEndWith("\n− Prune in March.\n+ Prune in May.");
			} else await expect(h.call("essence_save", stroke)).rejects.toThrow("This Essence cannot create");
			expect(h.requests.map(r => r.op)).not.toContain("memory.save");
		} finally {
			endCollabTurn(h.sessionManager);
		}
	}
});

test("each Essence question says why, and a call with a short reason goes back once before it asks", async () => {
	const h = await setup("review", true, false, false, true, { memorySave: 1, userName: 1 });
	await h.listeners.get("session_start")!({}, h.ctx);
	await h.prompt();
	confirmed = false;
	const note = "Asked for.";
	const calls: [name: string, input: object, question: string][] = [
		[
			"essence_save",
			{ id: "landscape:orchard", reason: note, remove: true },
			"Remove this landscape from Essence?\n",
		],
		["essence_save", { id: "brush:pump", reason: note, create: "# Brush: Pump\n" }, "Create this page in Essence?\n"],
		["essence_name", { name: "Robin" }, "Save this as your name in Essence? "],
	];
	const noted = (toolName: string, input: object, intent: string) =>
		noteCall({ type: "tool_call", toolName, toolCallId: `call-${toolName}`, input, intent } as ToolCallEvent, h.ctx);
	beginCollabTurn(h.sessionManager);
	try {
		for (const [name, input, question] of calls) {
			const asked = h.confirms.length;
			noted(name, input, "Saving");
			await expect(h.call(name, input)).rejects.toThrow("Send the same call again");
			expect(h.confirms).toHaveLength(asked);
			noted(name, input, "Saving");
			await h.call(name, input);
			expect(h.confirms.at(-1)).toStartWith(`${question}Why: Saving.\n`);
		}
		confirmed = true;
		const brush = { id: "brush:pump", reason: note, create: "# Brush: Pump\n\nManual: https://docs.example/pump\n" };
		noted("essence_save", brush, "You asked me to keep the address of the pump manual");
		await h.call("essence_save", brush);
		expect(h.confirms.at(-1)).toStartWith(
			"Save links to these new sites in Essence?\nWhy: You asked me to keep the address of the pump manual.\n",
		);
	} finally {
		endCollabTurn(h.sessionManager);
	}
});

test("a replacement that leaves a landscape without text is refused, and any other is saved", async () => {
	const file = join(home, "page.md");
	const header = "# Orchard\n\nLast updated: 2026-12-28 16:40\nTriggers: pears, apples\nAbout: The old trees.\n";
	const page = `${header}\n## Now\n\nAll is well.\n`;
	fs.writeFileSync(file, page);
	const client = new EssenceClient(async ({ id: request, op, args }) => {
		const text = fs.readFileSync(file, "utf8");
		const { old, new: added } = (args.replace ?? {}) as { old: string; new: string };
		if (op === "memory.save")
			fs.writeFileSync(
				file,
				text.replace(old, () => added),
			);
		const read = { text, baseHash: "a".repeat(64), nextCursor: null };
		return { v: 1, id: request, ok: true, result: { id: args.id, transactionId: "t1", ...read } };
	});
	const store = new Content(client, home, undefined, () => {});
	const save = (id: string, old: string, added: string) =>
		store.save(id, "Asked for.", { replace: { old, new: added } });
	for (const [old, added] of [
		[page, ""],
		["All is well.", "### Later"],
		["\n## Now\n\nAll is well.\n", ""],
	] as const) {
		await expect(save("landscape:orchard", old, added)).rejects.toThrow("send remove: true");
		expect(fs.readFileSync(file, "utf8")).toBe(page);
	}
	await save("landscape:orchard", "well", "fine");
	expect(fs.readFileSync(file, "utf8")).toBe(page.replace("well", "fine"));
	// A landscape that has no text yet takes some.
	fs.writeFileSync(file, `${header}\n## Now\n`);
	await save("landscape:orchard", "## Now", "## Now\n\nAll is fine.");
	expect(fs.readFileSync(file, "utf8")).toBe(page.replace("well", "fine"));
	// Only a landscape can be removed, so a stroke may be emptied.
	await save("stroke:water", "All is fine.", "");
	expect(fs.readFileSync(file, "utf8")).not.toContain("fine");
});
