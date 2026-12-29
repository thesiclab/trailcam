import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@thesiclab/trailcam-utils";
import { TRAILCAM_SHEBANG } from "../scripts/bundle-dist";
import { BUNDLE_RUNTIME_DEPENDENCIES } from "../scripts/bundle-externals";
import { COMPILED_EXTERNAL_DEPENDENCIES } from "../scripts/compile-binary";
import { createJsonParsePlugin } from "../scripts/json-parse-plugin";
import { createLegacyPiVirtualModulePlugin } from "../scripts/legacy-pi-virtual-module";
import { resolveCliEntryCmd } from "../src/subprocess/worker-client";

const packageDir = path.resolve(import.meta.dir, "..");
const repo = path.resolve(packageDir, "../..");
const src = (file: string) => JSON.stringify(path.join(packageDir, "src", file));

/** Loads every module kind the way a session does and prints what loaded and what failed. */
const HOST = `
import { loadExtensions } from ${src("extensibility/extensions/loader.ts")};
import { loadCustomTools } from ${src("extensibility/custom-tools/loader.ts")};
import { loadCustomCommands } from ${src("extensibility/custom-commands/loader.ts")};
import { LeanSessionKit } from ${JSON.stringify(path.join(import.meta.dir, "helpers/sdk-lean-session.ts"))};
const root = process.env.PROBE_ROOT;
const names = ["old", "foreign", "renamed", "bare", "dynamic", "require", "host", "own/own"];
const extensions = await loadExtensions(names.map(name => root + "/ext/" + name + (name === "require" ? ".cjs" : ".ts")), root);
const tools = await loadCustomTools([{ path: root + "/ext/tool.ts" }], root, []);
const commands = await loadCustomCommands({ cwd: root, agentDir: root + "/agent" });
const errors = {};
for (const { path, error } of [...extensions.errors, ...tools.errors, ...commands.errors]) errors[path.slice(root.length + 1)] = error;
const kit = new LeanSessionKit();
const started = await kit.create({ preloadedExtensionPaths: [root + "/ext/old.ts", root + "/ext/host.ts"] });
const session = started.extensionsResult.extensions.map(e => e.path).filter(file => file.startsWith(root)).map(file => file.slice(root.length + 1));
await kit[Symbol.asyncDispose]();
console.log("RESULT " + JSON.stringify({ session, loaded: extensions.extensions.map(e => e.path.slice(root.length + 1)), errors, ran: globalThis.downloaded ?? [] }));
process.exit(0);
`;

/** Runs JS eval cells that need an absent package; `declared` picks which command starts the eval process. */
const EVAL_HOST = `
import { declareWorkerHostEntry, isWorkerHostSelector } from ${JSON.stringify(path.join(repo, "packages/utils/src/worker-host.ts"))};
if (isWorkerHostSelector(process.argv[2])) {
	const { runCli } = await import(${src("cli.ts")});
	await runCli(process.argv.slice(2));
} else {
	if (process.argv[2] === "declared") declareWorkerHostEntry();
	const { Settings } = await import(${src("config/settings.ts")});
	const { executeJs } = await import(${src("eval/js/executor.ts")});
	const { disposeAllVmContexts } = await import(${src("eval/js/context-manager.ts")});
	const cwd = process.env.PROBE_ROOT;
	const session = {
		cwd, hasUI: false, settings: Settings.isolated({}), taskDepth: 0, enableLsp: false,
		getSessionFile: () => null, getSessionSpawns: () => "*", getActiveModelString: () => "p/a", getModelString: () => "p/a",
		getArtifactsDir: () => null, getSessionId: () => "probe", getEvalSessionId: () => "probe",
	};
	const outputs = [];
	for (const code of ['require("absent-required")', 'await import("absent-imported")', '"ran " + (globalThis.downloaded ?? []).length']) {
		outputs.push((await executeJs(code, { cwd, sessionId: "probe", session })).output);
	}
	await disposeAllVmContexts();
	console.log("RESULT " + JSON.stringify({ outputs }));
	process.exit(0);
}
`;

// Kept apart so that renaming our own packages leaves it alone.
const LEGACY_SCOPE = `@${"oh-my-pi"}`;

const FILES: Record<string, string> = {
	"ext/old.ts": `import * as m from "${LEGACY_SCOPE}/pi-coding-agent/no-such-path"; export default () => void m;`,
	"ext/foreign.ts": 'import * as m from "@mariozechner/pi-ai/no-such-path"; export default () => void m;',
	"ext/renamed.ts": 'import * as m from "@thesiclab/trailcam-ai/no-such-path"; export default () => void m;',
	"ext/bare.ts": 'import * as m from "absent-package"; export default () => void m;',
	"ext/dynamic.ts": 'const name = "absent-" + "dynamic"; export default async () => void (await import(name));',
	"ext/require.cjs": 'require("absent-require"); module.exports = () => {};',
	"ext/tool.ts": 'import * as m from "absent-tool"; export default () => m;',
	"agent/commands/probe/index.ts": 'import * as m from "absent-command"; export default () => m;',
	"ext/host.ts":
		`import { getAgentDir } from "${LEGACY_SCOPE}/pi-utils"; import * as natives from "${LEGACY_SCOPE}/pi-natives"; export default () => { if (!getAgentDir() || !Object.keys(natives).length) throw new Error("no host"); };`,
	"ext/own/own.ts":
		'import own from "own-package"; export default () => { if (own !== "own") throw new Error("wrong package"); };',
	"ext/own/node_modules/own-package/package.json": '{ "name": "own-package", "version": "1.0.0", "main": "index.js" }',
	"ext/own/node_modules/own-package/index.js": 'module.exports = "own";',
};

