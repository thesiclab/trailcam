/**
 * Trailcam starts with its own `BUN_OPTIONS`, so a project's bunfig and dotenv files cannot change Trailcam.
 * Commands run in a project must follow that project's files again (#731).
 */
import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const OWN = "--config=/dev/null --no-env-file";
const launcher = path.resolve(import.meta.dir, "../../../trailcam");

/**
 * A project whose bunfig logs every Bun process that obeys it, and whose `.env` sets a variable. The `BUN_OPTIONS`
 * there has no effect: Bun reads that name at launch only. `show.ts` prints the options Bun really started with.
 */
async function project(root: string): Promise<{ cwd: string; env: Record<string, string>; log: string }> {
	const cwd = path.join(await fs.realpath(root), "project");
	const home = path.join(cwd, "../home");
	const log = path.join(cwd, "preload.log");
	await fs.mkdir(home);
	await Bun.write(path.join(cwd, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
	await Bun.write(path.join(cwd, ".env"), "FROM_DOTENV=yes\nBUN_OPTIONS=--expose-gc\n");
	await Bun.write(
		path.join(cwd, "preload.ts"),
		`require("node:fs").appendFileSync(${JSON.stringify(log)}, require("node:path").basename(process.argv[1] ?? "?") + "\\n");\n`,
	);
	await Bun.write(
		path.join(cwd, "show.ts"),
		'console.log("dotenv=" + (process.env.FROM_DOTENV ?? "no") + " options=" + [...new Set(process.execArgv)].join(" "));\n',
	);
	const env = {
		PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ""}`,
		HOME: home,
		SHELL: "/bin/bash",
		PI_CONFIG_DIR: ".trailcam",
		PI_TEST_RUNTIME: "1",
		NO_COLOR: "1",
	};
	return { cwd, env, log };
}

async function output(cmd: string[], cwd: string, env: Record<string, string>): Promise<string> {
	const child = Bun.spawn(cmd, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 50_000 });
	const [stdout, stderr, code] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
	expect(code, `${stdout}\n${stderr}`).toBe(0);
	return stdout.trim();
}

const PROBE = path.join(import.meta.dir, "fixtures/bun-options-probe.ts");
const ENTRY = path.resolve(import.meta.dir, "../src/trailcam-entry.ts");
/** How the npm bin's shebang starts its file. `PI_BUNDLED` is what the bundle defines. */
const NPM = [process.execPath, ...OWN.split(" ")];

test.skipIf(process.platform === "win32").each([
	["the launcher", "nothing", undefined, []],
	["the launcher", "their own value", "--smol", []],
	["the npm bin", "nothing", undefined, []],
	["the npm bin", "their own value", "--smol", []],
	["the launcher, after a restart", "their own value", "--smol", ["restart"]],
	["the npm bin, after a restart", "nothing", undefined, ["restart"]],
	["the launcher, after a supervised restart", "their own value", "--smol", ["supervised"]],
] as const)(
	"from %s, commands follow the project and Trailcam's processes do not, when the user set %s",
	async (start, _name, user, args) => {
		using temp = TempDir.createSync("trailcam-bun-options-");
		const { cwd, env, log } = await project(temp.path());
		const own = user ? `${user} ${OWN}` : OWN;
		const stdout = start.startsWith("the npm bin")
			? await output([...NPM, PROBE, ...args], cwd, {
					...env,
					PI_BUNDLED: "true",
					...(user ? { BUN_OPTIONS: user } : {}),
				})
			: await output([process.execPath, PROBE, ...args], cwd, { ...env, BUN_OPTIONS: own });

		const command = `dotenv=yes options=${user ?? ""}`;
		expect(JSON.parse(stdout.split("\n").at(-1)!)).toEqual({
			bash: command,
			eval: command,
			fork: command,
			nested: command,
			subreaper: command,
			service: command,
			mcp: command,
			hook: command,
			worker: `dotenv=no options=${own}`,
		});
		// The JS kernel, the service's shell, the subreaper, the nested and the restarted Trailcam all start in the
		// project: none ran its preload.
		expect((await Bun.file(log).text()).trim().split("\n")).toEqual(Array(8).fill("show.ts"));
	},
	60_000,
);

test.skipIf(process.platform === "win32").each([
	["the launcher", "nothing", undefined],
	["the launcher", "their own value", "--smol"],
	["the npm bin", "nothing", undefined],
	["the npm bin", "their own value", "--smol"],
] as const)(
	"%s passes on the BUN_OPTIONS of its launch, when the user set %s",
	async (start, _name, user) => {
		using temp = TempDir.createSync("trailcam-bun-options-");
		const { cwd, env, log } = await project(temp.path());
		const npm = start === "the npm bin";
		const launched = { ...env, ...(npm ? { PI_BUNDLED: "true" } : {}), ...(user ? { BUN_OPTIONS: user } : {}) };
		const trailcam = npm ? [...NPM, ENTRY] : [launcher];
		const nested = `${trailcam.map(arg => `'${arg}'`).join(" ")} bash -c "bun show.ts"`;

		const seen = `dotenv=yes options=${user ?? ""}`;
		expect(await output([...trailcam, "bash", "-c", "bun show.ts"], cwd, launched)).toBe(seen);
		expect(await output([...trailcam, "bash", "-c", nested], cwd, launched)).toBe(seen);
		expect(await output([...trailcam, "__omp_worker_shell_process", "--", "bun show.ts"], cwd, launched)).toBe(seen);
		expect((await Bun.file(log).text()).trim().split("\n")).toEqual(Array(3).fill("show.ts"));
	},
	60_000,
);
