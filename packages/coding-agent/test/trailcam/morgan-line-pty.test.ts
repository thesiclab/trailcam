import { expect, test } from "bun:test";
import { dirname, join, resolve } from "node:path";
import { visibleWidth } from "@thesiclab/trailcam-tui/text/width";
import { TempDir } from "@thesiclab/trailcam-utils";
import { KittyTerminal, loadModuleSync } from "kitty-vt-wasm";
import { MORGAN_LINE_PREFIX } from "../../src/modes/interactive/morgan-line";

const launcher = resolve(import.meta.dir, "../../../../trailcam");

test.skipIf(process.platform !== "linux")(
	"dismisses a Morgan card by mouse without taking composer focus",
	async () => {
		using tmp = TempDir.createSync("morgan-line-pty-");
		const home = tmp.path();
		const dir = join(home, ".trailcam", "agent");
		const note = "Synthetic Morgan notice";
		const notice = join(home, "morgan-line", "notices", "1234567890abcdef.json");
		const session = join(home, "fixture.jsonl");
		const timestamp = new Date().toISOString();
		const models = [{ id: "morgan-test", name: "morgan-test", contextWindow: 65_536, maxTokens: 2048 }];
		await Promise.all([
			Bun.write(notice, JSON.stringify({ text: note, sender: "Morgan", timestamp, state: "delivered" })),
			Bun.write(
				session,
				[
					{ type: "session", version: 3, id: "morgan-test", cwd: home, timestamp },
					{
						type: "custom_message",
						id: "notice",
						parentId: null,
						timestamp,
						customType: "morgan-line",
						display: true,
						content: `${MORGAN_LINE_PREFIX}\n${notice}`,
					},
				]
					.map(entry => JSON.stringify(entry))
					.join("\n") + "\n",
			),
			Bun.write(
				join(dir, "models.yml"),
				JSON.stringify({
					providers: {
						loopback: { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", auth: "none", models },
					},
				}),
			),
			Bun.write(
				join(dir, "config.yml"),
				JSON.stringify({
					modelRoles: { default: "loopback/morgan-test" },
					composer: { predictions: false },
					display: { morganCardTimeoutSeconds: 0 },
					startup: { checkUpdate: false, setupWizard: false },
					tui: { mouse: true },
				}),
			),
		]);
		const wasm = loadModuleSync(Bun.resolveSync("kitty-vt-wasm/kitty-vt.wasm", import.meta.dir));
		using vt = KittyTerminal.createSync({ columns: 140, rows: 30, wasm });
		let changed = Promise.withResolvers<void>();
		await using terminal = new Bun.Terminal({
			cols: 140,
			rows: 30,
			data(_terminal, data) {
				vt.write(data);
				changed.resolve();
				changed = Promise.withResolvers<void>();
			},
		});
		const proc = Bun.spawn([launcher, "--resume", session, "--offline", "--no-title", "--no-lsp"], {
			cwd: home,
			terminal,
			timeout: 9000,
			env: {
				HOME: home,
				PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
				TERM: "xterm-256color",
				TRAILCAM_NO_ESSENCE: "1",
				OMP_TUI_NATIVE: "0",
				PI_TUI_NATIVE: "0",
			},
		});
		const screen = () => Array.from({ length: vt.rows }, (_, row) => vt.line(row));
		async function until(ok: () => boolean) {
			const timeout = Promise.withResolvers<"timeout">();
			const timer = setTimeout(() => timeout.resolve("timeout"), 3500);
			try {
				while (!ok()) {
					const result = await Promise.race([changed.promise, proc.exited, timeout.promise]);
					if (typeof result === "number" || result === "timeout") {
						throw new Error(`Morgan PTY state not reached (exit ${proc.exitCode}):\n${screen().join("\n")}`);
					}
				}
			} finally {
				clearTimeout(timer);
			}
		}
		try {
			const dismiss = "[ dismiss ]";
			const contains = (text: string) => screen().some(line => line.includes(text));
			await until(() => contains(note) && contains(dismiss));
			terminal.write("composer before");
			await until(() => contains("composer before"));
			const lines = screen();
			const row = lines.findIndex(line => line.includes(dismiss));
			const line = lines[row]!;
			const col = visibleWidth(line.slice(0, line.indexOf(dismiss))) + 1;
			terminal.write(`\x1b[<0;${col};${row + 1}M\x1b[<0;${col};${row + 1}m`);
			await until(() => !contains(dismiss));
			expect(contains(note)).toBe(false);
			terminal.write(" and after");
			await until(() => contains("composer before and after"));
		} finally {
			proc.kill();
			await proc.exited;
		}
	},
	10_000,
);
