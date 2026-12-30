import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@thesiclab/trailcam-utils";
import { KittyTerminal, loadModuleSync } from "kitty-vt-wasm";

const cli = path.join(import.meta.dir, "../../src/cli.ts");
const esc = "\x1b";
const enter = "\r";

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
					await see("Open Chats");
					terminal.write("\x1bOS");
				} else {
					await see("Open Chats");
					terminal.write("\x1bOS");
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
