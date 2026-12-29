import * as path from "node:path";
import type { AgentToolResult } from "@thesiclab/trailcam-agent-core";
import { Settings } from "@thesiclab/trailcam-coding-agent/config/settings";
import type { ToolSession } from "@thesiclab/trailcam-coding-agent/tools";

export function fileToolSession(cwd: string, overrides: Partial<ToolSession> = {}): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getSessionSpawns: () => "*",
		getArtifactsDir: () => path.join(cwd, "artifacts"),
		allocateOutputArtifact: async () => ({ id: "artifact-1", path: path.join(cwd, "artifact-1.log") }),
		settings: overrides.settings ?? Settings.isolated(),
		enableLsp: false,
		...overrides,
	};
}

export function textOutput(result: AgentToolResult<unknown>): string {
	return result.content
		.filter(block => block.type === "text")
		.map(block => block.text)
		.join("\n");
}
