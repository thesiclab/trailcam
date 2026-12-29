import { afterEach, expect, it } from "bun:test";
import { withAnthropicCompactionPreserveData } from "@thesiclab/trailcam-agent-core/compaction";
import type { AnthropicMessageParam } from "@thesiclab/trailcam-ai/providers/anthropic";
import { getBundledModel } from "@thesiclab/trailcam-catalog/models";
import { Settings } from "../../src/config/settings";
import { textEvents } from "../../../ai/test/helpers/tai10-anthropic";
import { sseResponse } from "../../../ai/test/helpers/tai5";
import {
	beginCollabTurn,
	endCollabTurn,
	observeCollabGuests,
	privateTurnId,
	withoutPrivateTurnHistory,
} from "../../src/session/collab-private-turn";
import type { SessionEntry, SessionMessageEntry } from "../../src/session/session-entries";
import { privateChatBaseUrl, setPrivateChatReference } from "../../src/session/private-chat-reference";
import { SessionManager } from "../../src/session/session-manager";
import { assistantMessage } from "../helpers/agent-session-8";
import { LeanSessionKit } from "../helpers/sdk-lean-session";
import { cleanupCollab, hostFixture, startHost } from "../helpers/ucodingagen12";
import { installInMemoryRelay } from "./helpers/in-memory-relay";
import { waitFor } from "./helpers/throttled-host";

afterEach(cleanupCollab);

it("projects an in-flight private turn and its disk replay, but never sends memory or private history while sharing", async () => {
	installInMemoryRelay();
	const memory = "memory-only-cloudberry";
	const prompt = "private-prompt-alder";
	const answer = "private-answer-spruce";
	const shared = "shared-question-willow";
	const bodies: string[] = [];
	const release = Promise.withResolvers<void>();
	using server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			const body = await req.text();
			bodies.push(body);
			const solo = body.includes(prompt);
			if (solo) await release.promise;
			return sseResponse(
				textEvents(solo ? answer : "shared answer")
					.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
					.join(""),
			);
		},
	});
	await using kit = new LeanSessionKit("private-collab-", { keys: ["anthropic"] });
	const model = { ...getBundledModel("anthropic", "claude-sonnet-4-5"), baseUrl: server.url.origin };
	const manager = SessionManager.create(kit.dir.path(), kit.dir.join("sessions"));
	const session = await kit.start({
		sessionManager: manager,
		model,
		getApiKey: async () => "test-key",
		cacheWarming: "off",
	});
	setPrivateChatReference(manager, {
		model: `${model.provider}/${model.id}`,
		endpoint: new Bun.CryptoHasher("sha256").update(privateChatBaseUrl(model)!).digest("hex"),
		read: () => memory,
	});
	const { ctx } = hostFixture();
	Object.assign(ctx, { session, sessionManager: manager });
	const room = await startHost(ctx);
	const notices: string[] = [];
	session.subscribe(e => {
		if (e.type === "notice") notices.push(e.message);
	});
	const pending = session.prompt(prompt);
	const late = await (async () => {
		try {
			await waitFor(() => bodies.some(b => b.includes(memory)), "private dispatch did not reach provider");
			const guest = room.join("late reader");
			await waitFor(() => guest.frames.some(f => f.t === "snapshot-chunk" && f.final), "missing private snapshot");
			return guest;
		} finally {
			release.resolve();
			await pending;
		}
	})();
	await session.waitForIdle();
	session.emitNotice("info", "idle public notice");
	await waitFor(() => JSON.stringify(late.frames).includes("idle public notice"), "private turn did not end");
	await session.prompt(shared);
	await session.waitForIdle();
	const sharedRequests = bodies.filter(b => b.includes(shared));
	expect(sharedRequests.length).toBeGreaterThan(0);
	for (const secret of [memory, prompt, answer]) expect(sharedRequests.join("")).not.toContain(secret);
	expect(notices.filter(n => n.includes("collab guest is connected"))).toHaveLength(1);
	await waitFor(() => JSON.stringify(late.frames).includes("shared answer"), "missing shared response");
	const live = JSON.stringify(late.frames);
	expect(live).toContain("[private turn]");
	for (const secret of [memory, prompt, answer, "collab guest is connected"]) expect(live).not.toContain(secret);
	await room.host.stop("reopen");
	await manager.rewriteEntries();
	const loaded = SessionManager.create(kit.dir.path(), kit.dir.join("replayed"));
	await loaded.setSessionFile(manager.getSessionFile()!);
	const hostHistory = JSON.stringify(loaded.buildSessionContext().messages);
	expect(hostHistory).toContain(prompt);
	expect(hostHistory).toContain(answer);
	const replayCtx = hostFixture().ctx;
	Object.assign(replayCtx, { sessionManager: loaded });
	const replayGuest = (await startHost(replayCtx)).join("replay");
	await waitFor(() => replayGuest.frames.some(f => f.t === "snapshot-chunk" && f.final), "missing persisted snapshot");
	const entries = replayGuest.frames.flatMap(f => (f.t === "snapshot-chunk" ? f.entries : []));
	const rows = JSON.stringify(entries);
	for (const text of [prompt, answer]) {
		const original = loaded
			.getEntriesView()
			.find(
				e =>
					e.type === "message" &&
					(e.message.role === "user" || e.message.role === "assistant") &&
					JSON.stringify(e.message.content).includes(text),
			);
		expect(original).toBeDefined();
		expect(entries.find(e => e.id === original!.id)).toMatchObject({
			type: "custom_message",
			content: "[private turn]",
		});
	}
	expect(rows).toContain(shared);
	expect(rows).toContain("shared answer");
	for (const secret of [memory, prompt, answer]) expect(JSON.stringify(replayGuest.frames)).not.toContain(secret);
});

