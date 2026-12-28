import { expect, it } from "bun:test";
import type { AgentSessionEvent } from "@thesiclab/trailcam-coding-agent/session/agent-session";
import { assistantMessage, feed } from "./helpers/tcodingagen17";
import { interactiveFixture } from "./helpers/ucodingagen25";

const fixture = interactiveFixture("pi-rejected-scrollback-", { columns: 100, rows: 12 });

it("takes a rejected reply out of terminal scrollback once its correction is drawn", async () => {
	const { mode, term } = fixture;
	await mode.init({ suppressWelcomeIntro: true });
	mode.initialChatRendered = true;
	void mode.getUserInput();
	await term.settle();
	// The start screen keeps every block live until the conversation has content.
	mode.addMessageToChat({ role: "user", content: "go", timestamp: 0 });
	const lines = Array.from({ length: 40 }, (_, i) => `REJECTED_LINE_${i}`).join("\n\n");
	const rejected = assistantMessage(lines, { timestamp: 1 });
	const correction = assistantMessage("CORRECTED_REPLY", { timestamp: 3 });
	const reply = (message: typeof rejected) => [
		{ type: "message_start", message: { ...message, content: [] } },
		{ type: "message_end", message },
	];
	await feed(mode.eventController, { type: "agent_start" } as AgentSessionEvent, ...reply(rejected));
	const inHistory = () => term.scrollback().some(row => row.includes("REJECTED_LINE_0"));
	await term.waitFor(inHistory);
	expect(inHistory()).toBe(true);

	const rejection = {
		role: "custom",
		customType: "session-stop-continuation",
		content: "Revise.",
		display: false,
		details: { rejectedReply: rejected.timestamp },
		timestamp: 2,
	};
	await feed(mode.eventController, { type: "message_start", message: rejection }, ...reply(correction));
	const rows = () => [...term.scrollback(), ...term.screen()];
	await term.waitFor(() => !rows().some(row => row.includes("REJECTED_LINE_")));
	expect(rows().filter(row => row.includes("REJECTED_LINE_"))).toEqual([]);
	expect(rows().filter(row => row.includes("CORRECTED_REPLY"))).toHaveLength(1);
});
