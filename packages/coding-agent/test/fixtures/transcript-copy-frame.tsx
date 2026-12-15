/** @jsxImportSource @oh-my-pi/pi-tui */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { AppFrame } from "../../src/modes/interactive/frame";
import { initTheme } from "../../src/ui/theme/service";
import { SpeakerFrame } from "../../src/ui/transcript/messages/speaker-frame";
import { ToolBlock } from "../../src/ui/transcript/tool-block";
import { ToolDetails } from "../../src/ui/transcript/tool-details";
import { isClipboardTerminalLocal } from "../../src/utils/clipboard";
import { toolCall } from "../helpers/tool-text";

// This fixture may emit OSC 52 only into the test's private PTY. Never take the host clipboard path.
if (!process.env.TRAILCAM_COPY_FIXTURE || isClipboardTerminalLocal()) throw new Error("Isolated SSH fixture required");
initTheme();
const frame = new AppFrame({ version: "test", shape: "box", quiet: true });
frame.screen.set("fullscreen");
const details = new ToolDetails(frame.shell.transcript.nodes);
frame.shell.sidePane.set(columns => details.pane(columns));
frame.shell.transcript.append(() => (
	<SpeakerFrame speaker="assistant">
		<col role="omp.assistant">
			<md text={process.env.TRAILCAM_COPY_FIXTURE} />
		</col>
	</SpeakerFrame>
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
