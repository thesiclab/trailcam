/** Text of a private turn must not reach guests through dialogs, notices, saved notes or the transcript readers. */
import { afterEach, expect, it } from "bun:test";
import { Settings } from "../../src/config/settings";
import { sessionResolveContext } from "../../src/internal-urls/context";
import { InternalUrlRouter } from "../../src/internal-urls";
import { AgentRegistry } from "../../src/registry/agent-registry";
import type { AgentSession } from "../../src/session/agent-session";
import {
	beginCollabTurn,
	endCollabTurn,
	observeCollabGuests,
	withoutPrivateTurnHistory,
} from "../../src/session/collab-private-turn";
import { CONTEXT_NOTES_ENTRY_TYPE } from "../../src/session/context-notes";
import { setPrivateChatReference } from "../../src/session/private-chat-reference";
import { SessionManager } from "../../src/session/session-manager";
import type { ToolSession } from "../../src/tools";
import { ContextNotesTool } from "../../src/tools/context-notes";
import { resourceText } from "../helpers/resource-text";
import { cleanupCollab, hostFixture, onCleanup, startHost } from "../helpers/ucodingagen12";
import { installInMemoryRelay } from "./helpers/in-memory-relay";
import { waitFor } from "./helpers/throttled-host";

afterEach(cleanupCollab);

/** Runs `turn` as a private turn of `manager`. */
function privateTurn(manager: SessionManager, turn: () => void): void {
	beginCollabTurn(manager);
	try {
		turn();
	} finally {
		endCollabTurn(manager);
	}
}

function privateSession(): SessionManager {
	const manager = SessionManager.inMemory("/work");
	setPrivateChatReference(manager, { model: "p/m", endpoint: "none", read: () => "memory" });
	return manager;
}

it("keeps a dialog of a private turn on the host, also for a guest who joins while it is open", async () => {
	installInMemoryRelay();
	const manager = privateSession();
	const { ctx } = hostFixture();
	Object.assign(ctx, { sessionManager: manager });
	const room = await startHost(ctx);
	privateTurn(manager, () => {
		expect(room.host.requestGuestUi({ kind: "select", title: "secret-rowan?", options: ["Yes"] })).toBeNull();
	});
	void room.host.requestGuestUi({ kind: "select", title: "public-willow?", options: ["Yes"] });
	const guest = room.join("late writer", true);
	await waitFor(() => JSON.stringify(guest.frames).includes("public-willow?"), "missing the public dialog");
	expect(JSON.stringify(guest.frames)).not.toContain("secret-rowan");
});

it("sends guests no auto-learn or skill notice", async () => {
	installInMemoryRelay();
	const { ctx, append } = hostFixture();
	const guest = (await startHost(ctx)).join("reader");
	await waitFor(() => guest.frames.some(frame => frame.t === "welcome"), "missing welcome");
	ctx.session.emitNotice("info", 'Created "secret-rowan".', "auto-learn");
	const row = { type: "custom_message", parentId: null, timestamp: "2026-12-28T00:00:00Z", display: false } as const;
	append({ ...row, id: "a", customType: "skill-notice", content: "New skill secret-rowan" });
	append({ ...row, id: "b", customType: "other", content: "public-willow" });
	await waitFor(() => JSON.stringify(guest.frames).includes("public-willow"), "missing the public entry");
	expect(JSON.stringify(guest.frames)).not.toContain("secret-rowan");
});

it("hides private notes and turns from the notes tool, the context and both transcript readers while shared", async () => {
	const manager = privateSession();
	const user = (content: string, timestamp: number) =>
		manager.appendMessage({ role: "user", content, attribution: "user", timestamp });
	let guest = false;
	onCleanup(observeCollabGuests(manager, () => guest));
	manager.appendCustomEntry(CONTEXT_NOTES_ENTRY_TYPE, { version: 1, text: "public-note" });
	user("public-willow", 1);
	privateTurn(manager, () => {
		user("secret-rowan", 2);
		manager.appendCustomEntry(CONTEXT_NOTES_ENTRY_TYPE, { version: 1, text: "secret-note" });
	});
	const messages = () => manager.buildSessionContext().messages;
	AgentRegistry.global().register({
		id: "Main",
		displayName: "main",
		kind: "main",
		status: "idle",
		session: {
			sessionManager: manager,
			get messages() {
				return messages();
			},
		} as unknown as AgentSession,
	});
	onCleanup(() => AgentRegistry.global().unregister("Main"));
	const tools: ToolSession = {
		cwd: "/work",
		hasUI: false,
		settings: Settings.isolated({ "compaction.experimentalContextManagement": true }),
		getSessionFile: () => null,
		getSessionId: () => manager.getSessionId(),
		getSessionSpawns: () => null,
		sessionManager: manager,
	};
	const read = async (url: string) =>
		resourceText(await InternalUrlRouter.instance().resolve(url, sessionResolveContext(tools)));
	const seen = async () => ({
		context: JSON.stringify(withoutPrivateTurnHistory(manager, messages())),
		notes: JSON.stringify(await ContextNotesTool.createIf(tools)!.execute("read", {})),
		full: await read("history://current/full"),
		view: await read("history://current/full?detail=full"),
		live: await read("history://Main?detail=full"),
	});

	const solo = await seen();
	expect(solo.notes).toContain("secret-note");
	expect(solo.context).toContain("secret-note");
	for (const text of [solo.context, solo.full, solo.view, solo.live]) expect(text).toContain("secret-rowan");

	guest = true;
	const shared = await seen();
	expect(shared.notes).toContain("public-note");
	for (const text of [shared.context, shared.full, shared.view, shared.live]) expect(text).toContain("public-willow");
	for (const text of Object.values(shared)) expect(text).not.toMatch(/secret-(rowan|note)/);
});
