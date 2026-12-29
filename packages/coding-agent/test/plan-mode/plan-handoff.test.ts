import { expect, it } from "bun:test";
import { loadOverallPlanReference } from "@thesiclab/trailcam-coding-agent/plan-mode/plan-handoff";
import { TempDir } from "@thesiclab/trailcam-utils";

it.each([undefined, "  \n\t", "# Plan\n\n1. Migrate"])("loads a nonblank local plan: %p", async body => {
	using dir = TempDir.createSync("plan-handoff-");
	const path = "local://PLAN.md";
	if (body !== undefined) await Bun.write(dir.join("local", "PLAN.md"), body);
	const ref = await loadOverallPlanReference(path, { getArtifactsDir: () => dir.path(), getSessionId: () => "test" });
	expect(ref).toEqual(body?.trim() ? { path, content: body } : undefined);
});