it("keeps a solo owner's whole history and summaries, but hides private turns from a guest who joins later", async () => {
	installInMemoryRelay();
	const bodies: string[] = [];
	using server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			bodies.push(await req.text());
			return sseResponse(
				textEvents(`reply-${bodies.length}-larch`)
					.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
					.join(""),
			);
		},
	});
	await using kit = new LeanSessionKit("private-solo-", { keys: ["anthropic"] });
	const model = { ...getBundledModel("anthropic", "claude-sonnet-4-5"), baseUrl: server.url.origin };
	const reference = {
		model: `${model.provider}/${model.id}`,
		endpoint: new Bun.CryptoHasher("sha256").update(privateChatBaseUrl(model)!).digest("hex"),
		read: () => "memory-only-juniper",
	};
	const manager = SessionManager.create(kit.dir.path(), kit.dir.join("sessions"));
	const session = await kit.start({
		sessionManager: manager,
		model,
		getApiKey: async () => "test-key",
		cacheWarming: "off",
	});
	setPrivateChatReference(manager, reference);
	await session.prompt("solo-first-birch");
	await session.waitForIdle();
	const firstAnswer = `reply-${bodies.length}-larch`;
	await session.prompt("solo-second-aspen");
	await session.waitForIdle();
	// Turn 2 sees turn 1 although each solo turn carries its own private id.
	for (const text of ["solo-first-birch", firstAnswer]) expect(bodies.at(-1)).toContain(text);
	await manager.rewriteEntries();

	// A session file that already holds several private turns, loaded solo, shows all of them.
	const loaded = SessionManager.create(kit.dir.path(), kit.dir.join("reloaded"));
	await loaded.setSessionFile(manager.getSessionFile()!);
	expect(new Set(loaded.getEntriesView().flatMap(e => (e.privateTurn ? [e.privateTurn] : []))).size).toBe(2);
	const resumed = await kit.start({
		sessionManager: loaded,
		model,
		getApiKey: async () => "test-key",
		settings: Settings.isolated({ "compaction.keepRecentTokens": 1 }),
		cacheWarming: "off",
	});
	setPrivateChatReference(loaded, reference);
	await resumed.prompt("solo-third-cedar");
	await resumed.waitForIdle();
	for (const text of ["solo-first-birch", firstAnswer, "solo-second-aspen"]) expect(bodies.at(-1)).toContain(text);

	// After compaction the summary reaches the model.
	const compacted = await resumed.compact(undefined, { mode: "soft" });
	// The summarizer's own reply appears nowhere else in the history.
	const summary = compacted.summary.split("\n")[0];
	expect(summary).toMatch(/^reply-\d+-larch$/);
	await resumed.prompt("solo-fourth-hemlock");
	await resumed.waitForIdle();
	expect(bodies.at(-1)).toContain(summary);

	// A guest who joins later sees none of the earlier private turns, in the room or through the model.
	const { ctx } = hostFixture();
	Object.assign(ctx, { session: resumed, sessionManager: loaded });
	const guest = (await startHost(ctx)).join("late guest");
	await waitFor(() => guest.frames.some(f => f.t === "snapshot-chunk" && f.final), "missing snapshot");
	await resumed.prompt("shared-question-poplar");
	await resumed.waitForIdle();
	await waitFor(() => JSON.stringify(guest.frames).includes("shared-question-poplar"), "missing shared turn");
	const shared = bodies.at(-1)!;
	expect(shared).toContain("shared-question-poplar");
	for (const secret of ["solo-first-birch", firstAnswer, "solo-third-cedar", summary, "memory-only-juniper"]) {
		expect(shared).not.toContain(secret);
		expect(JSON.stringify(guest.frames)).not.toContain(secret);
	}
});

