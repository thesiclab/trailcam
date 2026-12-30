import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@thesiclab/trailcam-utils";
import { KittyTerminal, loadModuleSync } from "kitty-vt-wasm";

const launcher = path.resolve(import.meta.dir, "../../../../trailcam");
const wasm = loadModuleSync(Bun.resolveSync("kitty-vt-wasm/kitty-vt.wasm", import.meta.dir));

const answer = `echo '{"schema":1,"installed":true,"components":{"gate":true}}'`;
const waits = 'while [ ! -e "$HOME/go" ]; do sleep 0.05; done';

for (const [name, script, shown] of [
	["is slow", `${waits}\n${answer}`, /Item 17 +\S+ installed, not connected/],
	["exits with code 2", `${waits}\nexit 2`, /Item 17 +\S+ unknown/],
	// Its child keeps the output open after the command itself is killed.
	["hangs", "sleep 12", /Item 17 +\S+ unknown/],
] as const)
	test.skipIf(process.platform !== "linux")(
		`/item17 lets you type while item17 status runs and says what is known when it ${name}`,
		async () => {
			using temp = TempDir.createSync("item17-check-");
			const home = temp.path();
			const cli = path.join(home, ".local/bin/item17");
			await Bun.write(cli, `#!/bin/sh\n${script}\n`);
			await fs.chmod(cli, 0o700);
			await Bun.write(path.join(home, ".local/state/trailcam/item17-declined"), "");
			await Bun.write(
				path.join(home, ".trailcam/agent/config.yml"),
				JSON.stringify({ mcp: { shared: false }, startup: { checkUpdate: false, setupWizard: false } }),
			);
			using vt = KittyTerminal.createSync({ columns: 100, rows: 30, wasm });
			let changed = Promise.withResolvers<void>();
			await using tty = new Bun.Terminal({
				cols: 100,
				rows: 30,
				data(_term, bytes) {
					vt.write(bytes);
					changed.resolve();
					changed = Promise.withResolvers<void>();
				},
			});
			const proc = Bun.spawn([launcher, "--offline", "--no-session", "--no-title", "--no-lsp"], {
				cwd: home,
				env: {
					HOME: home,
					PATH: process.env.PATH,
					TERM: "xterm-256color",
					COLORTERM: "truecolor",
					OMP_TUI_NATIVE: "0",
					PI_TUI_NATIVE: "0",
					BUN_CONFIG_NO_INSTALL: "1",
					TRAILCAM_NO_ESSENCE: "1",
					HTTP_PROXY: "http://127.0.0.1:9",
					HTTPS_PROXY: "http://127.0.0.1:9",
					AWS_EC2_METADATA_DISABLED: "true",
				},
				terminal: tty,
				timeout: 25_000,
			});
			async function see(wanted: RegExp) {
				while (!wanted.test(vt.text())) {
					if (proc.exitCode !== null || proc.signalCode) throw new Error(`Exited before ${wanted}:\n${vt.text()}`);
					await Promise.race([changed.promise, proc.exited]);
				}
			}
			try {
				await see(/Open Chats/);
				tty.write("\r");
				tty.write("/item17\r");
				await see(/Item 17 +\S+ checking/);
				tty.write("still typing");
				await see(/still typing/);
				// The command has not answered yet: the text arrived while it was running.
				expect(vt.text()).toMatch(/Item 17 +\S+ checking/);
				await Bun.write(path.join(home, "go"), "");
				await see(shown);
				expect(vt.text()).not.toMatch(/not found|not installed|trailcam item17 install/);
				expect(vt.text()).toContain("still typing");
			} finally {
				proc.kill();
				await proc.exited;
			}
		},
		30_000,
	);
