import { beforeAll, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@thesiclab/trailcam-coding-agent/config/settings";
import { UiHelpers } from "@thesiclab/trailcam-coding-agent/modes/utils/ui-helpers";
import { SessionManager } from "@thesiclab/trailcam-coding-agent/session/session-manager";
import { TempDir } from "@thesiclab/trailcam-utils";
import { createInteractiveModeContext, renderTranscript } from "../helpers/interactive-mode-context";

const TIME = "2026-12-01T10:00:00.000Z";
const USAGE = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** One call of each removed tool: its arguments, and the result text and details it stored. */
const CALLS = [
	{
		name: "init_experiment",
		args: { name: "Parser speed", primary_metric: "runtime_ms" },
		text: "Experiment ready: Parser speed",
		details: { sessionId: 1 },
	},
	{
		name: "run_experiment",
		args: { timeout_seconds: 30 },
		text: "Run 1 passed in 2s",
		details: { runNumber: 1, exitCode: 0, passed: true, parsedPrimary: 120, tailOutput: "METRIC runtime_ms=120" },
	},
	{
		name: "log_experiment",
		args: { metric: 120, status: "keep", description: "cache the tokens" },
		text: "Logged run 1: keep",
		details: { experiment: { runNumber: 1, metric: 120, status: "keep", description: "cache the tokens" } },
	},
	{
		name: "update_notes",
		args: { append_idea: "try a lookup table" },
		text: "Notes updated",
		details: { notes: "try a lookup table" },
	},
];

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});

it("opens a session saved with autoresearch on and shows its tool calls and results", async () => {
	using dir = TempDir.createSync("@trailcam-old-autoresearch-");
	const file = path.join(dir.path(), "old.jsonl");
	const entries = [
		{ type: "custom", customType: "autoresearch-control", data: { mode: "on", goal: "make the parser fast" } },
		{ type: "message", message: { role: "user", content: "make the parser fast", timestamp: 1 } },
		...CALLS.flatMap(({ name, args, text, details }) => [
			{
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: `call-${name}`, name, arguments: args }],
					api: "anthropic-messages",
					provider: "anthropic",
					model: "claude-sonnet-4-5",
					stopReason: "toolUse",
					usage: USAGE,
					timestamp: 2,
				},
			},
			{
				type: "message",
				message: {
					role: "toolResult",
					toolCallId: `call-${name}`,
					toolName: name,
					content: [{ type: "text", text }],
					details,
					isError: false,
					timestamp: 3,
				},
			},
		]),
		{
			type: "custom_message",
			customType: "autoresearch-resume",
			content: "Continue the autoresearch loop.",
			display: false,
			attribution: "agent",
		},
	].map((entry, index) => ({ ...entry, id: `e${index}`, parentId: index ? `e${index - 1}` : null, timestamp: TIME }));
	const header = { type: "session", version: 3, id: "old-autoresearch", timestamp: TIME, cwd: dir.path() };
	await fs.writeFile(file, [header, ...entries].map(entry => `${JSON.stringify(entry)}\n`).join(""));

	const sessionManager = await SessionManager.open(file, dir.path());
	try {
		const ctx = createInteractiveModeContext({ sessionManager });
		new UiHelpers(ctx).renderSessionContext(sessionManager.buildSessionContext({ transcript: true }));
		const screen = renderTranscript(ctx, 160).join("\n");

		expect(screen).toContain("make the parser fast");
		for (const { name, text } of CALLS) {
			expect(screen).toContain(name);
			expect(screen).toContain(text);
		}
		expect(screen).toContain("cache the tokens");
	} finally {
		await sessionManager.close();
	}
});
