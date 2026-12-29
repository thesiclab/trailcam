import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@thesiclab/trailcam-coding-agent/config/settings";
import { ovnfsCommand } from "@thesiclab/trailcam-coding-agent/task/settings";
import type { ToolSession } from "@thesiclab/trailcam-coding-agent/tools";
import { BashTool } from "@thesiclab/trailcam-coding-agent/tools/bash";
import { $ } from "bun";

const bashDescription = (ovnfs: string) =>
	new BashTool({
		cwd: os.tmpdir(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "ovnfs.path": ovnfs }),
	} as ToolSession).description;

describe("ovnfsCommand", () => {
	// Bash strips backslashes: `C:\Users\…\ovnfs.exe` pasted into a command runs as `C:Users…ovnfs.exe`.
	it.skipIf(process.platform !== "win32")("returns a Windows ovnfs.path with forward slashes", () => {
		const configured = process.execPath.replaceAll("/", "\\");
		const command = ovnfsCommand(Settings.isolated({ "ovnfs.path": configured }));
		expect(command).toBe(configured.replaceAll("\\", "/"));
	});

	// The checkout guidance is pasted into bash: spaces, `$` and quotes must not split or expand the path.
	it.skipIf(process.platform === "win32")(
		"puts checkout guidance in bash's description, with a command that parses back to the configured path",
		async () => {
			const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ovnfs $HOME it's-"));
			const ovnfs = path.join(dir, "ovnfs");
			try {
				await fs.writeFile(ovnfs, "#!/bin/sh\n", { mode: 0o755 });
				const pasted = bashDescription(ovnfs).match(/`cd <folder> && (.+) new --name <name>`/)?.[1];
				expect(pasted).toBeDefined();
				const script = new Response(`printf %s ${pasted}`);
				expect(await $`bash -s < ${script}`.quiet().text()).toBe(ovnfs);
			} finally {
				await fs.rm(dir, { recursive: true, force: true });
			}
		},
	);

	it("leaves the checkout guidance out when the ovnfs program is not there", () => {
		expect(bashDescription("/nonexistent/ovnfs")).not.toContain("ovnfs");
	});
});
