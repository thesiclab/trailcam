#!/usr/bin/env bun

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils";
import { buildWithLicenseCheck, recordOrCheckBundle } from "../../../scripts/trailcam/release-inputs";
import { BUNDLE_RUNTIME_DEPENDENCIES } from "./bundle-externals";
import { embeddedRelayExtensionFiles } from "./embed-relay-extension";
import { buildDocsIndexPayload, buildTrailcamDocsPayload } from "./generate-docs-index";
import { createJsonParsePlugin } from "./json-parse-plugin";
import { createLegacyPiVirtualModulePlugin } from "./legacy-pi-virtual-module";

const packageDir = path.join(import.meta.dir, "..");
const defaultOutDir = path.join(packageDir, "dist");
// --no-install: an extension's import must never make Bun download a package.
const shebang = "#!/usr/bin/env -S bun --no-install\n";
/** The installed Trailcam binary must also not load Bun startup files from the working directory. */
export const TRAILCAM_SHEBANG = "#!/usr/bin/env -S bun --config=/dev/null --no-env-file --no-install\n";
// Remove old inline-viewer sidecars left in an existing output directory.
const obsoleteHtmlExportAssetPattern =
	/^(?:template-[^.]+\.(?:css|html|js)|tool-views\.generated-[^.]+\.js|(?:marked|highlight)\.min-[^.]+\.js)$/;

const ON_DEMAND_EXTERNAL = ["@huggingface/transformers", "onnxruntime-node"];

/**
 * Embeds `@oh-my-pi/pi-natives/THIRD-PARTY-NOTICES.txt` even though the natives package is external. An external
 * text import would be hoisted to a top-level import of `dist/cli.js`, reading the installed addon's notices on every
 * launch instead of only for `omp --license`.
 */
const inlineNativeNoticesPlugin: Bun.BunPlugin = {
	name: "inline-native-notices",
	setup(build) {
		build.onResolve({ filter: /^@oh-my-pi\/pi-natives\/THIRD-PARTY-NOTICES\.txt$/ }, () => ({
			path: path.join(packageDir, "../natives/TRAILCAM-THIRD-PARTY-NOTICES.txt"),
		}));
	},
};

async function runCommand(command: string[]): Promise<void> {
	const proc = Bun.spawn(command, {
		cwd: packageDir,
		stdout: "inherit",
		stderr: "inherit",
	});
	const exitCode = await proc.exited;
	if (exitCode !== 0) throw new Error(`Command failed with exit code ${exitCode}: ${command.join(" ")}`);
}

async function ensureShebang(cliPath: string, expected: string): Promise<void> {
	const text = await Bun.file(cliPath).text();
	if (text.startsWith(expected)) return;
	const withoutExisting = text.startsWith("#!") ? text.slice(text.indexOf("\n") + 1) : text;
	await Bun.write(cliPath, expected + withoutExisting);
}

function formatBytes(bytes: number): string {
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
	return `${(bytes / (1024 * 1024)).toFixed(2)}MB`;
}

async function cleanBundleOutputs(outDir: string): Promise<void> {
	// dist/ is shared with the dev binary (dist/omp); only remove assets
	// emitted by this script.
	let entries: string[];
	try {
		entries = await fs.readdir(outDir);
	} catch (err) {
		if (isEnoent(err)) return;
		throw err;
	}
	await Promise.all(
		entries
			.filter(
				entry =>
					entry === "cli.js" ||
					entry === "docs-index.generated.txt" ||
					entry === "trailcam-docs.generated.txt" ||
					entry.endsWith(".node") ||
					entry.endsWith(".js.map") ||
					/\.json-[^/]+\.zst$/.test(entry) ||
					(entry.startsWith("CHANGELOG-") && entry.endsWith(".md")) ||
					obsoleteHtmlExportAssetPattern.test(entry),
			)
			.map(entry => fs.rm(path.join(outDir, entry), { force: true })),
	);
}

