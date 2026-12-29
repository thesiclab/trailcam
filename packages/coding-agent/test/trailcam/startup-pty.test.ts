import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { builtinThemes } from "@thesiclab/trailcam-tui/theme/loader";
import { TempDir } from "@thesiclab/trailcam-utils";
import { KittyTerminal, loadModuleSync } from "kitty-vt-wasm";

const launcher = resolve(import.meta.dir, "../../../../trailcam");
const wasm = loadModuleSync(Bun.resolveSync("kitty-vt-wasm/kitty-vt.wasm", import.meta.dir));

test.skipIf(process.platform === "win32").each([
	[120, 30],
	[52, 18],
])(
	"a clean session keeps the composer steady through the first input and tool at %ix%i",
	async (columns, rows) => {
		using tmp = TempDir.createSync("trailcam-startup-");
		const home = tmp.path();
		const dir = join(home, ".trailcam", "agent");
		// An existing profile's custom mark must survive the bundled extension's defaults.
		const custom = columns >= 96;
		if (custom) {
			await Bun.write(
				join(dir, "themes", "trail-mark.json"),
				JSON.stringify({
					...builtinThemes().dark,
					name: "Trail mark",
					symbols: { overrides: { "icon.omp": "Bootprint" } },
				}),
			);
		}
		const model = "local-observer";
		const models = [{ id: model, name: model, contextWindow: 65536, maxTokens: 1024 }];
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				if (request.method === "GET") return Response.json({ object: "list", data: models });
				started.resolve();
				await release.promise;
				const { messages } = (await request.json()) as { messages: { role: string; content: unknown }[] };
				const observed = messages.some(
					m => m.role === "tool" && JSON.stringify(m.content).includes("field sample"),
				);
				const delta = observed
					? { content: "Observation complete." }
					: {
							tool_calls: [
								{
									index: 0,
									id: "call_read",
									type: "function",
									function: {
										name: "read",
										arguments: JSON.stringify({ path: "track.txt", i: "Checking track" }),
									},
								},
							],
						};
				const chunk = {
					id: "reply",
					object: "chat.completion.chunk",
					model,
					choices: [{ index: 0, delta, finish_reason: observed ? "stop" : "tool_calls" }],
				};
				return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
					headers: { "Content-Type": "text/event-stream" },
				});
			},
		});
		await Bun.write(join(home, "track.txt"), "field sample\n");
		await Bun.write(
			join(dir, "models.yml"),
			JSON.stringify({
				providers: {
					loopback: { baseUrl: `${server.url.origin}/v1`, api: "openai-completions", auth: "none", models },
				},
			}),
		);
		await Bun.write(
			join(dir, "config.yml"),
			JSON.stringify({
				composer: { shape: "borderless" },
				...(custom && { theme: { dark: "trail-mark", light: "trail-mark" } }),
				modelRoles: { default: `loopback/${model}` },
				startup: { checkUpdate: false, setupWizard: false },
			}),
		);
		using vt = KittyTerminal.createSync({ columns, rows, wasm });
		let changed = Promise.withResolvers<void>();
		await using terminal = new Bun.Terminal({
			cols: columns,
			rows,
			data(_term, bytes) {
				vt.write(bytes);
				changed.resolve();
				changed = Promise.withResolvers<void>();
			},
		});
		const proc = Bun.spawn([launcher, "--offline", "--no-session", "--no-lsp", "--no-title", "--tools", "read"], {
			cwd: home,
			terminal,
			timeout: 12_000,
			env: {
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
			},
		});
		async function until(predicate: () => boolean) {
			while (!predicate()) {
				if (proc.exitCode !== null || proc.signalCode)
					throw Error(`CLI exited before expected frame:\n${vt.text()}`);
				await Promise.race([changed.promise, proc.exited]);
			}
		}
		const lineOf = (needle: string) => {
			for (let y = 0; y < rows; y++) if (vt.line(y).includes(needle)) return y;
			return -1;
		};
		try {
			// A clean launch shows the full start screen (the camera HUD's REC) and, when wide, the empty details pane.
			await until(() => lineOf("REC") >= 0 && lineOf("TRAILCAM") >= 0 && lineOf("❯") >= 0);
			const idle = lineOf("❯");
			expect(vt.isMainScreen).toBe(false);
			expect(lineOf("Tool details") >= 0).toBe(columns >= 96);
			expect(lineOf("Tool calls show here") >= 0).toBe(columns >= 96);
			expect(vt.cell(columns - 2, Math.floor(rows / 2))?.bg).toBeNull();
			terminal.write("first draft");
			await until(() => lineOf("first draft") >= 0);
			expect(lineOf("first draft")).toBe(idle);
			terminal.write("\r");
			await Promise.race([started.promise, proc.exited]);
			// The first message collapses the start screen to the stamp-row masthead.
			await until(() => lineOf("REC") < 0 && lineOf("TRAILCAM") >= 0);
			if (custom) expect(vt.line(lineOf("TRAILCAM"))).toContain("Bootprint");
			terminal.write("next draft");
			await until(() => lineOf("next draft") >= 0);
			expect(lineOf("next draft")).toBe(idle);
			release.resolve();
			await until(() => lineOf("Observation complete.") >= 0);
			expect(lineOf("❯")).toBe(idle);
			if (columns < 96) terminal.write("\x1b[17~"); // F6 to inspect the tool on narrow screens.
			await until(() => lineOf("field sample") >= 0);
			terminal.write("!");
			await until(() => lineOf("next draft!") >= 0);
			expect(lineOf("next draft")).toBe(idle);
		} finally {
			release.resolve();
			proc.kill();
			await proc.exited;
		}
	},
	16_000,
);
