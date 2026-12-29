import { afterEach, expect, it } from "bun:test";
import { TempDir } from "@thesiclab/trailcam-utils";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { SessionManager } from "../../src/session/session-manager";
import { cleanupCollab, hostFixture, onCleanup, startHost } from "../helpers/ucodingagen12";
import { installInMemoryRelay } from "./helpers/in-memory-relay";
import { waitFor } from "./helpers/throttled-host";

afterEach(cleanupCollab);

it("keeps room dialogue local without dropping the ordinary turn or breaking its guest ancestry", async () => {
	installInMemoryRelay();
	const dir = TempDir.createSync("collab-room-privacy-");
	onCleanup(() => dir.remove());
	const manager = SessionManager.create(dir.path(), dir.path());
	const { ctx, emit, append } = hostFixture();
	Object.assign(ctx, { sessionManager: manager });
	const timestamp = Date.UTC(2026, 0, 1);
	const root = manager.appendMessage({ role: "user", content: "earlier ordinary message", timestamp });
	const previousRoom = manager.appendCustomMessageEntry("trailcam-room", "earlier room dialogue", true);
	await manager.rewriteEntries();
	const registry = AgentRegistry.global();
	const ref = registry.register({
		id: "room-privacy-main",
		displayName: "main transcript",
		kind: "main",
		session: null,
		sessionFile: manager.getSessionFile()!,
	});
	onCleanup(() => registry.unregister(ref.id, ref));
	const room = await startHost(ctx);
	const join = async (name: string) => {
		const guest = room.join(name);
		await waitFor(() => guest.frames.some(f => f.t === "snapshot-chunk" && f.final), "missing guest snapshot");
		return guest;
	};
	const live = await join("live guest");
	const local = {
		role: "custom" as const,
		customType: "trailcam-room",
		content: "room-only live dialogue",
		display: true,
		excludeFromContext: true,
		timestamp,
	};
	const shared = { role: "user" as const, content: "ordinary @both local turn", timestamp };
	const hidden = manager.appendCustomMessageEntry(local.customType, local.content, true);
	for (const type of ["message_start", "message_end"] as const) emit({ type, message: local });
	emit({ type: "turn_end", message: local, toolResults: [] });
	emit({ type: "agent_pause", messages: [local, shared], yielded: true, awaiting: true });
	emit({ type: "message_end", message: shared });
	const visible = manager.appendMessage(shared);
	const activeLeafEntry = {
		...manager.getEntry(visible)!,
		id: "retained-leaf",
		activeLeafId: hidden,
	};
	append(activeLeafEntry);
	live.socket.send({ t: "fetch-transcript", reqId: 1, agentId: ref.id, fromByte: 0 });
	await waitFor(() => live.frames.some(f => f.t === "transcript" && f.reqId === 1), "missing transcript reply");
	await waitFor(
		() => live.frames.some(f => f.t === "entry" && f.entry.id === activeLeafEntry.id),
		"missing live entry",
	);
	const liveEntries = live.frames.flatMap(f => (f.t === "entry" ? [f.entry] : []));
	expect(liveEntries.find(entry => entry.id === visible)?.parentId).toBe(root);
	expect(liveEntries.find(entry => entry.id === activeLeafEntry.id)?.activeLeafId).toBe(root);
	const events = live.frames.flatMap(f => (f.t === "event" ? [f.event] : []));
	expect(events).toContainEqual({ type: "message_end", message: shared });
	expect(events.find(event => event.type === "agent_end")).toMatchObject({ messages: [shared] });
	expect(live.frames.find(f => f.t === "transcript" && f.reqId === 1)).toMatchObject({
		text: "",
		error: "no transcript available",
	});

	const late = await join("late guest");
	const snapshot = late.frames.flatMap(f => (f.t === "snapshot-chunk" ? f.entries : []));
	expect(snapshot.map(entry => entry.id)).toEqual([root, visible]);
	expect(snapshot.find(entry => entry.id === visible)?.parentId).toBe(root);
	for (const guest of [live, late]) {
		const received = JSON.stringify(guest.frames);
		for (const value of [previousRoom, hidden, "earlier room dialogue", local.content]) {
			expect(received).not.toContain(value);
		}
	}
	expect(manager.getEntry(hidden)).toMatchObject({ customType: "trailcam-room", content: local.content });
});
