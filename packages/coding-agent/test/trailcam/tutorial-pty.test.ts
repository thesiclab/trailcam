import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@thesiclab/trailcam-utils";
import { KittyTerminal, loadModuleSync } from "kitty-vt-wasm";

const fixture = path.join(import.meta.dir, "../fixtures/tutorial-session.ts");
const cli = path.join(import.meta.dir, "../../src/cli.ts");
const f2 = "\x1bOQ";
const f4 = "\x1bOS";
const f6 = "\x1b[17~";
const esc = "\x1b";
const enter = "\r";
const stages = [
	"Mabus here",
	"Track count ran locally",
	"Guard check",
	"Practice approval",
	"Practice checkmark added",
	"Memory is optional",
	"Back to the trail",
];
const advance = [f4, enter, enter, "a", enter, enter];
const skipTargets = [2, 2, 5, 5, 5, 6];

test.skipIf(process.platform !== "linux")(
	"CLI offers the tour once after setup and replays it from slash completion",
	async () => {
		using tmp = TempDir.createSync("tutorial-cli-");
		const cwd = tmp.join("project");
		await fs.mkdir(cwd);
		const wasm = loadModuleSync(Bun.resolveSync("kitty-vt-wasm/kitty-vt.wasm", import.meta.dir));
		async function launch(first: boolean) {
			const vt = KittyTerminal.createSync({ columns: 132, rows: 36, wasm, onEvent: () => {} });
			let frame = Promise.withResolvers<void>();
			await using terminal = new Bun.Terminal({
				cols: 132,
				rows: 36,
				data: (_pty, bytes) => {
					vt.write(bytes);
					frame.resolve();
					frame = Promise.withResolvers<void>();
				},
			});
			const proc = Bun.spawn([process.execPath, "--no-env-file", cli, "--offline"], {
				cwd,
				terminal,
				timeout: 12_000,
				env: {
					HOME: tmp.path(),
					PATH: Bun.env.PATH,
					TERM: "xterm-256color",
					OMP_TUI_NATIVE: "0",
					PI_TUI_NATIVE: "0",
					TRAILCAM_NO_ESSENCE: "1",
				},
			});
			const screen = () => vt.text();
			async function see(text: string, shown = true) {
				while (screen().includes(text) !== shown) {
					if ((await Promise.race([frame.promise, proc.exited])) !== undefined)
						throw new Error(`CLI exited waiting for ${text}:\n${screen()}`);
				}
			}
			try {
				if (first) {
					await see("Setup step 1 of");
					for (let step = 1; ; step++) {
						const count = Number(new RegExp(`Setup step ${step} of (\\d+)`).exec(screen())?.[1]);
						expect(count).toBeGreaterThanOrEqual(step);
						expect(screen()).not.toContain("Skip Tour");
						terminal.write(esc);
						if (step === count) break;
						await see(`Setup step ${step + 1} of`);
					}
					await see("Mabus here");
					terminal.write(esc);
					await see("Skip Tour", false);
				} else {
					await see("No default model selected");
					terminal.write("/tuto");
					await see("Replay the Trailcam tour");
					terminal.write(enter);
					await see("Mabus here");
					terminal.write(esc);
					await see("Skip Tour", false);
				}
				terminal.write("/quit");
				await see("/quit");
				terminal.write(enter);
				expect(await proc.exited).toBe(0);
			} finally {
				proc.kill();
				await proc.exited;
				vt.dispose();
			}
		}
		await launch(true);
		await launch(false);
		expect(await fs.readdir(cwd)).toEqual([]);
	},
	22_000,
);

