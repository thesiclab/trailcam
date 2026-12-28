/** @jsxImportSource @thesiclab/trailcam-tui */
import type { UiNode } from "@thesiclab/trailcam-tui";
import type { AssistantMessage } from "@thesiclab/trailcam-ai";
import { AppFrame } from "../../src/modes/interactive/frame";
import { initTheme } from "../../src/ui/theme/service";
import { AssistantMessageBlock } from "../../src/ui/transcript/messages/assistant-message";
import { ToolBlock } from "../../src/ui/transcript/tool-block";
import { ToolDetails } from "../../src/ui/transcript/tool-details";
import { copyToClipboardWithDelivery, isClipboardTerminalLocal } from "../../src/utils/clipboard";
import { toolCall } from "../helpers/tool-text";

// This fixture may emit OSC 52 only into the test's private PTY. Never take the host clipboard path.
const source = process.env.TRAILCAM_COPY_FIXTURE;
if (!source || isClipboardTerminalLocal()) throw new Error("Isolated SSH fixture required");
const message: AssistantMessage = {
	role: "assistant",
	api: "anthropic-messages",
	provider: "anthropic",
	model: "fixture",
	stopReason: "stop",
	timestamp: 1,
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	content: [{ type: "text", text: source }],
};
initTheme();
const frame = new AppFrame({ version: "test", shape: "box", quiet: true });
frame.screen.set("fullscreen");
const details = new ToolDetails(frame.shell.transcript.nodes);
frame.shell.sidePane.set(columns => details.pane(columns));
frame.shell.transcript.append(() => (
	<AssistantMessageBlock
		framed
		entryId={() => "fixture-reply"}
		model={{
			message,
			finalized: true,
			turnUsage: { input: 1, output: 2, cost: 0, elapsedMs: undefined },
			onAction: (act, text) => {
				if (act === "copy-answer" && text) {
					void copyToClipboardWithDelivery(text, { terminalOnly: true, passthrough: true });
				}
			},
		}}
	/>
));
const call = toolCall({
	name: "read",
	args: { path: "context.txt" },
	result: { content: [{ type: "text", text: "Selection context" }] },
	expanded: true,
});
frame.shell.transcript.append(() =>
	details.row(
		call,
		() => "call-1",
		ToolBlock({ call }) as UiNode,
		() => true,
	),
);
await frame.start({ resizeScrollback: "rebuild", native: false });
