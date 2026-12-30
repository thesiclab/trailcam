import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KittyTerminal, loadModuleSync } from "kitty-vt-wasm";

// A source checkout deliberately cannot resolve a companion. Run against an installed pair whose Essence has
// sectionRead v1 (3.11.0 or later): TRAILCAM_TEST_NATIVE_CLI=<prefix>/node_modules/@thesiclab/trailcam/dist/cli.js
const cli = process.env.TRAILCAM_TEST_NATIVE_CLI;
const wasm = loadModuleSync(Bun.resolveSync("kitty-vt-wasm/kitty-vt.wasm", import.meta.dir));

test.skipIf(!cli || process.platform === "win32")(
	"a memory search opens a match's section, then the whole file from there",
	async () => {
		const scratch = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "trailcam-section-")));
		const home = join(scratch, "home"),
			cwd = join(scratch, "project");
		await fs.mkdir(home, { mode: 0o700 });
		await fs.mkdir(cwd);
		const model = "chat";
		const models = [{ id: model, name: model, contextWindow: 65536, maxTokens: 2048, reasoning: false }];
		// No chat happens here; the model only has to exist for Essence to turn on.
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => Response.json({ object: "list", data: models }),
		});
		await Bun.write(
			join(home, ".trailcam/agent/models.yml"),
			JSON.stringify({
				providers: {
					anthropic: { baseUrl: server.url.origin, api: "anthropic-messages", type: "vllm", auth: "none", models },
				},
			}),
		);
		await Bun.write(
			join(home, ".trailcam/agent/config.yml"),
			JSON.stringify({ startup: { setupWizard: false, checkUpdate: false } }),
		);
		using vt = KittyTerminal.createSync({ columns: 116, rows: 38, wasm });
		let change = Promise.withResolvers<void>();
		await using terminal = new Bun.Terminal({
			cols: 116,
			rows: 38,
			data(_, bytes) {
				vt.write(bytes);
				change.resolve();
				change = Promise.withResolvers<void>();
			},
		});
		const proc = Bun.spawn(
			[process.execPath, cli!, "--offline", "--no-lsp", "--no-title", "--model", `anthropic/${model}`],
			{
				cwd,
				terminal,
				timeout: 40000,
				env: {
					HOME: home,
					PATH: process.env.PATH,
					TERM: "xterm-256color",
					NO_PROXY: "127.0.0.1,localhost",
					BUN_CONFIG_NO_INSTALL: "1",
					PI_TUI_NATIVE: "0",
					OMP_TUI_NATIVE: "0",
					XDG_CACHE_HOME: join(home, "cache"),
					XDG_DATA_HOME: join(home, "data"),
					XDG_CONFIG_HOME: join(home, "config"),
					XDG_STATE_HOME: join(home, "state"),
					HTTP_PROXY: "http://127.0.0.1:9",
					HTTPS_PROXY: "http://127.0.0.1:9",
					AWS_EC2_METADATA_DISABLED: "true",
				},
			},
		);
		const screen = () => vt.text();
		async function see(text: string, visible = true, ms = 8000) {
			const timeout = Promise.withResolvers<void>();
			const timer = setTimeout(() => timeout.reject(Error(`Missing ${text}:\n${screen()}`)), ms);
			try {
				while (screen().includes(text) !== visible) {
					if (proc.exitCode !== null || proc.signalCode) throw Error(`Exited waiting for ${text}:\n${screen()}`);
					await Promise.race([change.promise, proc.exited, timeout.promise]);
				}
			} finally {
				clearTimeout(timer);
			}
		}
		async function capture(name: string) {
			if (process.env.TRAILCAM_TEST_SCREEN_DIR)
				await Bun.write(join(process.env.TRAILCAM_TEST_SCREEN_DIR, `${name}.txt`), screen());
		}
		try {
			await see("Essence is on.", true, 20000);
			terminal.write("\r");
			await see("Essence is on.", false);
			// Then it asks once which model picks the memory page; filter the list down to "Off".
			await see("Which model picks the memory page");
			terminal.write("word ranking");
			await see("❯ Off: word ranking alone");
			terminal.write("\r");
			await see("Which model picks the memory page", false);
			await see("Open Chats");
			terminal.write("\x1bOS"); // F4: commands belong to Chat.
			const store = join(home, ".trailcam-essence/default/essence-store");
			await fs.writeFile(
				join(store, "landscapes/orchard.md"),
				"# Orchard\nTriggers: apple\n\n## Now\nThe deadline is Friday.\n\n### Detail\nBoxed by noon.\n\n## Later\nUnrelated later note.\n",
				{ mode: 0o600 },
			);
			terminal.write("/essence search");
			await see("/essence search");
			terminal.write("\r");
			await see("Search memory • a word or phrase");
			terminal.write("deadline\r");
			await see("landscapes/orchard.md § Now");
			await see("o open a section");
			await capture("section-search");
			terminal.write("o");
			await see("Essence • Open a section");
			await capture("section-pick");
			terminal.write("\r");
			// The section runs to the next heading of its level: its subsection is in, the next section is not.
			await see("landscape:orchard § Now · line 4");
			await see("The deadline is Friday.");
			await see("Boxed by noon.");
			expect(screen()).not.toContain("Unrelated later note.");
			await see("f whole file");
			await capture("section-open");
			terminal.write("f");
			await see("landscape:orchard · page 1");
			await see("Unrelated later note.");
			await see("The deadline is Friday.");
			await capture("section-whole-file");
		} finally {
			proc.kill();
			await proc.exited;
			await fs.rm(scratch, { recursive: true, force: true });
		}
	},
	60000,
);
