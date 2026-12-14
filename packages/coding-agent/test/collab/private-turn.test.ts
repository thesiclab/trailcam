import { afterEach, expect, it } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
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
