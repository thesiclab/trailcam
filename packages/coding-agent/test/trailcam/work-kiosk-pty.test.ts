import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { TempDir } from "@thesiclab/trailcam-utils";
import { KittyTerminal, loadModuleSync } from "kitty-vt-wasm";

const launcher = resolve(import.meta.dir, "../../../../trailcam");
const wasm = loadModuleSync(Bun.resolveSync("kitty-vt-wasm/kitty-vt.wasm", import.meta.dir));

test.skipIf(process.platform === "win32")(
	"Kiosk keeps all three headings while browsing 39 questions",
	async () => {
		using tmp = TempDir.createSync("kiosk-sections-");
		const home = tmp.path();
		const dir = join(home, ".trailcam/agent");
		const questions = Array.from({ length: 39 }, (_, i) => `Which label for sample ${i + 1}?`);
		const answer = "Still waiting on you\n" + questions.map(q => `- ${q}`).join("\n");
		let busy = false;
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req) {
				const path = new URL(req.url).pathname;
				if (path === "/api/inflight") return Response.json({ show: busy, running: [{ text: "Check samples" }] });
				if (path === "/api/tasks") return Response.json({ show: false });
				if (req.method === "GET") return Response.json({ data: [{ id: model }] });
				const chunk = {
					id: "fixture",
					object: "chat.completion.chunk",
					model,
					choices: [{ index: 0, delta: { content: answer }, finish_reason: "stop" }],
				};
				return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
					headers: { "Content-Type": "text/event-stream" },
				});
			},
		});
		await mkdir(dir, { recursive: true, mode: 0o700 });
		await writeFile(join(dir, "work-kiosk.json"), JSON.stringify({ origin: server.url.origin }), { mode: 0o600 });
		const model = "offline-test";
		await Bun.write(
			join(dir, "models.yml"),
			JSON.stringify({
				providers: {
					fixture: {
						baseUrl: `${server.url.origin}/v1`,
						api: "openai-completions",
						auth: "none",
						models: [{ id: model, name: model, contextWindow: 65536, maxTokens: 1024 }],
					},
				},
			}),
		);
		await Bun.write(
			join(dir, "config.yml"),
			JSON.stringify({
				modelRoles: { default: `fixture/${model}` },
				startup: { checkUpdate: false, setupWizard: false },
			}),
		);
		using vt = KittyTerminal.createSync({ columns: 92, rows: 30, wasm });
		let changed = Promise.withResolvers<void>();
		await using terminal = new Bun.Terminal({
			cols: 92,
			rows: 30,
			data(_, bytes) {
				vt.write(bytes);
				changed.resolve();
				changed = Promise.withResolvers<void>();
			},
		});
		vt.onOutput = bytes => terminal.write(bytes);
		const proc = Bun.spawn([launcher, "--offline", "--no-lsp", "--no-title"], {
			cwd: home,
			terminal,
			timeout: 20000,
			env: {
				NO_PROXY: "127.0.0.1,localhost",
				HOME: home,
				PATH: process.env.PATH,
				TERM: "xterm-256color",
				PI_TUI_NATIVE: "0",
				OMP_TUI_NATIVE: "0",
				TRAILCAM_NO_ESSENCE: "1",
				BUN_CONFIG_NO_INSTALL: "1",
				AWS_EC2_METADATA_DISABLED: "true",
				HTTP_PROXY: "http://127.0.0.1:9",
				HTTPS_PROXY: "http://127.0.0.1:9",
			},
		});
		const see = async (pattern: RegExp) => {
			const expired = AbortSignal.timeout(7000);
			const timer = new Promise<void>(ok => expired.addEventListener("abort", () => ok()));
			while (!pattern.test(vt.text())) {
				if (expired.aborted || proc.exitCode !== null || proc.signalCode)
					throw Error(`Missing ${pattern}:\n${vt.text()}`);
				await Promise.race([changed.promise, proc.exited, timer]);
			}
		};
		try {
			await see(/Open Chats/);
			const kiosk = "\x1b[1;2S";
			terminal.write(kiosk);
			await see(/In flight\s+0[\s\S]*Waiting on you\s+0[\s\S]*What’s running\s+0/);
			terminal.write("\x1b[1;2Q"); // Shift+F2: back to chat.
			await see(/switch chats/);
			busy = true;
			terminal.write("Review the samples\r");
			await see(/Which label for sample 39\?/);
			terminal.write(kiosk);
			await see(/In flight\s+1[\s\S]*Check samples[\s\S]*Waiting on you\s+39[\s\S]*What’s running\s+0/);
			for (let n = 0; n < 4; n++) terminal.write("\x1b[6~");
			await see(
				/In flight\s+1[\s\S]*Waiting on you\s+32\/39[\s\S]*› Which label for sample 32\?[\s\S]*What’s running\s+0/,
			);
			if (process.env.TRAILCAM_TEST_SCREEN_DIR)
				await Bun.write(join(process.env.TRAILCAM_TEST_SCREEN_DIR, "kiosk-39.txt"), vt.text());
			terminal.write("\r");
			await see(/Replying to: Which label for sample 32\?/);
			expect(vt.text()).not.toContain("Waiting on you  32/39");
		} finally {
			proc.kill();
			await proc.exited;
		}
	},
	25000,
);
