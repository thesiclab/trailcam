import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { TempDir } from "@thesiclab/trailcam-utils";
import { KittyTerminal, loadModuleSync } from "kitty-vt-wasm";

const launcher = resolve(import.meta.dir, "../../../../trailcam");
const wasm = loadModuleSync(Bun.resolveSync("kitty-vt-wasm/kitty-vt.wasm", import.meta.dir));
// Short enough to stay on one line of the chat pane.
const ENGINE_NOTICE = "no longer has the Hindsight";
const TOOL_NOTICE = "Skipped in --tools: recall, retain.";

test.skipIf(process.platform === "win32")(
	"an RPC start does not use up the removed memory engine notice; the screen shows it once",
	async () => {
		using tmp = TempDir.createSync("trailcam-removed-memory-");
		const home = tmp.path();
		const dir = join(home, ".trailcam", "agent");
		const models = [{ id: "local", name: "local", contextWindow: 65536, maxTokens: 1024 }];
		await Bun.write(
			join(dir, "models.yml"),
			JSON.stringify({
				providers: {
					loopback: { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", auth: "none", models },
				},
			}),
		);
		await Bun.write(
			join(dir, "config.yml"),
			JSON.stringify({
				memory: { backend: "hindsight" },
				modelRoles: { default: "loopback/local" },
				startup: { checkUpdate: false, setupWizard: false },
			}),
		);
		const env = {
			HOME: home,
			PATH: process.env.PATH,
			TERM: "xterm-256color",
			COLORTERM: "truecolor",
			PI_TUI_NATIVE: "0",
			OMP_TUI_NATIVE: "0",
			BUN_CONFIG_NO_INSTALL: "1",
			AWS_EC2_METADATA_DISABLED: "true",
			HTTP_PROXY: "http://127.0.0.1:9",
			HTTPS_PROXY: "http://127.0.0.1:9",
			NO_PROXY: "127.0.0.1,localhost",
		};
		const args = ["--offline", "--no-session", "--no-lsp", "--no-title", "--tools", "read,recall,retain"];

		// A host starts Trailcam in the background and hangs up.
		const rpc = Bun.spawn([launcher, "--mode", "rpc", ...args], {
			cwd: home,
			env,
			stdin: new Blob([]),
			stdout: "ignore",
			stderr: "pipe",
			timeout: 20_000,
		});
		expect(await new Response(rpc.stderr).text()).toContain(TOOL_NOTICE);
		expect(await rpc.exited).toBe(0);

		/** Starts the screen, waits for the notice that every one of these starts shows, and returns its text. */
		async function startScreen(): Promise<string> {
			using vt = KittyTerminal.createSync({ columns: 120, rows: 40, wasm });
			let changed = Promise.withResolvers<void>();
			await using terminal = new Bun.Terminal({
				cols: 120,
				rows: 40,
				data(_term, bytes) {
					vt.write(bytes);
					changed.resolve();
					changed = Promise.withResolvers<void>();
				},
			});
			const proc = Bun.spawn([launcher, ...args], { cwd: home, terminal, env, timeout: 20_000 });
			try {
				while (!vt.text().includes(TOOL_NOTICE)) {
					if (proc.exitCode !== null || proc.signalCode) throw Error(`CLI exited early:\n${vt.text()}`);
					await Promise.race([changed.promise, proc.exited]);
				}
				return vt.text();
			} finally {
				proc.kill();
				await proc.exited;
			}
		}
		// The engine notice comes before the tool notice, so a screen with the second one had its chance.
		expect(await startScreen()).toContain(ENGINE_NOTICE);
		expect(await startScreen()).not.toContain(ENGINE_NOTICE);
	},
	70_000,
);
