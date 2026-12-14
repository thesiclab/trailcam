import { isSemver, TRAILCAM_VERSION } from "../../packages/coding-agent/src/trailcam/version.ts";

/**
 * The version an npm release publishes: its tag must be `v` plus the checked-in stable version, and the
 * GitHub release must not be a prerelease. Release candidates and nightlies never reach npm.
 */
export function npmReleaseVersion(tag: string | undefined, prerelease: string | undefined): string {
	if (!isSemver(TRAILCAM_VERSION) || /[-+]/.test(TRAILCAM_VERSION)) {
		throw new Error("trailcam.version.json must contain a stable X.Y.Z version");
	}
	if (tag !== `v${TRAILCAM_VERSION}`) throw new Error(`Expected release tag v${TRAILCAM_VERSION}, got ${tag}`);
	if (prerelease !== "false") throw new Error("npm releases must not be GitHub prereleases");
	return TRAILCAM_VERSION;
}

if (import.meta.main) {
	console.log(`version=${npmReleaseVersion(process.env.GITHUB_REF_NAME, process.env.PRERELEASE)}`);
}
