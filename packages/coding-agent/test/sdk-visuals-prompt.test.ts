import { describe, expect, it } from "bun:test";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const VISUALS = ["```mermaid", "```svg", "draws a chart under it", ":::name Title"];

describe("help://replies", () => {
	it("shows only what the reader's screen supports, and is linked only when it has layouts to show", async () => {
		await using kit = new LeanSessionKit("omp-sdk-replies-help-");
		const open = async (options: Partial<CreateAgentSessionOptions>) => {
			const session = await kit.start({ agentDir: kit.dir.join("agent"), toolNames: ["read"], ...options });
			const read = session.agent.state.tools.find(tool => tool.name === "read")!;
			const result = await read.execute("read-replies", { path: "help://replies:raw" });
			const page = result.content.map(part => (part.type === "text" ? part.text : "")).join("");
			return { page, linked: session.systemPrompt.join("\n").includes("help://replies") };
		};

		const tui = await open({ hasUI: true, tuiTranscript: true });
		expect(tui.linked).toBe(true);
		for (const marker of [...VISUALS, "# Math and colors", "# Reactions"]) expect(tui.page).toContain(marker);

		// An RPC client or a helper has no transcript of its own to draw figures or blocks in.
		for (const options of [{ hasUI: true }, { hasUI: true, tuiTranscript: true, taskDepth: 1 }]) {
			const { page, linked } = await open(options);
			expect(linked).toBe(false);
			expect(page).toContain("# Math and colors");
			for (const marker of VISUALS) expect(page).not.toContain(marker);
		}

		const print = await open({ printMode: true });
		expect(print.linked).toBe(false);
		expect(print.page).toContain("plain text");
		for (const marker of [...VISUALS, "# Math and colors", "# Reactions"]) expect(print.page).not.toContain(marker);
	});
});