test.skipIf(process.platform !== "linux")(
	"the local tour is replayable, skippable and leaves chat and files alone",
	async () => {
		using tmp = TempDir.createSync("tutorial-pty-");
		const wasm = loadModuleSync(Bun.resolveSync("kitty-vt-wasm/kitty-vt.wasm", import.meta.dir));
		const vt = KittyTerminal.createSync({ columns: 120, rows: 26, wasm, onEvent: () => {} });
		const replies: unknown[] = [];
		let changed = Promise.withResolvers<void>();
		const notify = () => {
			changed.resolve();
			changed = Promise.withResolvers<void>();
		};
		await using terminal = new Bun.Terminal({
			cols: 120,
			rows: 26,
			data: (_pty, bytes) => {
				vt.write(bytes);
				notify();
			},
		});
		const proc = Bun.spawn([process.execPath, "--no-env-file", fixture], {
			terminal,
			cwd: tmp.path(),
			ipc: reply => {
				replies.push(reply);
				notify();
			},
			env: {
				HOME: tmp.path(),
				PATH: Bun.env.PATH,
				TERM: "xterm-256color",
				PI_BUNDLED: "true",
				OMP_TUI_NATIVE: "0",
				PI_TUI_NATIVE: "0",
				TRAILCAM_NO_ESSENCE: "1",
				PI_NO_TITLE: "1",
			},
		});
		const screen = () => Array.from({ length: vt.rows }, (_, row) => vt.line(row).trimEnd()).join("\n");
		const has = (text: string) => screen().includes(text);
		async function until(ok: () => boolean) {
			const expired = Promise.withResolvers<void>();
			// Drive the child from PTY/IPC events; a real deadline only bounds a stuck child.
			const timer = setTimeout(expired.resolve, 5000);
			const deadline = Date.now() + 5000;
			try {
				while (!ok()) {
					if (proc.exitCode !== null || Date.now() >= deadline)
						throw new Error(`PTY state not reached:\n${screen()}`);
					await Promise.race([changed.promise, proc.exited, expired.promise]);
				}
			} finally {
				clearTimeout(timer);
			}
		}
		async function ask(command: string): Promise<unknown> {
			proc.send(command);
			await until(() => replies.length > 0);
			return replies.shift();
		}
		async function replay(target = 0) {
			proc.send("replay");
			await until(() => has(stages[0]!));
			for (let i = 0; i < target; i++) {
				terminal.write(advance[i]!);
				await until(() => has(stages[i + 1]!));
			}
		}
		async function chat() {
			await until(() => has("existing draft") && !has("Skip Tour"));
			expect(has("tracks match")).toBe(false);
		}
		try {
			await until(() => replies.length > 0 && has("existing draft"));
			expect(replies.shift()).toBe("ready");
			expect(await ask("auto")).toBe(false);
			expect(await ask("busy")).toBe(false);
			expect(await ask("auto-empty")).toBe(true);
			await until(() => has(stages[0]!));
			terminal.write(esc);
			await until(() => !has("Skip Tour"));
			proc.send("restore-draft");
			await chat();
			const currentFiles = () =>
				Array.fromAsync(new Bun.Glob("**/*").scan({ cwd: tmp.path(), dot: true })).then(files =>
					files.filter(file => !file.startsWith(".trailcam/")),
				);
			const before = (await currentFiles()).sort();

			await replay();
			terminal.write("twig fox");
			await until(() => has("twig fox"));
			terminal.write(enter);
			await until(() => has("twig fox: 2 of 6 tracks match"));
			terminal.write(f6);
			await until(() => !has("tracks match"));
			terminal.write(f6);
			await until(() => has("twig fox: 2 of 6 tracks match"));
			vt.resize(52, 18);
			terminal.resize(52, 18);
			process.kill(proc.pid, "SIGWINCH");
			await until(() => has(stages[1]!) && !has("tracks match"));
			terminal.write(f6);
			await until(() => has("twig fox: 2 of 6 tracks match"));
			expect(has("Skip Tour")).toBe(true);
			terminal.write(esc);
			await chat();

			for (let stage = 0; stage < stages.length; stage++) {
				await replay(stage);
				expect(has("Skip Tour")).toBe(true);
				if (stage < skipTargets.length) {
					expect(has("Skip Chapter")).toBe(true);
					terminal.write(f2);
					await until(() => has(stages[skipTargets[stage]!]!));
					terminal.write(esc);
					await chat();
					await replay(stage);
				}
				terminal.write(esc);
				await chat();
			}

			await replay(3);
			expect(has("Blocked in practice (config protection on).")).toBe(true);
			terminal.write("c");
			await until(() => has("Practice cancelled. Nothing saved."));
			terminal.write(enter);
			await until(() => has(stages[5]!));
			terminal.write(enter);
			await until(() => has(stages[6]!));
			terminal.write(enter);
			await chat();
			expect(await ask("state")).toEqual({
				draft: "existing draft",
				chatFocused: true,
				entriesAdded: 0,
				blocksAdded: 0,
			});
			expect((await currentFiles()).sort()).toEqual(before);
			await expect(fs.stat(tmp.join("tsconfig.json"))).rejects.toMatchObject({ code: "ENOENT" });
			proc.send("stop");
			expect(await proc.exited).toBe(0);
		} finally {
			proc.kill();
			await proc.exited;
			vt.dispose();
		}
	},
	30_000,
);
