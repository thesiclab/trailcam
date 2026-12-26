#!/usr/bin/env bun

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { formatTrailcamVersion } from "../../packages/coding-agent/src/trailcam/version";

const root = path.resolve(import.meta.dir, "../..");
const entry = process.argv[2] ? path.resolve(process.argv[2]) : path.join(root, "packages/coding-agent/src/cli.ts");
const scratch = path.join(root, "dist");
await fs.mkdir(scratch, { recursive: true });
const home = await fs.mkdtemp(path.join(scratch, ".trailcam-smoke-"));

function cli(args: string[], exitCode: number) {
	const result = Bun.spawnSync([process.execPath, entry, ...args], {
		cwd: home,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, NO_COLOR: "1", OMP_PROFILE: "default" },
		timeout: 5_000,
	});
	const stdout = result.stdout.toString();
	const stderr = result.stderr.toString();
	assert.equal(result.exitCode, exitCode, `${args.join(" ")}\n${stdout}\n${stderr}`);
	return { stdout, stderr };
}

try {
	assert.equal(cli(["--version"], 0).stdout, `${formatTrailcamVersion()}\n`);

	const help = cli(["--help"], 0).stdout;
	assert.match(help, /\$ trailcam \[COMMAND\]/);
	assert.match(help, /Use `trailcam --profile/);
	assert.match(help, /trailcam agents unpack\s+- Export bundled subagents to ~\/\.omp\/agent\/agents/);
	assert.match(help, /OMP_PROFILE/);
	assert.match(help, /PI_CODING_AGENT_DIR/);
	assert.doesNotMatch(help, /(?:^|[\s`])omp(?=[\s`])/m);

	assert.match(cli(["stats", "--help"], 0).stdout, /\$ trailcam stats/);
	const skill = cli(["skill", "--help"], 0).stdout;
	assert.match(skill, /trailcam skill version minor/);
	assert.match(skill, /@alice\/pdf-tools/);

	const badArg = cli(["auth", "import"], 1).stderr;
	assert.match(badArg, /Missing credential file\. Usage: trailcam auth import/);
	assert.match(badArg, /Run `trailcam auth --help`/);

	assert.match(cli(["list"], 1).stderr, /Use `trailcam plugin list`/);
	assert.match(cli(["skill"], 0).stdout, /^Usage: trailcam skill/);
	assert.match(cli(["install"], 1).stderr, /^Usage: trailcam install/);
	assert.match(cli(["ssh", "remove"], 1).stdout, /Usage: trailcam ssh remove/);
	assert.match(cli(["setup"], 1).stderr, /trailcam setup requires an interactive TTY/);
	process.stdout.write("Trailcam branding smoke: 10 CLI invocations passed\n");
} finally {
	await fs.rm(home, { recursive: true, force: true });
}
