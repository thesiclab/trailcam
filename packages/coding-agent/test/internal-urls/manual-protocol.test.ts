import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { InternalUrlRouter } from "@thesiclab/trailcam-coding-agent/internal-urls";
import { getDocsDiskRoot } from "@thesiclab/trailcam-coding-agent/internal-urls/docs-index";

describe("ManualProtocolHandler", () => {
	it("treats manual://docs as the documentation root", async () => {
		const resource = await InternalUrlRouter.instance().resolve("manual://docs");

		expect(resource.content).toContain("# Documentation");
		expect(resource.content).toContain("tools/read.md");
	});

	it("resolves docs-prefixed documentation paths", async () => {
		const router = InternalUrlRouter.instance();
		const direct = await router.resolve("manual://tools/read.md");
		const prefixed = await router.resolve("manual://docs/tools/read.md");

		expect(prefixed.content).toBe(direct.content);
		expect(prefixed.content).toContain("# read");
	});

	it("locates a doc to the file the active corpus was read from", async () => {
		const router = InternalUrlRouter.instance();
		// A source checkout reads docs from disk; a bundled or embedded corpus
		// (e.g. after `gen:bundle`) has no file and must never link.
		const root = getDocsDiskRoot();
		const onDisk = root === null ? undefined : path.join(root, "tools", "read.md");

		// Both renderer entry points (sync read cards, async markdown links) must
		// agree on the file, or a link opens a doc `read` never resolved.
		expect(router.locateSync("manual://tools/read.md")).toBe(onDisk);
		expect(router.locateSync("manual://docs/tools/read.md:1-20")).toBe(onDisk);
		expect(await router.locate("manual://tools/read.md")).toBe(onDisk ?? null);
	});

	it("never locates a URL that names no doc on disk", async () => {
		const router = InternalUrlRouter.instance();

		// The docs root is a listing, and an unknown doc has no file: linking it
		// would open something `manual://` does not serve.
		expect(router.locateSync("manual://")).toBeUndefined();
		expect(router.locateSync("manual://docs")).toBeUndefined();
		expect(router.locateSync("manual://no-such-doc.md")).toBeUndefined();
		expect(await router.locate("manual://no-such-doc.md")).toBeNull();

		// Render paths must survive a model-authored traversal URL.
		expect(router.locateSync("manual://../AGENTS.md")).toBeUndefined();
	});

	it("still opens the old omp:// address, without offering it", async () => {
		const router = InternalUrlRouter.instance();

		expect((await router.resolve("omp://tools/read.md")).content).toBe(
			(await router.resolve("manual://tools/read.md")).content,
		);
		expect((await router.enumerate("omp://"))?.map(doc => doc.url)).toContain("omp://tools/read.md");
		expect(router.locateSync("omp://tools/read.md")).toBe(router.locateSync("manual://tools/read.md"));
		expect(await router.complete("omp", "tools")).toEqual([]);
		const host = {
			skillUriAccess: true,
			ruleCount: 0,
			securityEnabled: true,
			settingsApproval: true,
			subagent: false,
			canRead: true,
		};
		expect([...router.describe(host), ...router.reference(host)].join("\n")).not.toContain("omp://");
		expect(router.reference(host).join("\n")).toContain("manual://");
	});
});
