import { expect, test } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { KittyTerminal, loadModuleSync } from "kitty-vt-wasm";
import { type Call, launcher, scriptedHome, session, spawn } from "../../helpers/scripted-home";

const wasm = loadModuleSync(Bun.resolveSync("kitty-vt-wasm/kitty-vt.wasm", import.meta.dir));
const hooks = "trailcam:\n  protected-files:\n    files: [mine.txt]\n";
const append = (text: string): Call => [
	"bash",
	{ command: `echo ${text} >> ~/.trailcam/agent/mine.txt`, i: "Writing" },
];

/** A home where mine.txt is listed, and the list is approved. */
async function protectedHome(tmp: TempDir, script: Record<string, Call[][]>) {
	const run = await scriptedHome(tmp, script, hooks);
	const file = path.join(path.dirname(run.hooksFile), "mine.txt");
	await Bun.write(file, "first\n");
	const trust = Bun.spawn([launcher, "trust", run.hooksFile], {
		cwd: run.cwd,
		env: run.env,
		stdin: Buffer.from("y\n"),
		stdout: "ignore",
		stderr: "ignore",
		timeout: 30_000,
	});
	expect(await trust.exited).toBe(0);
	return { ...run, file };
}

test.skipIf(process.platform === "win32")(
	"without a person at the terminal the main session and a started agent are refused",
	async () => {
		using tmp = TempDir.createSync("trailcam-protected-session-");
		const run = await protectedHome(tmp, { main: [[append("main")], [spawn]], child: [[append("child")]] });
		using _server = run.server;
		const child = Bun.spawn([launcher, ...session, "-p", "ROLE-main"], {
			cwd: run.cwd,
			env: run.env,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			timeout: 90_000,
		});
		const [out, err, status] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
		expect(status, `${out}\n${err}`).toBe(0);
		for (const who of ["main", "child"]) expect(run.seen[who], who).toContain("Blocked: the person protects");
		expect(await Bun.file(run.file).text()).toBe("first\n");
	},
	120_000,
);

test.skipIf(process.platform === "win32")(
	"a started agent's change asks on the main screen, and yes lets that one change through",
	async () => {
		using tmp = TempDir.createSync("trailcam-protected-pty-");
		const run = await protectedHome(tmp, { main: [[spawn]], child: [[append("one")], [append("two")]] });
		using _server = run.server;
		using vt = KittyTerminal.createSync({ columns: 140, rows: 40, wasm });
		const screen = () => Array.from({ length: vt.rows }, (_, row) => vt.line(row).trimEnd()).join("\n");
		let changed = Promise.withResolvers<void>();
		await using terminal = new Bun.Terminal({
			cols: 140,
			rows: 40,
			data(_term, bytes) {
				vt.write(bytes);
				changed.resolve();
				changed = Promise.withResolvers<void>();
			},
		});
		const proc = Bun.spawn([launcher, ...session], { cwd: run.cwd, env: run.env, terminal, timeout: 60_000 });
		// The spawn timeout ends a stuck run; the wait then reports the screen it stopped on.
		async function until(ok: () => boolean, what: string) {
			while (!ok()) {
				if (proc.exitCode !== null || proc.signalCode) throw new Error(`Missing ${what}:\n${screen()}`);
				await Promise.race([changed.promise, proc.exited]);
			}
		}
		const asks = (text: string) =>
			screen().includes("wants to change a file you protect") && screen().includes(`echo ${text}`);
		try {
			await until(() => screen().includes("❯"), "the composer");
			terminal.write("ROLE-main\r");
			await until(() => asks("one") && screen().includes("Allow this one change"), "the first question");
			terminal.write("\x1b[B");
			await until(() => /❯[^\n]*Allow this one change/.test(screen()), "the second choice");
			terminal.write("\r");
			await until(() => asks("two"), "the second question");
			expect(await Bun.file(run.file).text()).toBe("first\none\n");
			// Enter alone is No.
			terminal.write("\r");
			await until(() => run.seen.child.includes("Blocked: the person protects"), "the refusal");
			expect(await Bun.file(run.file).text()).toBe("first\none\n");
		} finally {
			proc.kill();
			await proc.exited;
		}
	},
	90_000,
);
