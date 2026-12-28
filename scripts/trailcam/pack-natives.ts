#!/usr/bin/env bun
/**
 * Pack Trailcam's native code for npm: `@thesiclab/trailcam-natives` and one
 * package per platform, from addons built by `//:natives-<platform>`.
 *
 * Usage: bun scripts/trailcam/pack-natives.ts <dir with natives-<platform>/*.node>
 *
 * The code keeps importing `@oh-my-pi/pi-natives`; packages install ours under
 * that name with an npm alias, so upstream merges stay free of renames. The
 * version is `natives` in trailcam.version.json, stamped into every addon
 * because the loader refuses an addon of another version.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { $ } from "bun";
import workspace from "../../package.json" with { type: "json" };
import { generateNpmPackages, LEAF_TARGETS } from "../../packages/natives/scripts/gen-npm-packages";
import { APP_URL } from "../../packages/utils/src/dirs";
import trailcam from "../../trailcam.version.json" with { type: "json" };
import { ADDON_OUTPUTS, verifyLinuxAddon } from "../bazel-natives";
import { prepareNativeCorePackage } from "../ci-release-publish";
import { stampNativeVersion } from "../stamp-native-version";

export const NATIVES_PACKAGE = "@thesiclab/trailcam-natives";
export const UPSTREAM_PACKAGE = "@oh-my-pi/pi-natives";
const root = path.resolve(import.meta.dir, "../..");
const natives = path.join(root, "packages/natives");

/** Give a staged package our identity; everything else in its manifest stays. */
async function identify(dir: string, name: string, version: string, fields: object = {}): Promise<void> {
	const file = path.join(dir, "package.json");
	const manifest = await Bun.file(file).json();
	// Build-only fields; `catalog:` versions would not resolve outside the workspace.
	for (const field of ["scripts", "devDependencies", "napi"]) delete manifest[field];
	Object.assign(manifest, {
		name,
		version,
		homepage: workspace.homepage,
		repository: { type: "git", url: `git+${APP_URL}.git`, directory: "packages/natives" },
		bugs: { url: `${APP_URL}/issues` },
		...fields,
	});
	await Bun.write(file, `${JSON.stringify(manifest, null, 2)}\n`);
	await Bun.write(
		path.join(dir, "README.md"),
		`# ${name}\n\nNative code of [Trailcam](${APP_URL}), installed with it. Not meant to be used on its own.\n\n` +
			"Built from Trailcam's fork of [Oh My Pi](https://github.com/can1357/oh-my-pi). See LICENSE and the third-party notices.\n",
	);
}

/** Pack the main package and all platform packages into `destination`; returns the tarballs. */
export async function packNatives(source: string, destination: string, version: string): Promise<string[]> {
	await fs.mkdir(destination, { recursive: true });
	const stage = await fs.mkdtemp(path.join(destination, ".natives-pack-"));
	try {
		for (const file of ["package.json", "LICENSE", "TRAILCAM-THIRD-PARTY-NOTICES.txt"]) {
			await fs.copyFile(path.join(natives, file), path.join(stage, file));
		}
		await fs.cp(path.join(natives, "native"), path.join(stage, "native"), {
			recursive: true,
			filter: file => !file.endsWith(".node"),
		});
		for (const { tag } of LEAF_TARGETS) {
			const addon = path.join(stage, "native", ADDON_OUTPUTS[tag]);
			await fs.copyFile(path.join(source, `natives-${tag}`, ADDON_OUTPUTS[tag]), addon);
			await fs.chmod(addon, 0o644);
			await verifyLinuxAddon(addon);
			await stampNativeVersion(addon, version);
		}
		const leaves = await generateNpmPackages({ packageDir: stage, version });
		await prepareNativeCorePackage(stage, true);
		await identify(stage, NATIVES_PACKAGE, version, {
			description: "Native code of Trailcam",
			optionalDependencies: Object.fromEntries(
				leaves.map(({ tag }) => [`${UPSTREAM_PACKAGE}-${tag}`, `npm:${NATIVES_PACKAGE}-${tag}@${version}`]),
			),
		});
		// Platform packages first: the main one depends on them.
		const packages = leaves.map(leaf => ({ dir: leaf.dir, name: `${NATIVES_PACKAGE}-${leaf.tag}` }));
		for (const leaf of packages) await identify(leaf.dir, leaf.name, version);
		packages.push({ dir: stage, name: NATIVES_PACKAGE });
		const tarballs: string[] = [];
		for (const { dir, name } of packages) {
			const tarball = path.join(destination, `${path.basename(name)}-${version}.tgz`);
			await $`bun pm pack --quiet --ignore-scripts --filename ${tarball}`.cwd(dir).quiet();
			tarballs.push(tarball);
		}
		return tarballs;
	} finally {
		await fs.rm(stage, { recursive: true, force: true });
	}
}

if (import.meta.main) {
	const [source, ...rest] = process.argv.slice(2);
	if (!source || rest.length > 0) throw new Error("Usage: bun scripts/trailcam/pack-natives.ts <built addons>");
	const tarballs = await packNatives(path.resolve(source), path.join(root, "dist/natives"), trailcam.natives);
	for (const tarball of tarballs) console.log(path.relative(root, tarball));
}
