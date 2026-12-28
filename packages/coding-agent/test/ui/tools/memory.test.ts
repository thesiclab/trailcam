import { expect, test } from "bun:test";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import "../../../src/ui/styles/tools/memory";
import { learnPresenter } from "../../../src/ui/tools/memory";
import { ToolCall } from "../../../src/ui/transcript/tool-block";
import { plainToolRows } from "./screens";

test("a learned lesson paints with the ASCII preset's bullet", () => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "ascii" }));
	const call = new ToolCall({
		id: "learn-1",
		name: "learn",
		presenter: learnPresenter,
		args: { memory: "Pin the test clock." },
	});
	call.updateResult({ content: [{ type: "text", text: "Lesson stored." }] }, false);
	expect(plainToolRows(call, env).join("\n")).toContain("* Pin the test clock.");
});