it("resumes a compacted solo session with Essence without separating parallel tool calls from their results", async () => {
	const requests: Array<{ messages: AnthropicMessageParam[] }> = [];
	using server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			requests.push((await req.json()) as (typeof requests)[number]);
			return sseResponse(
				textEvents("Resumed successfully.")
					.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
					.join(""),
			);
		},
	});
	await using kit = new LeanSessionKit("private-solo-tool-replay-", { keys: ["anthropic"] });
	const model = {
		...getBundledModel("anthropic", "claude-opus-5-5"),
		baseUrl: server.url.origin,
		remoteCompaction: { api: "anthropic-messages" as const, enabled: true },
	};
	const memory = "Essence reference for the owner";
	const summary = "Compacted history of the private investigation";
	const reference = {
		model: `${model.provider}/${model.id}`,
		endpoint: new Bun.CryptoHasher("sha256").update(privateChatBaseUrl(model)!).digest("hex"),
		read: () => memory,
	};
	const manager = SessionManager.create(kit.dir.path(), kit.dir.join("sessions"));
	setPrivateChatReference(manager, reference);
	beginCollabTurn(manager);
	const timestamp = Date.now() - 1000;
	const tools = [
		{ id: "toolu_A", name: "bash", output: "Private command output" },
		{ id: "toolu_B", name: "read", output: "Private file contents" },
	];
	manager.appendMessage({ role: "user", content: "Inspect the files", timestamp });
	const firstKept = manager.appendMessage(
		assistantMessage(
			[
				{ type: "thinking", thinking: "Inspect both sources.", thinkingSignature: "sig_kept" },
				...tools.map(({ id, name }) => ({ type: "toolCall" as const, id, name, arguments: {} })),
			],
			{ model: model.id, stopReason: "toolUse", timestamp: timestamp + 1 },
		),
	);
	for (const [index, { id, name, output }] of tools.entries()) {
		manager.appendMessage({
			role: "toolResult",
			toolCallId: id,
			toolName: name,
			content: [{ type: "text", text: output }],
			isError: false,
			timestamp: timestamp + 2 + index,
		});
	}
	manager.appendCompaction(summary, undefined, firstKept, 1000, {
		method: "remote",
		preserveData: withAnthropicCompactionPreserveData(undefined, {
			provider: model.provider,
			content: summary,
			signature: "sig_compaction",
			exactTail: true,
		}),
	});
	endCollabTurn(manager);
	await manager.rewriteEntries();
	const loaded = SessionManager.create(kit.dir.path(), kit.dir.join("reloaded"));
	await loaded.setSessionFile(manager.getSessionFile()!);
	expect(loaded.getEntriesView().find(entry => entry.id === firstKept)?.privateTurn).toBeDefined();
	const session = await kit.start({
		sessionManager: loaded,
		model,
		getApiKey: async () => "test-key",
		cacheWarming: "off",
	});
	setPrivateChatReference(loaded, reference);
	const prompt = "Continue the investigation";
	await session.prompt(prompt);
	await session.waitForIdle();

	const request = requests.find(request => JSON.stringify(request.messages).includes(prompt));
	const wire = request!.messages;
	const json = JSON.stringify(wire);
	expect(wire[0]?.role).toBe("user");
	expect(json).toContain(summary);
	expect(json).toContain(memory);
	expect(json).not.toContain('"type":"compaction"');
	for (const { output } of tools) expect(json).toContain(output);

	let pending: string[] = [];
	const replayed: string[] = [];
	for (const { role, content } of wire) {
		const blocks = typeof content === "string" ? [] : content;
		if (pending.length > 0) {
			expect(role).toBe("user");
			expect(blocks.slice(0, pending.length).map(block => block.type)).toEqual(pending.map(() => "tool_result"));
		}
		expect(blocks.flatMap(block => (block.type === "tool_result" ? [block.tool_use_id] : [])).sort()).toEqual(
			pending.sort(),
		);
		pending = blocks.flatMap(block => (block.type === "tool_use" ? [block.id] : []));
		replayed.push(...pending);
	}
	expect(pending).toEqual([]);
	expect(replayed.sort()).toEqual(tools.map(tool => tool.id));
});

