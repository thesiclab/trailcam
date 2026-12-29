import { afterEach, expect, it, vi } from "bun:test";
import { Settings } from "@thesiclab/trailcam-coding-agent/config/settings";
import { TaskTool } from "@thesiclab/trailcam-coding-agent/task";
import * as discoveryModule from "@thesiclab/trailcam-coding-agent/task/discovery";
import type { ToolSession } from "@thesiclab/trailcam-coding-agent/tools";

afterEach(() => vi.restoreAllMocks());

it("updates async guidance when wait availability changes", async () => {
	vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [], projectAgentsDir: null });
	const settings = Settings.isolated();
	let waitActive = true;
	const tool = await TaskTool.create({
		cwd: "/tmp/task-async-description",
		hasUI: false,
		settings,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		isToolActive: (name: string) => name !== "wait" || waitActive,
	} as unknown as ToolSession);
	for (const waitTool of [true, false]) {
		waitActive = waitTool;
		const description = tool.description;
		expect(description).toContain("Results auto-deliver");
		expect(description.includes("Call `wait`")).toBe(waitTool);
	}
});
