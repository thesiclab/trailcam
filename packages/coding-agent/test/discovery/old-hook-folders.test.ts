import { expect, test } from "bun:test";
import * as path from "node:path";
import { discoverAndLoadExtensions } from "@thesiclab/trailcam-coding-agent/extensibility/extensions/loader";
import { getAgentDir, getPluginsDir } from "@thesiclab/trailcam-utils";
import { useTempHome, writeFiles, writeRegistry } from "../helpers/tcodingagen30-discovery-plugins";

const ctx = useTempHome("omp-old-hook-folders-");
const MODULE = "export default function () {}\n";
const OLD_FILES = { "hooks/pre/old.ts": MODULE, "hooks/post/old.ts": MODULE };

/** An extension package whose manifest names `main.ts`, with modules in both removed folders. */
const packageFiles = (name: string) => ({
	...OLD_FILES,
	"main.ts": MODULE,
	"package.json": JSON.stringify({ name, version: "1.0.0", omp: { extensions: ["./main.ts"] } }),
});

test("modules in the removed hooks folders of the user, project and plugins do not load", async () => {
	const project = path.join(ctx.home, "project");
	const plugins = getPluginsDir(ctx.home);
	const installed = path.join(plugins, "node_modules", "installed");
	const marketplace = path.join(ctx.home, "marketplace-plugin");
	const configured = path.join(ctx.home, "configured");
	await writeFiles(getAgentDir(), { ...OLD_FILES, "extensions/user.ts": MODULE });
	await writeFiles(path.join(project, ".omp"), { ...OLD_FILES, "extensions/project.ts": MODULE });
	await writeFiles(plugins, { "package.json": JSON.stringify({ dependencies: { installed: "1.0.0" } }) });
	await writeFiles(installed, packageFiles("installed"));
	await writeFiles(marketplace, OLD_FILES);
	await writeRegistry(ctx.home, { "old@market": marketplace });
	await writeFiles(configured, packageFiles("configured"));

	const load = async (ambient: boolean) => {
		const result = await discoverAndLoadExtensions([configured], project, undefined, undefined, { ambient });
		expect(result.errors).toEqual([]);
		return result.extensions.map(extension => path.relative(ctx.home, extension.path)).sort();
	};
	const packageEntry = path.relative(ctx.home, path.join(configured, "main.ts"));

	expect(await load(false)).toEqual([packageEntry]);
	expect(await load(true)).toEqual(
		[
			packageEntry,
			path.relative(ctx.home, path.join(getAgentDir(), "extensions", "user.ts")),
			path.relative(ctx.home, path.join(project, ".omp", "extensions", "project.ts")),
			path.relative(ctx.home, path.join(installed, "main.ts")),
		].sort(),
	);
});
