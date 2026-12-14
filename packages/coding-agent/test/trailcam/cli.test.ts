import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { formatTrailcamVersion } from "../../src/trailcam/version";

const cli = path.resolve(import.meta.dir, "../../src/cli.ts");
let home: string;

beforeEach(async () => {
	home = await fs.mkdtemp(path.join(process.cwd(), ".trailcam-cli-test-"));
});

afterEach(async () => {
	await fs.rm(home, { recursive: true, force: true });
});

async function run(args: string[], overrides: Record<string, string> = {}, bunArgs: string[] = []) {
	const child = Bun.spawn([process.execPath, "--no-env-file", "--no-install", ...bunArgs, cli, ...args], {
		cwd: home,
		env: {
			PATH: process.env.PATH,
			HOME: home,
			USERPROFILE: home,
			XDG_CACHE_HOME: path.join(home, "cache"),
			XDG_DATA_HOME: path.join(home, "data"),
			XDG_STATE_HOME: path.join(home, "state"),
			...overrides,
		},
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		timeout: 5000,
	});
	const [stdout, stderr, status] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
	return { stdout, stderr, status };
}

test.each(["--version", "-v"])("the source CLI reports both versions for %s", async flag => {
	const result = await run([flag]);
	expect(result).toEqual({ status: 0, stderr: "", stdout: `${formatTrailcamVersion()}\n` });
});

test("the actual source entry routes import-omp dry run to the overridden home", async () => {
	await Bun.write(path.join(home, ".omp", "agent", "auth.json"), "fixture credential");
	const result = await run(["import-omp", "--dry-run"], { PI_CONFIG_DIR: ".alternate" });
	expect(result).toMatchObject({ status: 0, stderr: "" });
	expect(result.stdout).toContain(JSON.stringify(path.join(home, ".alternate")));
	expect(result.stdout).toContain(`copy ${JSON.stringify(path.join("agent", "auth.json"))}`);
	expect(result.stdout).not.toContain("fixture credential");
	await expect(fs.lstat(path.join(home, ".trailcam"))).rejects.toMatchObject({ code: "ENOENT" });
	await expect(fs.lstat(path.join(home, ".alternate"))).rejects.toMatchObject({ code: "ENOENT" });
});

test("a dry run without an OMP home reports the error without creating a Trailcam home", async () => {
	const result = await run(["import-omp", "--dry-run"]);
	expect(result).toMatchObject({ status: 1, stdout: "", stderr: "Import failed: No OMP home found at ~/.omp.\n" });
	await expect(fs.lstat(path.join(home, ".trailcam"))).rejects.toMatchObject({ code: "ENOENT" });
});

test("update from a source checkout says it cannot update a copy no package manager owns", async () => {
	const result = await run(["update"], { PATH: home });
	expect(result.status).toBe(1);
	expect(result.stderr).toContain("is not a global Bun or npm install, so trailcam update cannot update it");
});

async function registryPreload(version?: string): Promise<string> {
	const preload = path.join(home, "registry.ts");
	await Bun.write(
		preload,
		`
globalThis.fetch = async url => {
	const version = ${JSON.stringify(version)};
	if (!version || url !== "https://registry.npmjs.org/@thesiclab%2Ftrailcam/latest") {
		console.error("Unexpected registry request");
		throw new Error("Unexpected registry request");
	}
	return Response.json({ version });
};
`,
	);
	return preload;
}

test("update --check queries Trailcam metadata without invoking npm", async () => {
	const preload = await registryPreload("9999.0.0");
	const result = await run(["update", "--check"], { PATH: home }, ["--preload", preload]);
	expect(result).toEqual({ status: 0, stdout: "Trailcam 9999.0.0 is out: run trailcam update\n", stderr: "" });
});

test.skipIf(process.platform === "win32")(
	"a configured update installs the same pinned release in both accounts and reports the helper's failure",
	async () => {
		const version = "9999.0.0";
		const preload = await registryPreload(version);
		const npm = path.join(home, "npm");
		await Bun.write(npm, "#!/bin/sh\nprintf '%s\\n' \"$*\"\n");
		await fs.chmod(npm, 0o755);
		await Bun.write(
			preload,
			`${await Bun.file(preload).text()}
const file = Bun.file;
Bun.file = (name, options) => name === "/etc/trailcam/agent.json" ? { exists: async () => true } : file(name, options);
const spawn = Bun.spawn;
Bun.spawn = (args, options) => args[0] === "/usr/bin/sudo"
  ? spawn(["/bin/sh", "-c", 'printf "%s\\\\n" "$*"; exit 27', "sudo", ...args.slice(1)], options)
  : spawn(args, options);
`,
		);
		const result = await run(["update"], { PATH: home }, ["--preload", preload]);
		expect(result.status).toBe(1);
		expect(result.stdout.split("\n").slice(0, 2)).toEqual([
			`install --global @thesiclab/trailcam@${version} --registry=https://registry.npmjs.org --@thesiclab:registry=https://registry.npmjs.org`,
			`-u trailcam /usr/local/libexec/trailcam/update ${version}`,
		]);
		expect(result.stderr).toBe("Your agent's Trailcam was not updated: exit status 27\n");
	},
);

test("update -l runs the plugin upgrade, not the Trailcam release check or installer", async () => {
	const preload = await registryPreload();
	const result = await run(["update", "-l"], { PATH: home }, ["--preload", preload]);

	expect(result).toMatchObject({ status: 0, stderr: "" });
	expect(result.stdout).toContain("marketplace plugins");
	expect(result.stdout).not.toContain("[dry-run]");
});
