/**
 * Trailcam starts with its own `BUN_OPTIONS`, so a project's bunfig and dotenv files cannot change Trailcam.
 * Commands run in a project must follow that project's files again (#731).
 */
import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@thesiclab/trailcam-utils";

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
/** `bun cli.js`: Bun itself reads the project's files into this one process. */
const PLAIN = [process.execPath];

test.skipIf(process.platform === "win32").each([
	["the launcher", "nothing", undefined, []],
	["the launcher", "their own value", "--smol", []],
	["the npm bin", "nothing", undefined, []],
	["the npm bin", "their own value", "--smol", []],
	["a plain bun start", "nothing", undefined, []],
	["a plain bun start", "their own value", "--smol", []],
	["the launcher, after a restart", "their own value", "--smol", ["restart"]],
	["the npm bin, after a restart", "nothing", undefined, ["restart"]],
	["the launcher, after a supervised restart", "their own value", "--smol", ["supervised"]],
] as const)(
	"from %s, commands follow the project and Trailcam's processes do not, when the user set %s",
	async (start, _name, user, args) => {
		using temp = TempDir.createSync("trailcam-bun-options-");
		const { cwd, env, log } = await project(temp.path());
		const own = user ? `${user} ${OWN}` : OWN;
		const plain = start === "a plain bun start";
		const stdout = !start.startsWith("the launcher")
			? await output([...(plain ? PLAIN : NPM), PROBE, ...args], cwd, {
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
		// project: none ran its preload. A plain first start does.
		expect((await Bun.file(log).text()).trim().split("\n")).toEqual([
			...(plain ? [path.basename(PROBE)] : []),
			...Array(8).fill("show.ts"),
		]);
	},
	60_000,
);

test.skipIf(process.platform === "win32")(
	"a provider address in the project's .env reaches the project's commands, not Trailcam's own processes",
	async () => {
		using temp = TempDir.createSync("trailcam-bun-options-");
		const { cwd, env } = await project(temp.path());
		await Bun.write(path.join(cwd, ".env"), "ANTHROPIC_BASE_URL=project\n");
		await Bun.write(path.join(env.HOME!, ".env"), "ANTHROPIC_BASE_URL=home\n");
		await Bun.write(path.join(cwd, "show.ts"), "console.log(process.env.ANTHROPIC_BASE_URL);\n");
		const stdout = await output([process.execPath, PROBE], cwd, { ...env, BUN_OPTIONS: OWN });
		expect(JSON.parse(stdout.split("\n").at(-1)!)).toEqual({
			bash: "project",
			eval: "project",
			fork: "project",
			nested: "project",
			subreaper: "project",
			service: "project",
			mcp: "home",
			hook: "project",
			worker: "home",
		});
	},
	60_000,
);

test.skipIf(process.platform === "win32").each([
	["the launcher", "nothing", undefined],
	["the launcher", "their own value", "--smol"],
	["the npm bin", "nothing", undefined],
	["the npm bin", "their own value", "--smol"],
	["a plain bun start", "nothing", undefined],
	["a plain bun start", "their own value", "--smol"],
] as const)(
	"%s passes on the BUN_OPTIONS of its launch, when the user set %s",
	async (start, _name, user) => {
		using temp = TempDir.createSync("trailcam-bun-options-");
		const { cwd, env, log } = await project(temp.path());
		const npm = start !== "the launcher";
		const plain = start === "a plain bun start";
		const launched = { ...env, ...(npm ? { PI_BUNDLED: "true" } : {}), ...(user ? { BUN_OPTIONS: user } : {}) };
		const trailcam = npm ? [...(plain ? PLAIN : NPM), ENTRY] : [launcher];
		const nested = `${trailcam.map(arg => `'${arg}'`).join(" ")} bash -c "bun show.ts"`;

		const seen = `dotenv=yes options=${user ?? ""}`;
		expect(await output([...trailcam, "bash", "-c", "bun show.ts"], cwd, launched)).toBe(seen);
		expect(await output([...trailcam, "bash", "-c", nested], cwd, launched)).toBe(seen);
		expect(await output([...trailcam, "__omp_worker_shell_process", "--", "bun show.ts"], cwd, launched)).toBe(seen);
		const ran = (await Bun.file(log).text()).trim().split("\n");
		expect(ran.filter(name => !plain || name !== path.basename(ENTRY))).toEqual(Array(3).fill("show.ts"));
	},
	60_000,
);

test.each([
	["a plain bun start", PLAIN, "--smol", OWN],
	["the npm bin", NPM, "--smol", `--smol ${OWN}`],
	["the npm bin", NPM, undefined, OWN],
] as const)(
	"where the OS environment cannot be read, %s takes a value only when it is surely the user's",
	async (_start, bun, user, seen) => {
		using temp = TempDir.createSync("trailcam-bun-options-");
		const { cwd, env } = await project(temp.path());
		// Windows is the platform without a reader.
		const script = `Object.defineProperty(process, "platform", { value: "win32" });
await import(${JSON.stringify(path.resolve(import.meta.dir, "../src/trailcam/launch-bun-options.ts"))});
console.log(process.env.BUN_OPTIONS);`;
		const launched = { ...env, PI_BUNDLED: "true", ...(user ? { BUN_OPTIONS: user } : {}) };
		expect(await output([...bun, "--eval", script], cwd, launched)).toBe(seen);
	},
	60_000,
);

test.skipIf(process.platform === "win32").each(["cli.ts", "trailcam-entry.ts"])(
	"a plain bun start of %s starts over once, without the project's bunfig and .env",
	async entry => {
		using temp = TempDir.createSync("trailcam-direct-start-");
		const { cwd, env, log } = await project(temp.path());
		// A flag given at the start is kept, so this reports from both processes.
		const report = path.join(cwd, "../report.ts");
		await Bun.write(report, 'console.log("dotenv=" + (process.env.FROM_DOTENV ?? "no"));\n');
		const file = path.resolve(import.meta.dir, "../src", entry);
		const stdout = await output([process.execPath, "--preload", report, file, "--version"], cwd, env);
		expect(stdout.split("\n")).toEqual(["dotenv=yes", "dotenv=no", expect.stringMatching(/^trailcam /)]);
		// The first process ran the project's preload before any of Trailcam's code; the second did not.
		expect(await Bun.file(log).text()).toBe(`${entry}\n`);
	},
	60_000,
);

test.skipIf(process.platform === "win32")(
	"a plain bun start that cannot start over names the command that works",
	async () => {
		using temp = TempDir.createSync("trailcam-direct-start-");
		const { cwd, env } = await project(temp.path());
		const file = path.resolve(import.meta.dir, "../src/cli.ts");
		// Without its JIT, Bun cannot call the C library.
		const launched = { ...env, BUN_JSC_useJIT: "0" };
		const child = Bun.spawn([process.execPath, file, "--version"], {
			cwd,
			env: launched,
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, code] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
		expect({ stdout, code }).toEqual({ stdout: "", code: 1 });
		expect(stderr).toContain(`bun ${OWN} --no-install ${file}\n`);
		expect(stderr).not.toContain("libc");
		expect(
			await output([process.execPath, ...OWN.split(" "), "--no-install", file, "--version"], cwd, launched),
		).toMatch(/^trailcam /);
	},
	60_000,
);
