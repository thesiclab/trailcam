import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Process, ProcessStatus, PtySession } from "@thesiclab/trailcam-natives";
import { TempDir } from "@thesiclab/trailcam-utils";
import { SessionManager } from "../src/session/session-manager";

const answer = "Saved answer for the restart regression";

async function createJournal(cwd: string): Promise<string> {
	const session = SessionManager.create(cwd, path.join(cwd, "sessions"));
	try {
		session.appendMessage({ role: "user", content: "Saved question", timestamp: 1 });
		session.appendMessage({
			role: "assistant",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			api: "anthropic-messages",
			content: [{ type: "text", text: answer }],
			stopReason: "stop",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
			timestamp: 2,
		});
		await session.ensureOnDisk();
		const file = session.getSessionFile();
		if (!file) throw new Error("Expected a persisted session");
		return file;
	} finally {
		await session.close();
	}
}

test("two terminal restarts reopen the journal without retaining either previous runtime", async () => {
	using dir = TempDir.createSync("omp-supervised-restart-");
	const cwd = dir.path();
	const file = await createJournal(cwd);
	const args = [
		path.join(import.meta.dir, "../src/cli.ts"),
		"--offline",
		"--no-tools",
		"--no-extensions",
		"--no-context-files",
		"--prepaint=off",
		`--resume=${file}`,
	];
	if (process.platform !== "win32") args.unshift(path.join(import.meta.dir, "fixtures/restart-supervisor.ts"));

	const pty = new PtySession();
	let output = "";
	let changed = Promise.withResolvers<void>();
	let settled = false;
	const done = pty
		.startArgv(
			{
				application: process.execPath,
				args,
				cwd,
				env: { TERM: "xterm-256color", PI_CODING_AGENT_DIR: path.join(cwd, "agent") },
				cols: 100,
				rows: 40,
				timeoutMs: 20_000,
			},
			(error, chunk) => {
				if (error) changed.reject(error);
				else {
					output += chunk;
					changed.resolve();
				}
			},
		)
		.finally(() => {
			settled = true;
			changed.resolve();
		});
	try {
		let previous: Process | undefined;
		for (const command of ["/restart", "/restart", "/quit"]) {
			if (previous) {
				// The old runtime may redraw the answer after receiving /restart.
				// Wait for it to exit rather than mistaking that output for the replacement.
				expect(await previous.waitForExit({ timeoutMs: 15_000 })).toBe(true);
				expect(previous.status()).toBe(ProcessStatus.Exited);
			}
			let children: Process[] = [];
			let renderedAnswer = false;
			while (!settled) {
				// Teardown disables bracketed paste; the replacement enables it before
				// its first frame. Ignore any delayed redraw from the old runtime.
				const stopped = previous ? output.indexOf("\x1b[?2004l") : -1;
				const started = previous && stopped >= 0 ? output.indexOf("\x1b[?2004h", stopped) : -1;
				renderedAnswer = previous ? started >= 0 && output.indexOf(answer, started) >= 0 : output.includes(answer);
				const launcher = Process.fromPid(pty.pid() ?? 0);
				children = launcher?.children().filter(child => child.status() === ProcessStatus.Running) ?? [];
				if (renderedAnswer && children.length > 0) break;
				await changed.promise;
				changed = Promise.withResolvers<void>();
			}
			if (!renderedAnswer) throw new Error(`Saved answer did not appear after restart: ${output.slice(-1200)}`);
			expect(children).toHaveLength(1);
			const runtime = children[0];
			if (previous) expect(runtime?.pid).not.toBe(previous.pid);
			previous = runtime;
			output = "";
			pty.write(`${command}\r`);
		}
		expect(await done).toMatchObject({ exitCode: 0, timedOut: false });
		expect(previous?.status()).toBe(ProcessStatus.Exited);
	} finally {
		if (!settled) pty.kill();
		await done;
	}
}, 25_000);

// macOS has no /proc.
test
	.skipIf(process.platform === "win32")
	.each(process.platform === "linux" ? ["/dev/fd/4", "/proc/self/fd/4"] : ["/dev/fd/4"])(
	"replacing the process keeps its pid, arguments, stdin, directory, IPC channel, exit code, launch environment and %s",
	async descriptor => {
		using dir = TempDir.createSync("omp-replace-process-");
		const cwd = await fs.realpath(dir.path());
		await Bun.write(path.join(cwd, ".env"), "FROM_PROJECT_ENV=1\n");
		const script = path.join(cwd, "replace.ts");
		await Bun.write(
			script,
			`import { replaceProcess } from ${JSON.stringify(path.join(import.meta.dir, "../src/cli/restart-supervisor.ts"))};
if (!process.execArgv.includes("--no-env-file")) replaceProcess(["--no-env-file", ...process.argv.slice(1)]);
process.send({
	pid: process.pid,
	args: process.argv.slice(2),
	stdin: await Bun.stdin.text(),
	cwd: process.cwd(),
	leaked: process.env.FROM_PROJECT_ENV,
	kept: process.env.KEPT,
	substituted: await Bun.file(process.argv.at(-1).slice(1)).text(),
});
process.disconnect();
process.exitCode = 7;
`,
		);
		await Bun.write(path.join(cwd, "input"), "from the descriptor");
		using input = await fs.open(path.join(cwd, "input")).then(handle => ({
			fd: handle.fd,
			[Symbol.dispose]: () => void handle.close(),
		}));
		let report: unknown;
		const args = ["a b", "", "é", "--", `@${descriptor}`];
		const child = Bun.spawn([process.execPath, script, ...args], {
			cwd,
			env: { PATH: process.env.PATH, KEPT: "yes" },
			// Bun closes descriptor 4 at the exec unless told otherwise; 3 stays open by itself.
			stdio: [new Blob(["typed input"]), "inherit", "inherit", "ignore", input.fd],
			ipc: message => void (report = message),
		});
		expect(await child.exited).toBe(7);
		expect(report).toEqual({
			pid: child.pid,
			args,
			stdin: "typed input",
			cwd,
			kept: "yes",
			substituted: "from the descriptor",
		});
	},
	20_000,
);
