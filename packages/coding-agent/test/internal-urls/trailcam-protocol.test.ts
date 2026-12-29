import { describe, expect, it } from "bun:test";
import { InternalUrlRouter } from "@thesiclab/trailcam-coding-agent/internal-urls";

describe("TrailcamProtocolHandler", () => {
	it("lists the product docs and reads one with or without .md", async () => {
		const router = InternalUrlRouter.instance();
		const listing = await router.resolve("trailcam://");
		expect(listing.content).toContain("trailcam://sic-lab.md");
		const full = await router.resolve("trailcam://item17.md");
		expect(full.content).toContain("# Item 17 in Trailcam");
		expect((await router.resolve("trailcam://item17")).content).toBe(full.content);
	});

	it("names the available docs when one is missing", async () => {
		await expect(InternalUrlRouter.instance().resolve("trailcam://nope.md")).rejects.toThrow("readme.md");
	});
});
