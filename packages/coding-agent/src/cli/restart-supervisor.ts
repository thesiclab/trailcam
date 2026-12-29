import { dlopen, FFIType, ptr } from "bun:ffi";
import * as fs from "node:fs";
import type * as Postmortem from "@thesiclab/trailcam-utils/postmortem";
import { unsetEnv } from "@thesiclab/trailcam-utils/unset-env";
import { OSC_7577_TOKEN_ENV } from "../utils/program-resume-token";

// The child is started from the physical binary, but /restart must still follow
// a launcher path that has since been repointed to a new build.
const SUPERVISED_ARG = "__omp_supervised";
let launcherArgv0: string | undefined;

/**
 * Variables Bun sets so the child opens the supervisor's IPC pipe. Only this
 * process owns that channel: a program the bash tool starts would read them,
 * open the inherited pipe, and report `process.connected`.
 */
const IPC_CHANNEL_ENV = ["NODE_CHANNEL_FD", "NODE_CHANNEL_SERIALIZATION_MODE"] as const;

interface Launch {
	cmd: string[];
	cwd?: string;
	env: NodeJS.ProcessEnv;
}

interface Restart extends Launch {
	type: "restart";
}

/**
 * Attach the CLI to its supervisor, remove the private argv suffix before
 * parsing, and drop the IPC channel variables so no child inherits them.
 */
export function attachRestartSupervisor(): boolean {
	const index = process.argv.length - 2;
	if (!process.connected || index < 2 || process.argv[index] !== SUPERVISED_ARG) return false;
	const launcher = process.argv[index + 1];
	process.argv.length = index;
	launcherArgv0 = launcher;
	process.once("disconnect", () => {
		const postmortem: typeof Postmortem = require("@thesiclab/trailcam-utils/postmortem.js");
		void postmortem.quit(1);
	});
	process.channel?.unref();
	unsetEnv(IPC_CHANNEL_ENV);
	return true;
}

/** Original invocation name, even when the interactive CLI is a supervised child. */
export function restartLauncherArgv0(): string {
	return launcherArgv0 ?? process.argv0;
}

/** Hand the resume command to the supervisor before the interactive runtime exits. */
export function requestSupervisedRestart(cmd: string[], resumeToken: string | undefined): Promise<void> | undefined {
	if (launcherArgv0 === undefined) return undefined;
	if (!process.send || !process.connected) throw new Error("Restart launcher disconnected");
	const env = { ...process.env };
	if (resumeToken) env[OSC_7577_TOKEN_ENV] = resumeToken;
	const request: Restart = { type: "restart", cmd, cwd: process.cwd(), env };
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	process.send(request, error => (error ? reject(error) : resolve()));
	return promise;
}

/** Own the terminal command's lifetime without loading the interactive runtime. */
export async function superviseRestarts(cmd: string[], resumeToken: string | undefined): Promise<number> {
	const launcher = process.argv0;
	const env = { ...process.env };
	if (resumeToken) env[OSC_7577_TOKEN_ENV] = resumeToken;
	let launch: Launch = { cmd, env };
	for (;;) {
		let replacement: Restart | undefined;
		const closed = Promise.withResolvers<void>();
		const child = Bun.spawn([...launch.cmd, SUPERVISED_ARG, launcher], {
			cwd: launch.cwd,
			env: launch.env,
			stdin: "inherit",
			stdout: "inherit",
			stderr: "inherit",
			ipc(message: Restart) {
				if (message?.type === "restart") replacement = message;
			},
			onDisconnect: () => closed.resolve(),
		});
		const status = await child.exited;
		// Bun may report process exit before delivering the last IPC message.
		await closed.promise;
		if (status !== 0 || !replacement) return status;
		launch = replacement;
	}
}

/**
 * Bun's flags to hand the process that takes over: all but `--cwd`. Bun already applied it to this
 * process and the next one inherits the result, so a relative `--cwd` passed on would be resolved a
 * second time from inside it (`bun --cwd=packages/coding-agent` → ENOENT). Other path-valued
 * flags (`--preload`, `--env-file`) still pass through as given.
 */
export function runtimeFlagsForRespawn(execArgv: readonly string[]): string[] {
	const flags: string[] = [];
	for (let i = 0; i < execArgv.length; i++) {
		const flag = execArgv[i]!;
		if (flag === "--cwd") i++;
		else if (!flag.startsWith("--cwd=")) flags.push(flag);
	}
	return flags;
}

const EXEC_SYMBOLS = {
	dup: { args: [FFIType.i32], returns: FFIType.i32 },
	dup2: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
	execv: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
	getenv: { args: [FFIType.ptr], returns: FFIType.cstring },
} as const;

function openLibc() {
	if (process.platform === "darwin") return dlopen("libSystem.B.dylib", EXEC_SYMBOLS).symbols;
	try {
		return dlopen("libc.so.6", EXEC_SYMBOLS).symbols;
	} catch {
		return dlopen("libc.so", EXEC_SYMBOLS).symbols; // musl
	}
}

/**
 * Run Bun with `args` in place of this process (POSIX), keeping its pid, stdio, working directory and
 * IPC channel. For the entry's first statements only: nothing is cleaned up. Unlike `execReplace` this
 * needs no native addon, and libc passes on the environment as launched, without the values Bun loaded
 * from a project's `.env`.
 */
export function replaceProcess(args: string[]): never {
	const libc = openLibc();
	// Bun marks inherited descriptors close-on-exec; `dup2` clears that for the IPC channel, whose
	// variable Bun hides from `process.env`, and for the ones `<(command)` arguments name.
	const channel = libc.getenv(ptr(Buffer.from("NODE_CHANNEL_FD\0")));
	const inherited = Array.from(args.join("\n").matchAll(/\/(?:dev|proc\/self)\/fd\/(\d+)/g), match => match[1]);
	if (channel) inherited.push(channel.toString());
	for (const digits of inherited) {
		const fd = Number(digits);
		const copy = libc.dup(fd);
		if (copy < 0) continue;
		libc.dup2(copy, fd);
		fs.closeSync(copy);
	}
	const argv = [process.execPath, ...args].map(arg => Buffer.from(`${arg}\0`));
	const pointers = BigUint64Array.from([...argv.map(arg => BigInt(ptr(arg))), 0n]);
	libc.execv(ptr(argv[0]!), ptr(pointers));
	throw new Error(`Could not restart ${process.execPath} with ${args[0]}`);
}
