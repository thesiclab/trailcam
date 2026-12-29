/**
 * Trailcam's process for `bun-options.test.ts`, started in a project the way the launcher or the npm bin starts it.
 * Prints what a `bun show.ts` in that project reports from each kind of command. With `restart` or `supervised`
 * it first restarts itself, as `/restart` does on POSIX and on Windows.
 */
import "../../src/trailcam/launch-bun-options";
import * as path from "node:path";
import { execReplace } from "@thesiclab/trailcam-natives";
import { ptree } from "@thesiclab/trailcam-utils";
import { declareWorkerHostEntry, isWorkerHostSelector } from "@thesiclab/trailcam-utils/worker-host";
import { runCli } from "../../src/cli";
import { attachRestartSupervisor, requestSupervisedRestart, superviseRestarts } from "../../src/cli/restart-supervisor";
import { resolveRestartCmd } from "../../src/subprocess/worker-client";

async function probe(): Promise<void> {
	const { getLaunchShellEnv } = await import("@thesiclab/trailcam-utils/env");
	const { Settings } = await import("../../src/config/settings");
	const { executeBash } = await import("../../src/exec/bash-executor");
	const { shellProcessCommand } = await import("../../src/exec/shell-process");
	const { executeJs } = await import("../../src/eval/js/executor");
	const { disposeAllVmContexts } = await import("../../src/eval/js/context-manager");
	const { buildServerSpec } = await import("../../src/mcp/client");
	const { workerEnvFromParent } = await import("../../src/subprocess/worker-client");

	const cwd = process.cwd();
	const settings = await Settings.init({ cwd });
	const show = [process.execPath, "show.ts"];
	const command = `'${process.execPath}' show.ts`;
	// Trailcam reads the project's `.env` into its own environment. Without that copy, only Bun can load it.
	const run = async (cmd: string[], env: Record<string, string | undefined>) =>
		(
			await new Response(
				Bun.spawn(cmd, { cwd, env: { ...env, FROM_DOTENV: undefined }, stdout: "pipe", stderr: "inherit" }).stdout,
			).text()
		).trim();

	const bash = (await executeBash(command, { cwd })).output.trim();
	const launcher = path.resolve(import.meta.dir, "../../../../trailcam");
	const nested = (await executeBash(`'${launcher}' bash -c "${command}"`, { cwd })).output.trim();
	const runCell = async (code: string) => {
		const result = await executeJs(code, {
			cwd,
			sessionId: "bun-options",
			session: { cwd, hasUI: false, getSessionFile: () => null, getSessionSpawns: () => null, settings },
		});
		return result.output.trim();
	};
	const cell = await runCell(
		`const out = Bun.spawnSync(${JSON.stringify(show)}, { cwd: ${JSON.stringify(cwd)} }); console.log(out.stdout.toString().trim());`,
	);
	const forked = await runCell(
		`const { fork } = await import("node:child_process");
const child = fork(${JSON.stringify(path.join(cwd, "show.ts"))}, [], { cwd: ${JSON.stringify(cwd)}, silent: true });
let text = "";
child.stdout.on("data", chunk => { text += chunk; });
await new Promise(resolve => child.on("close", resolve));
console.log(text.trim());`,
	);
	await disposeAllVmContexts();
	const service = shellProcessCommand({ command });
	const mcp = buildServerSpec({ command: "server" }, cwd);
	if (mcp.transport !== "stdio") throw new Error("expected a stdio server");
	const hookEnv = getLaunchShellEnv();
	if (!hookEnv) throw new Error("no launch environment");

	const report = {
		bash,
		eval: cell,
		fork: forked,
		nested,
		subreaper: (await ptree.exec(show, { cwd, subreaper: true })).stdout.trim(),
		service: await run([service.application, ...service.args], settings.getShellConfig().env),
		mcp: await run(show, mcp.spawnEnv),
		hook: await run(show, hookEnv),
		worker: await run(show, workerEnvFromParent()),
	};
	process.stdout.write(`${JSON.stringify(report)}\n`);
	process.exit(0);
}

const mode = process.argv[2];
if (isWorkerHostSelector(mode)) {
	await runCli(process.argv.slice(2));
} else {
	declareWorkerHostEntry();
	const restarted = [...resolveRestartCmd(), "restarted"];
	if (mode === "restart") {
		const env = Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined);
		execReplace(restarted[0]!, restarted, Object.fromEntries(env), []);
	} else if (mode === "supervised") {
		process.exit(await superviseRestarts([...resolveRestartCmd(), "first"], undefined));
	} else if (mode === "first") {
		if (!attachRestartSupervisor()) throw new Error("no restart supervisor");
		await requestSupervisedRestart(restarted, undefined);
		process.exit(0);
	} else {
		await probe();
	}
}