/** Builds the npm CLI bundle into `outDir`; release scripts use the package `dist` directory by default. */
export async function bundleDist(outDir: string = defaultOutDir, trailcam = false): Promise<void> {
	if (!trailcam) return buildBundle(outDir, false);
	// The dashboard is generated in a child Bun process; the relay sub-builds
	// and CLI run here. All contribute bytes to the same published artifact.
	const previous = process.env.TRAILCAM_VERIFY_BUNDLE;
	process.env.TRAILCAM_VERIFY_BUNDLE = "1";
	try {
		await buildBundle(outDir, true);
		await recordOrCheckBundle(outDir, "record");
	} finally {
		if (previous === undefined) delete process.env.TRAILCAM_VERIFY_BUNDLE;
		else process.env.TRAILCAM_VERIFY_BUNDLE = previous;
	}
}

async function buildBundle(outDir: string, trailcam: boolean): Promise<void> {
	const cliPath = path.join(outDir, "cli.js");
	const start = Bun.nanoseconds();
	await cleanBundleOutputs(outDir);
	// The npm bundle ships no stats dashboard sources, so embed the dashboard
	// archive the same way compiled binaries do (scripts/build-binary.ts). Reset
	// afterwards to keep the checked-in placeholder empty.
	await runCommand(["bun", "--cwd=../stats", "run", "gen:stats"]);
	// One payload for both consumers: inlined into dist/cli.js via `--define` for
	// the bundled CLI entrypoint, and written to dist/docs-index.generated.txt so
	// SDK consumers importing `@oh-my-pi/pi-coding-agent/*` (TypeScript source, no
	// build-time embed) can still resolve manual:// docs (see src/internal-urls/docs-index.ts).
	// The trailcam:// product docs ship the same way (src/trailcam/knowledge.ts).
	try {
		const docsPayload = await buildDocsIndexPayload();
		const trailcamDocsPayload = await buildTrailcamDocsPayload();
		// Build in-process: the docs embed payload is far larger than Linux's
		// 128KiB per-argv-string cap, so it can never be passed as a CLI
		// `--define` (posix_spawn fails with E2BIG).
		const output = await buildWithLicenseCheck({
			entrypoints: [path.join(packageDir, trailcam ? "src/trailcam-entry.ts" : "src/cli.ts")],
			naming: { entry: "cli.js" },
			outdir: outDir,
			target: "bun",
			// Also refreshes `src/.../extension.generated.json`, which SDK consumers of `src` read.
			files: await embeddedRelayExtensionFiles(),
			plugins: [createJsonParsePlugin(), await createLegacyPiVirtualModulePlugin(), inlineNativeNoticesPlugin],
			external: [...BUNDLE_RUNTIME_DEPENDENCIES, ...ON_DEMAND_EXTERNAL],
			define: {
				"process.env.PI_BUNDLED": JSON.stringify("true"),
				"process.env.PI_DOCS_EMBED": JSON.stringify(docsPayload.payload),
				"process.env.TRAILCAM_DOCS_EMBED": JSON.stringify(trailcamDocsPayload.payload),
			},
			minify: {
				whitespace: true,
				syntax: true,
				identifiers: true,
				keepNames: true,
			},
			throw: false,
		});
		if (!output.success) {
			throw new Error(`CLI bundle failed:\n${output.logs.map(log => log.message).join("\n")}`);
		}
		await ensureShebang(cliPath, trailcam ? TRAILCAM_SHEBANG : shebang);
		await Bun.write(path.join(outDir, "docs-index.generated.txt"), docsPayload.payload);
		await Bun.write(path.join(outDir, "trailcam-docs.generated.txt"), trailcamDocsPayload.payload);
	} finally {
		await runCommand(["bun", "--cwd=../stats", "run", "gen:stats:reset"]);
	}
	const stat = await fs.stat(cliPath);
	const elapsedMs = (Bun.nanoseconds() - start) / 1_000_000;
	process.stdout.write(
		`Bundled coding-agent CLI to ${cliPath} (${formatBytes(stat.size)}) in ${elapsedMs.toFixed(0)}ms\n`,
	);
}

if (import.meta.main) {
	const trailcam = process.argv[2] === "--trailcam";
	await bundleDist(trailcam ? path.join(defaultOutDir, "trailcam") : defaultOutDir, trailcam);
}
