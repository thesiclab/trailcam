// SPDX-License-Identifier: MIT
// Adapted from Essence adapters/omp, relicensed MIT by its author.
// Copyright (c) 2026 Essence contributors.
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";

interface CommandOutput {
	code: number | null;
	stdout: string;
	stderr: string;
}

/** Keep the deadline active through pipe close, even when Bash exits before its children. */
export async function runHookCommand(
	command: string,
	input: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<CommandOutput> {
	const failed = { code: null, stdout: "", stderr: "" };
	if (signal?.aborted) return failed;
	let child: ChildProcessWithoutNullStreams;
	try {
		child = spawn("bash", ["--noprofile", "--norc", "-c", command], {
			cwd,
			env,
			detached: process.platform !== "win32",
		});
	} catch {
		return failed;
	}

	const done = Promise.withResolvers<CommandOutput>();
	let stdout = "";
	let stderr = "";
	function terminate(code: number | null) {
		try {
			if (process.platform === "win32") child.kill("SIGKILL");
			else if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
		} catch {
			// The process group may have already exited.
		}
		done.resolve({ ...failed, code });
		child.stdin.destroy();
		child.stdout.destroy();
		child.stderr.destroy();
	}
	const abort = () => terminate(null);
	const deadline = setTimeout(() => terminate(124), timeoutMs);
	signal?.addEventListener("abort", abort, { once: true });
	child.once("error", () => done.resolve(failed));
	child.once("close", code => done.resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() }));
	child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
		stdout += chunk;
	});
	child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
		stderr += chunk;
	});
	child.stdin.on("error", () => {}); // A command may exit without reading stdin.
	child.stdin.end(input);
	try {
		return await done.promise;
	} finally {
		clearTimeout(deadline);
		signal?.removeEventListener("abort", abort);
	}
}
