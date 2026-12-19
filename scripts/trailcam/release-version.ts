import { readFileSync } from "node:fs";
import { isSemver, TRAILCAM_VERSION } from "../../packages/coding-agent/src/trailcam/version.ts";

export function checkReleaseChangelog(version: string, changelog: string): void {
	let inRelease = false;
	for (const line of changelog.replace(/<!--[\s\S]*?-->/g, "").split(/\r?\n/)) {
		if (/^#{1,2}\s/.test(line)) {
			if (inRelease) break;
			inRelease = /^##\s+\[([^\]]+)\](?:\s|$)/.exec(line)?.[1] === version;
		} else if (inRelease && line.trim() && !/^#{3,6}(?:\s|$)/.test(line.trimStart())) {
			return;
		}
	}
	throw new Error(`packages/coding-agent/CHANGELOG.md must have a non-empty ## [${version}] section`);
}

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
	const [, , command, candidateVersion] = process.argv;
	if (command === "--check-changelog") {
		if (!candidateVersion) throw new Error("--check-changelog requires a release version");
		checkReleaseChangelog(candidateVersion, readFileSync(0, "utf8"));
	} else {
		const version = npmReleaseVersion(process.env.GITHUB_REF_NAME, process.env.PRERELEASE);
		const changelog = readFileSync(new URL("../../packages/coding-agent/CHANGELOG.md", import.meta.url), "utf8");
		checkReleaseChangelog(version, changelog);
		console.log(`version=${version}`);
	}
}
