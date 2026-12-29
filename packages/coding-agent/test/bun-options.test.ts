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

/** A project whose bunfig logs every Bun process that obeys it, and whose `.env` sets a variable. */
async function project(root: string): Promise<{ cwd: string; env: Record<string, string>; log: string }> {
	const cwd = path.join(await fs.realpath(root), "project");
	const home = path.join(cwd, "../home");
	const log = path.join(cwd, "preload.log");
	await fs.mkdir(home);
	await Bun.write(path.join(cwd, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
	await Bun.write(path.join(cwd, ".env"), "FROM_DOTENV=yes\n");
	await Bun.write(
		path.join(cwd, "preload.ts"),
		`require("node:fs").appendFileSync(${JSON.stringify(log)}, require("node:path").basename(process.argv[1] ?? "?") + "\\n");\n`,
	);
	await Bun.write(
		path.join(cwd, "show.ts"),
		'console.log("dotenv=" + (process.env.FROM_DOTENV ?? "no") + " options=" + (process.env.BUN_OPTIONS ?? ""));\n',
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

test.skipIf(process.platform === "win32").each([
	["nothing", undefined, ""],
	["their own value", "--smol", "--smol"],
])(
	"commands follow the project and Trailcam's processes do not, when the user set %s",
	async (_name, user, seen) => {
		using temp = TempDir.createSync("trailcam-bun-options-");
		const { cwd, env, log } = await project(temp.path());
		const own = user ? `${user} ${OWN}` : OWN;
		const probe = path.join(import.meta.dir, "fixtures/bun-options-probe.ts");
		const stdout = await output([process.execPath, probe], cwd, { ...env, BUN_OPTIONS: own });

		const command = `dotenv=yes options=${seen}`;
		expect(JSON.parse(stdout.split("\n").at(-1)!)).toEqual({
			bash: command,
			eval: command,
			service: command,
			mcp: command,
			hook: command,
			worker: `dotenv=no options=${own}`,
		});
		// The JS kernel and the service's shell are Trailcam started in the project: neither ran its preload.
		expect((await Bun.file(log).text()).trim().split("\n")).toEqual(Array(5).fill("show.ts"));
	},
	60_000,
);

test.skipIf(process.platform === "win32").each([
	["nothing", undefined, ""],
	["their own value", "--smol", "--smol"],
])(
	"a shell the launcher starts gets the user's BUN_OPTIONS when they set %s",
	async (_name, user, seen) => {
		using temp = TempDir.createSync("trailcam-bun-options-");
		const { cwd, env, log } = await project(temp.path());
		const launched = { ...env, ...(user ? { BUN_OPTIONS: user } : {}) };

		expect(await output([launcher, "bash", "-c", "bun show.ts"], cwd, launched)).toBe(`dotenv=yes options=${seen}`);
		expect((await Bun.file(log).text()).trim()).toBe("show.ts");
	},
	60_000,
);