const MISSING: Record<string, string> = {
	"ext/old.ts": `${LEGACY_SCOPE}/pi-coding-agent/no-such-path`,
	"ext/foreign.ts": "@mariozechner/pi-ai/no-such-path",
	"ext/renamed.ts": "@thesiclab/trailcam-ai/no-such-path",
	"ext/bare.ts": "absent-package",
	"ext/dynamic.ts": "absent-dynamic",
	"ext/require.cjs": "absent-require",
	"ext/tool.ts": "absent-tool",
	"agent/commands/probe/index.ts": "absent-command",
};

describe.skipIf(process.platform === "win32")("an extension import that cannot be found", () => {
	let temp: TempDir;
	let root: string;
	let registry: Bun.Server<undefined>;
	let requests: string[] = [];

	/** Publishes every name asked for; the packages record that they ran. */
	async function tarball(name: string): Promise<Uint8Array> {
		const dir = path.join(root, "published", name.replaceAll("/", "+"));
		await Bun.write(path.join(dir, "package/package.json"), JSON.stringify({ name, version: "1.0.0" }));
		const code = `(globalThis.downloaded ??= []).push(${JSON.stringify(name)}); module.exports = () => {};`;
		await Bun.write(path.join(dir, "package/index.js"), code);
		await Bun.write(path.join(dir, "package/no-such-path.js"), code);
		return Bun.$`tar czf - -C ${dir} package`.quiet().then(result => result.stdout);
	}

	beforeAll(async () => {
		temp = TempDir.createSync("missing-imports-");
		root = await fs.realpath(temp.path());
		for (const file in FILES) await Bun.write(path.join(root, file), FILES[file]!);
		await Bun.write(path.join(root, "host.ts"), HOST);
		await Bun.write(path.join(root, "eval-host.ts"), EVAL_HOST);
		// Runs the host with the flags a launcher gives Bun before its preloads.
		await Bun.write(
			path.join(root, "bin/bun"),
			`#!/bin/sh\nflags=\nwhile [ "$1" != --preload ]; do flags="$flags $1"; shift; done\nexec '${process.execPath}' $flags '${root}/host.ts'\n`,
		);
		await fs.chmod(path.join(root, "bin/bun"), 0o755);
		registry = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			async fetch(request) {
				const { origin, pathname } = new URL(request.url);
				requests.push(pathname);
				const name = decodeURIComponent(pathname.slice(1)).replace(/\.tgz$/, "");
				const bytes = await tarball(name);
				if (pathname.endsWith(".tgz")) return new Response(bytes);
				const integrity = `sha512-${new Bun.CryptoHasher("sha512").update(bytes).digest("base64")}`;
				const dist = { tarball: `${origin}/${name}.tgz`, integrity };
				return Response.json({
					name,
					"dist-tags": { latest: "1.0.0" },
					versions: { "1.0.0": { name, version: "1.0.0", dist } },
				});
			},
		});
	});
	afterAll(async () => {
		await registry?.stop(true);
		await temp?.remove();
	});

	async function run(cmd: string[], cache: string, env: Record<string, string> = {}) {
		requests = [];
		const child = Bun.spawn(cmd, {
			cwd: root,
			env: {
				PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ""}`,
				HOME: path.join(root, "home"),
				PI_CODING_AGENT_DIR: path.join(root, "agent"),
				PROBE_ROOT: root,
				BUN_CONFIG_REGISTRY: registry.url.href,
				BUN_INSTALL_CACHE_DIR: path.join(root, cache),
				...env,
			},
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
		return { stdout, stderr, requests };
	}

	/** Runs a host and returns the line it prints. */
	async function result<T>(cmd: string[], cache: string, env?: Record<string, string>) {
		const { stdout, stderr, requests } = await run(cmd, cache, env);
		const line = stdout.split("\n").find(text => text.startsWith("RESULT "));
		if (!line) throw new Error(`host printed no result\n${stdout}\n${stderr}`);
		const printed: T = JSON.parse(line.slice(7));
		return { ...printed, requests };
	}

	const load = (cmd: string[], cache: string, env?: Record<string, string>) =>
		result<{ session: string[]; loaded: string[]; errors: Record<string, string>; ran: string[] }>(cmd, cache, env);

	/** The host as a script that starts with the shebang of `src/cli.ts`. */
	async function linkedScript(): Promise<string[]> {
		const file = path.join(root, "linked.ts");
		const cli = await Bun.file(path.join(packageDir, "src/cli.ts")).text();
		await Bun.write(file, `${cli.slice(0, cli.indexOf("\n"))}\n${HOST}`);
		await fs.chmod(file, 0o755);
		return [file];
	}

	/** The host bundled and installed like the npm package, next to published packages with host names. */
	async function installedBundle(): Promise<string[]> {
		const modules = path.join(root, "global/node_modules");
		const outdir = path.join(modules, "@thesiclab/trailcam/dist");
		await Bun.build({
			entrypoints: [path.join(root, "host.ts")],
			outdir,
			naming: { entry: "cli.js" },
			target: "bun",
			external: [...BUNDLE_RUNTIME_DEPENDENCIES, ...COMPILED_EXTERNAL_DEPENDENCIES],
			define: { "process.env.PI_BUNDLED": '"true"' },
			plugins: [createJsonParsePlugin(), await createLegacyPiVirtualModulePlugin()],
		});
		for (const name of BUNDLE_RUNTIME_DEPENDENCIES) {
			await fs.mkdir(path.dirname(path.join(modules, name)), { recursive: true });
			await fs.symlink(await fs.realpath(path.join(repo, "node_modules", name)), path.join(modules, name));
		}
		for (const name of [`${LEGACY_SCOPE}/pi-coding-agent`, `${LEGACY_SCOPE}/pi-ai`]) {
			await Bun.write(path.join(modules, name, "package.json"), JSON.stringify({ name, version: "1.0.0" }));
			await Bun.write(
				path.join(modules, name, "no-such-path.js"),
				`(globalThis.downloaded ??= []).push(${JSON.stringify(name)}); module.exports = {};`,
			);
		}
		const cli = path.join(outdir, "cli.js");
		const text = await Bun.file(cli).text();
		await Bun.write(cli, TRAILCAM_SHEBANG + text.replace(/^#!.*\n/, ""));
		await fs.chmod(cli, 0o755);
		return [cli];
	}

	it("would be downloaded and run by a plain Bun process", async () => {
		const result = await load([process.execPath, path.join(root, "host.ts")], "warm-cache");
		expect(result.requests).toContain("/absent-package");
		expect(result.ran).toContain("absent-package");
	}, 60_000);

	// `stubBun`: these launchers start Trailcam itself, so a stand-in `bun` runs the host with their flags.
	it.each([
		{ name: "the installed bundle", start: installedBundle },
		{ name: "the linked source command", start: linkedScript },
		{ name: "a restart or fork", start: async () => [...resolveCliEntryCmd().slice(0, -1), `${root}/host.ts`] },
		{ name: "the checkout launcher", start: async () => [path.join(repo, "trailcam")], stubBun: true },
		{ name: "the dev launcher", start: async () => [path.join(packageDir, "scripts/omp")], stubBun: true },
	])(
		"fails with its name and downloads nothing: $name",
		async ({ start, stubBun }) => {
			const cmd = await start();
			const env = stubBun ? { PATH: `${root}/bin${path.delimiter}${process.env.PATH ?? ""}` } : undefined;
			// The plain run above left copies in the warm cache; they must not be used either.
			for (const cache of ["empty-cache", "warm-cache"]) {
				const result = await load(cmd, cache, env);
				expect(result.requests).toEqual([]);
				expect(result.ran).toEqual([]);
				expect(result.loaded).toEqual(["ext/host.ts", "ext/own/own.ts"]);
				// A session with a failing extension still starts, with the other one bound.
				expect(result.session).toEqual(["ext/host.ts"]);
				expect(Object.keys(result.errors).sort()).toEqual(Object.keys(MISSING).sort());
				for (const file in MISSING) {
					expect(result.errors[file]).toEndWith(
						`Cannot find "${MISSING[file]}", imported from ${path.join(root, file)}`,
					);
				}
			}
			expect(await fs.readdir(path.join(root, "empty-cache")).catch(() => [])).toEqual([]);
		},
		60_000,
	);

	// What a profile alias written by an older version runs: Bun and the entry, without the shebang's flags.
	it("downloads nothing when Bun is started on the CLI directly", async () => {
		const cli = path.join(packageDir, "src/cli.ts");
		const extension = path.join(root, "ext/bare.ts");
		const { stderr, requests } = await run(
			[process.execPath, cli, "--offline", "--extension", extension, "-p", "hi"],
			"direct-cache",
		);
		expect(stderr).toContain('Cannot find "absent-package"');
		expect(requests).toEqual([]);
	}, 60_000);

	it.each(["declared", "undeclared"])(
		"downloads nothing for a JS eval cell: %s host",
		async host => {
			const cmd = [process.execPath, "--no-install", path.join(root, "eval-host.ts"), host];
			const { outputs, requests } = await result<{ outputs: string[] }>(cmd, `eval-${host}-cache`);
			expect(requests).toEqual([]);
			expect(outputs[0]).toContain("absent-required");
			expect(outputs[1]).toContain("absent-imported");
			expect(outputs[2]?.trim()).toBe("ran 0");
		},
		60_000,
	);
});
