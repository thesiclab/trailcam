import { expect, test } from "bun:test";
import { chmod, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { TempDir } from "@thesiclab/trailcam-utils";
import { KittyTerminal, loadModuleSync } from "kitty-vt-wasm";

const launcher = resolve(import.meta.dir, "../../../../trailcam");
const wasm = loadModuleSync(Bun.resolveSync("kitty-vt-wasm/kitty-vt.wasm", import.meta.dir));
const doors = { schema: 1, doors: [{ name: "tracker", service: "Track service", status: "missing credential" }] };
const templates = {
	schema: 1,
	templates: [
		{
			name: "tracker",
			title: "Track service",
			description: "Example tracker",
			fields: [
				{ key: "account", label: "Account label", example: "Example workspace", secret: false },
				{ key: "seal", label: "Seal name", example: "tracker-primary", secret: false },
				{ key: "credential", label: "PRIVATE KEY FIELD", example: null, secret: true },
			],
		},
	],
};

test.skipIf(process.platform !== "linux")(
	"/doors lists metadata, passes only non-secret form fields, and hands terminal input to Item 17",
	async () => {
		using tmp = TempDir.createSync("trailcam-doors-pty-");
		const home = tmp.path();
		const bin = join(home, ".local/bin");
		await mkdir(bin, { recursive: true });
		const cli = join(bin, "item17");
		const calls = join(home, "calls");
		const sample = "dummy-input-from-pty";
		await Bun.write(
			cli,
			`#!/bin/bash
set -eu
case "$1 $2" in
  'doors list') [[ $3 == --json ]]; printf '%s\\n' '${JSON.stringify(doors)}' ;;
  'doors templates') [[ $3 == --json ]]; printf '%s\\n' '${JSON.stringify(templates)}' ;;
  'doors add')
    printf '%s\\n' "$@" >> "$ITEM17_TEST_CALLS"
    [[ -t 0 && -t 1 && -t 2 ]]
    stty -echo </dev/tty
    printf 'Fixture hidden key prompt: ' >/dev/tty
    IFS= read -r answer </dev/tty
    stty echo </dev/tty
    printf '\\n' >/dev/tty
    [[ $answer == ${sample} ]] ;;
  'doors remove')
    [[ $3 == tracker && -t 0 && -t 1 && -t 2 ]]
    printf 'Confirm removal? [y/N] ' >/dev/tty
    IFS= read -r answer </dev/tty
    case $answer in y) ;; n) exit 3 ;; *) printf 'Fixture removal failed\\n' >&2; exit 1 ;; esac
    printf 'removed %s\\n' "$3" >> "$ITEM17_TEST_CALLS" ;;
  *) exit 2 ;;
esac
`,
		);
		await chmod(cli, 0o700);
		const state = join(home, ".local/state");
		await Bun.write(join(state, "trailcam/item17-declined"), "");
		const model = "doors-fixture";
		await Bun.write(
			join(home, ".trailcam/agent/models.yml"),
			JSON.stringify({
				providers: {
					loopback: {
						baseUrl: "http://127.0.0.1:9/v1",
						api: "openai-completions",
						auth: "none",
						models: [{ id: model, name: model, contextWindow: 65536, maxTokens: 1024 }],
					},
				},
			}),
		);
		await Bun.write(
			join(home, ".trailcam/agent/config.yml"),
			JSON.stringify({
				composer: { shape: "borderless" },
				modelRoles: { default: `loopback/${model}` },
				startup: { checkUpdate: false, setupWizard: false },
			}),
		);
		using vt = KittyTerminal.createSync({ columns: 126, rows: 38, wasm });
		let changed = Promise.withResolvers<void>();
		let output = "";
		const decoder = new TextDecoder();
		await using terminal = new Bun.Terminal({
			cols: 126,
			rows: 38,
			data(_tty, bytes) {
				vt.write(bytes);
				output += decoder.decode(bytes, { stream: true });
				changed.resolve();
				changed = Promise.withResolvers<void>();
			},
		});
		// Bun attaches PTY file descriptors; script also gives the child a controlling /dev/tty.
		const proc = Bun.spawn(
			[
				"script",
				"-qefc",
				'exec "$DOORS_TEST_LAUNCHER" --offline --no-session --no-lsp --no-title --prepaint=off',
				"/dev/null",
			],
			{
				cwd: home,
				terminal,
				timeout: 18_000,
				env: {
					HOME: home,
					XDG_STATE_HOME: state,
					SHELL: "/bin/sh",
					DOORS_TEST_LAUNCHER: launcher,
					PATH: process.env.PATH,
					TERM: "xterm-256color",
					COLORTERM: "truecolor",
					PI_TUI_NATIVE: "0",
					OMP_TUI_NATIVE: "0",
					TRAILCAM_NO_ESSENCE: "1",
					BUN_CONFIG_NO_INSTALL: "1",
					AWS_EC2_METADATA_DISABLED: "true",
					HTTP_PROXY: "http://127.0.0.1:9",
					HTTPS_PROXY: "http://127.0.0.1:9",
					ITEM17_TEST_CALLS: calls,
				},
			},
		);
		async function see(text: string, screen: () => string = () => vt.text()) {
			while (!screen().includes(text)) {
				if (proc.exitCode !== null || proc.signalCode) {
					throw new Error(`Missing ${text}:\n${vt.text()}\n${output.slice(-6000)}`);
				}
				await Promise.race([changed.promise, proc.exited]);
			}
		}
		try {
			await see("Open Chats");
			terminal.write("\x1bOS");
			terminal.write("/doors\r");
			await see("Add a door");
			await see("Track service · missing credential");
			terminal.write("\r");
			await see("Example tracker");
			terminal.write("\r");
			await see("Account label");
			await see("Seal name");
			expect(vt.text()).not.toContain("PRIVATE KEY FIELD");
			terminal.write("My workspace\t\t\r");
			await see("Fixture hidden key prompt:", () => output);
			terminal.write(`${sample}\r`);
			await see("Item 17 door tracker added.");
			expect(await Bun.file(calls).text()).toBe("doors\nadd\ntracker\n--set\naccount=My workspace\n");
			expect(output).not.toContain(sample);

			for (const [answer, result] of [
				["n", "removal cancelled"],
				["x", "could not remove the door (exit 1)"],
				["y", "tracker removed"],
			]) {
				const start = output.length;
				terminal.write("/doors\r");
				await see("Add a door");
				terminal.write("\x1b[B\r");
				await see("Confirm removal? [y/N]", () => output.slice(start));
				terminal.write(`${answer}\r`);
				if (answer === "x") {
					// The failure stays readable until Enter; only then does the TUI redraw.
					await see("Press Enter to return to Trailcam.", () => output.slice(start));
					expect(output.slice(start)).toContain("Fixture removal failed");
					terminal.write("\r");
				}
				await see(result);
				if (answer === "n") expect(await Bun.file(calls).text()).not.toContain("removed");
			}
			expect(await Bun.file(calls).text()).toEndWith("removed tracker\n");
		} finally {
			proc.kill();
			await proc.exited;
		}
	},
	20_000,
);
