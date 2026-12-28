#!/usr/bin/env bun

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { $ } from "bun";
import workspace from "../../package.json" with { type: "json" };
import upstream from "../../packages/coding-agent/package.json" with { type: "json" };
import { BUNDLE_RUNTIME_DEPENDENCIES } from "../../packages/coding-agent/scripts/bundle-externals";
import { ESSENCE_PACKAGE, ESSENCE_VERSION } from "../../packages/coding-agent/src/trailcam/essence/client";
import { TRAILCAM_PACKAGE, TRAILCAM_VERSION } from "../../packages/coding-agent/src/trailcam/version";
import { APP_NAME, APP_URL } from "../../packages/utils/src/dirs";
import trailcam from "../../trailcam.version.json" with { type: "json" };
import { NATIVES_PACKAGE, UPSTREAM_PACKAGE } from "./pack-natives";
import { bundleFiles, recordOrCheckBundle } from "./release-inputs";

const root = path.resolve(import.meta.dir, "../..");
const agent = path.join(root, "packages/coding-agent");
const dist = path.join(agent, "dist/trailcam");
const destination = path.join(root, "dist");
const catalog: Readonly<Record<string, string>> = workspace.workspaces.catalog;

async function pack(args: readonly string[]): Promise<void> {
	if (args.includes("--help")) {
		process.stdout.write("Usage: bun scripts/trailcam/pack.ts [--skip-export-viewer | --from-dist]\n");
		return;
	}
	if (args.length > 1 || args.some(arg => arg !== "--from-dist" && arg !== "--skip-export-viewer")) {
		throw new Error("Expected --skip-export-viewer, --from-dist, or no arguments. See --help.");
	}
	// The bundled CLI reports trailcam.version.json, so the package must carry that same version.
	const version = TRAILCAM_VERSION;
	const requested = process.env.TRAILCAM_PACK_VERSION;
	if (requested !== undefined && requested !== version) {
		throw new Error(`TRAILCAM_PACK_VERSION ${requested} differs from trailcam.version.json ${version}`);
	}
	await $`bun scripts/trailcam/license-scan.ts --release ${process.env.TRAILCAM_FETCH_LICENSES === "1" ? ["--fetch"] : []}`.cwd(
		root,
	);
	if (!args.includes("--from-dist")) {
		if (args.includes("--skip-export-viewer")) {
			const viewer = Bun.file(path.join(agent, "src/export/html/viewer.generated.json"));
			if (!(await viewer.exists())) throw new Error("--skip-export-viewer requires existing viewer.generated.json");
		} else {
			await $`bun run gen:export-viewer`.cwd(agent);
		}
		await $`bun run gen:bundle --trailcam`.cwd(agent);
	}
	await recordOrCheckBundle(dist, "check");

	const { keywords, license, author, contributors, engines, type } = upstream;
	const dependencies = Object.fromEntries(
		BUNDLE_RUNTIME_DEPENDENCIES.map(name => {
			// Our own native package, installed under the name the code imports.
			if (name === UPSTREAM_PACKAGE) return [name, `npm:${NATIVES_PACKAGE}@${trailcam.natives}`];
			const spec: string = upstream.dependencies[name];
			const resolved = spec === "catalog:" ? catalog[name] : spec;
			if (!resolved || resolved.startsWith("workspace:")) throw new Error(`Missing npm version for ${name}`);
			return [name, resolved];
		}),
	);
	const manifest = {
		name: TRAILCAM_PACKAGE,
		version,
		description: "The SiC Lab’s terminal coding agent for working with code and local tools",
		keywords: [...keywords, "harness"],
		license,
		author,
		contributors,
		engines,
		type,
		homepage: workspace.homepage,
		repository: { type: "git", url: `git+${APP_URL}.git` },
		bugs: { url: `${APP_URL}/issues` },
		bin: { [APP_NAME]: "dist/cli.js" },
		files: [
			"dist/",
			"extensions/item17/",
			"rules.md",
			"trailcam-hooks.yml",
			"NOTICE.md",
			"CLI-LICENSE",
			"NATIVES-LICENSE",
			"THIRD-PARTY-NOTICES",
			"*THIRD-PARTY-NOTICES.txt",
		],
		dependencies,
		optionalDependencies: { [ESSENCE_PACKAGE]: ESSENCE_VERSION },
	};

	await fs.access(path.join(dist, "cli.js"));
	await fs.mkdir(destination, { recursive: true });
	const stage = await fs.mkdtemp(path.join(destination, ".trailcam-pack-"));
	try {
		const stageDist = path.join(stage, "dist");
		await fs.mkdir(stageDist);
		for (const file of await fs.readdir(dist)) {
			if (bundleFiles.test(file)) await fs.copyFile(path.join(dist, file), path.join(stageDist, file));
		}
		await fs.chmod(path.join(stageDist, "cli.js"), 0o755);
		for (const [source, file] of [
			["LICENSE", "LICENSE"],
			["NOTICE.md", "NOTICE.md"],
			["packages/coding-agent/src/prompts/system/rules.md", "rules.md"],
			["packages/coding-agent/src/trailcam/hooks/trailcam-hooks.yml", "trailcam-hooks.yml"],
			["THIRD-PARTY-NOTICES", "THIRD-PARTY-NOTICES"],
			["packages/coding-agent/LICENSE", "CLI-LICENSE"],
			["packages/coding-agent/THIRD-PARTY-NOTICES.txt", "THIRD-PARTY-NOTICES.txt"],
			["packages/coding-agent/ESSENCE-THIRD-PARTY-NOTICES.txt", "ESSENCE-THIRD-PARTY-NOTICES.txt"],
			["packages/natives/LICENSE", "NATIVES-LICENSE"],
			["packages/natives/TRAILCAM-THIRD-PARTY-NOTICES.txt", "NATIVES-THIRD-PARTY-NOTICES.txt"],
		]) {
			await fs.copyFile(path.join(root, source), path.join(stage, file));
		}
		const extension = "extensions/item17";
		await fs.mkdir(path.join(stage, extension), { recursive: true });
		for (const file of [
			"package.json",
			"index.ts",
			"api.ts",
			"tiers.ts",
			"indicator.ts",
			"cancel.ts",
			"guard.ts",
			"sas.ts",
			"access.ts",
			"schedule.ts",
			"token.ts",
			"agent-instructions.md",
			"site.example.json",
			"README.md",
		]) {
			await fs.copyFile(path.join(root, extension, file), path.join(stage, extension, file));
		}
		await fs.copyFile(path.join(root, "docs/trailcam/packaging.md"), path.join(stage, "README.md"));
		await Bun.write(path.join(stage, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
		await $`bun pm pack --ignore-scripts --filename ${path.join(destination, `trailcam-${version}.tgz`)}`.cwd(stage);
	} finally {
		await fs.rm(stage, { recursive: true, force: true });
	}
}

if (import.meta.main) await pack(process.argv.slice(2));
