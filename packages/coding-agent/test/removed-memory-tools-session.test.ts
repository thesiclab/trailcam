/**
 * Sessions saved while Trailcam still had memory engines hold calls to their tools, recall records and
 * memory snapshots. Those tools are gone; the sessions must still open and show what was said.
 */
import { afterEach, beforeAll, beforeEach, expect, it } from "bun:test";
import { resetSettingsForTest, Settings } from "@thesiclab/trailcam-coding-agent/config/settings";
import { UiHelpers } from "@thesiclab/trailcam-coding-agent/modes/utils/ui-helpers";
import { SessionManager } from "@thesiclab/trailcam-coding-agent/session/session-manager";
import { TempDir } from "@thesiclab/trailcam-utils";
import { ZERO_USAGE } from "./helpers/agent-session-9";
import { createInteractiveModeContext, renderTranscript } from "./helpers/interactive-mode-context";

const CALLS = [
	{ name: "retain", arguments: { items: [{ content: "Tabs, not spaces." }] }, result: "1 memory queued." },
	{ name: "recall", arguments: { query: "indentation" }, result: "Found 1 relevant memory." },
	{ name: "reflect", arguments: { query: "How do we indent?" }, result: "The project indents with tabs." },
	{ name: "memory_edit", arguments: { op: "forget", id: "mem-1" }, result: "Memory mem-1 forgotten." },
	{ name: "learn", arguments: { memory: "Pin the test clock." }, result: "Lesson stored." },
];

let dir: TempDir;

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});

beforeEach(() => {
	dir = TempDir.createSync("removed-memory-tools-");
});

afterEach(() => dir.removeSync());

it("opens a session with calls to the removed memory tools and shows them", async () => {
	const saved = SessionManager.create(dir.join("project"), dir.join("sessions"));
	const timestamp = Date.now();
	saved.appendMessage({ role: "user", content: "remember our style", timestamp });
	saved.appendCustomEntry("memory_recall", { block: "<memories>old recall</memories>" });
	saved.appendCustomEntry("memory-snapshot", { root: "/old/root", summary: "old summary" });
	saved.appendCustomMessageEntry("memory-recall-changes", "Recalled memories changed.", false);
	saved.appendMessage({
		role: "assistant",
		content: CALLS.map(call => ({
			type: "toolCall" as const,
			id: `call-${call.name}`,
			name: call.name,
			arguments: call.arguments,
		})),
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test",
		usage: ZERO_USAGE,
		stopReason: "toolUse",
		timestamp,
	});
	for (const call of CALLS) {
		saved.appendMessage({
			role: "toolResult",
			toolCallId: `call-${call.name}`,
			toolName: call.name,
			content: [{ type: "text", text: call.result }],
			isError: false,
			timestamp,
		});
	}
	await saved.flush();

	const opened = await SessionManager.open(saved.getSessionFile()!, dir.join("sessions"));
	const ctx = createInteractiveModeContext({ sessionManager: opened });
	new UiHelpers(ctx).renderSessionContext(opened.buildSessionContext({ transcript: true }));
	const shown = renderTranscript(ctx, 200).join("\n");

	expect(shown).toContain("remember our style");
	for (const call of CALLS) expect(shown).toContain(call.result);
	// The model still sees the whole exchange when the session continues.
	expect(opened.buildSessionContext().messages.filter(message => message.role === "toolResult")).toHaveLength(
		CALLS.length,
	);
});