it("keeps a run that started shared filtered after the last guest leaves, and makes a solo turn over private history private", () => {
	const entries = [
		{ type: "message", privateTurn: "earlier", message: { role: "user", content: "secret-rowan", timestamp: 1 } },
	] as SessionEntry[];
	const manager = { getSessionId: () => "s", getEntriesView: () => entries } as unknown as SessionManager;
	const messages = entries.map(entry => (entry as SessionMessageEntry).message);
	let guest = true;
	const stop = observeCollabGuests(manager, () => guest);
	try {
		beginCollabTurn(manager);
		guest = false;
		expect(withoutPrivateTurnHistory(manager, messages)).toEqual([]);
		endCollabTurn(manager);
		expect(withoutPrivateTurnHistory(manager, messages)).toEqual(messages);
		// No memory attached, but the turn can see private history: its output must stay hidden from later guests.
		beginCollabTurn(manager);
		expect(privateTurnId(manager)).toBeDefined();
		endCollabTurn(manager);
	} finally {
		stop();
	}
});

it("keeps private reply excerpts out of a shared request after its last guest leaves", async () => {
	const shared = "shared-question-elm";
	const privateText = "private-answer-buckeye";
	const bodies: string[] = [];
	using server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			bodies.push(await req.text());
			return sseResponse(
				textEvents("Public answer")
					.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
					.join(""),
			);
		},
	});
	await using kit = new LeanSessionKit("private-reply-", { keys: ["anthropic"] });
	const model = { ...getBundledModel("anthropic", "claude-sonnet-4-5"), baseUrl: server.url.origin };
	const manager = SessionManager.create(kit.dir.path(), kit.dir.join("sessions"));
	setPrivateChatReference(manager, {
		model: `${model.provider}/${model.id}`,
		endpoint: new Bun.CryptoHasher("sha256").update(privateChatBaseUrl(model)!).digest("hex"),
		read: () => "private-memory-buckeye",
	});
	beginCollabTurn(manager);
	const at = Date.now() - 1000;
	const privateEntry = manager.appendMessage({ role: "user", content: privateText, timestamp: at });
	endCollabTurn(manager);
	let guest = true;
	const detach = observeCollabGuests(manager, () => guest);
	try {
		const session = await kit.start({
			sessionManager: manager,
			model,
			getApiKey: async () => "test-key",
			cacheWarming: "off",
			extensions: [
				pi =>
					pi.on("context", () => {
						guest = false;
					}),
			],
		});
		await session.prompt(shared, { replyTo: { id: privateEntry, at, excerpt: privateText } });
		await session.waitForIdle();
		const request = bodies.find(body => body.includes(shared));
		expect(request).toBeDefined();
		expect(request).not.toContain(privateText);
		expect(request).not.toContain(privateEntry);
		const echoed = manager
			.getBranchView()
			.find(
				entry =>
					entry.type === "message" &&
					entry.message.role === "user" &&
					JSON.stringify(entry.message).includes(shared),
			);
		expect(echoed).toBeDefined();
		expect(JSON.stringify(echoed)).not.toContain(privateText);
	} finally {
		detach();
	}
});
