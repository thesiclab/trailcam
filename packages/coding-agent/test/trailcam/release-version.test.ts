import { expect, test } from "bun:test";
import { checkReleaseChangelog } from "../../../../scripts/trailcam/release-version.ts";

const version = "2.0.2";
const failure = "must have a non-empty ## [2.0.2] section";

test("accepts release notes under the matching dated version", () => {
	expect(() =>
		checkReleaseChangelog(version, "## [Unreleased]\r\n\r\n## [2.0.2] - 2026-12-19\r\n\r\n### Fixed\r\n\r\n- A fix"),
	).not.toThrow();
});

test("rejects notes under a different version or Unreleased", () => {
	expect(() =>
		checkReleaseChangelog(version, "## [Unreleased]\n- New work\n\n## [2.0.20] - 2026-12-19\n- Another release"),
	).toThrow(failure);
});

test("rejects an empty section even when the following release has notes", () => {
	expect(() =>
		checkReleaseChangelog(version, "## [2.0.2]\n\n### Fixed\n<!-- add notes -->\n\n## [2.0.1]\n- An older fix"),
	).toThrow(failure);
});
