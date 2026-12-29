import { afterEach, describe, expect, it, vi } from "bun:test";
import { GreenCommand } from "@thesiclab/trailcam-coding-agent/extensibility/custom-commands/bundled/ci-green";
import type {
	CustomCommandAPI,
	CustomCommandContext,
} from "@thesiclab/trailcam-coding-agent/extensibility/custom-commands/types";
import type { VcsGitRepo } from "@thesiclab/trailcam-natives";
import * as vcs from "@thesiclab/trailcam-natives/vcs";

afterEach(() => {
	vi.restoreAllMocks();
});

describe("GreenCommand", () => {
	it("includes tag instructions when HEAD has a tag", async () => {
		vi.spyOn(vcs, "requireGit").mockReturnValue({ tagsAt: async () => ["v0.1.0-alpha2"] } as unknown as VcsGitRepo);
		const command = new GreenCommand({ cwd: "/tmp/test" } as unknown as CustomCommandAPI);
		expect(await command.execute([], {} as CustomCommandContext)).toContain("v0.1.0-alpha2");
	});
});
