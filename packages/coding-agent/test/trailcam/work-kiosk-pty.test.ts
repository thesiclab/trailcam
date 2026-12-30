import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { TempDir } from "@thesiclab/trailcam-utils";
import { KittyTerminal, loadModuleSync } from "kitty-vt-wasm";

const launcher = resolve(import.meta.dir, "../../../../trailcam");
const wasm = loadModuleSync(Bun.resolveSync("kitty-vt-wasm/kitty-vt.wasm", import.meta.dir));

test.skipIf(process.platform === "win32")(
	"Kiosk keeps both quadrant pairs while browsing 39 questions",
	async () => {
		using tmp = TempDir.createSync("kiosk-sections-");
		const home = tmp.path();
		const dir = join(home, ".trailcam/agent");
		const questions = Array.from({ length: 39 }, (_, i) => `Which label for sample ${i + 1}?`);
		const answer = "Still waiting on you\n" + questions.map(q => `- ${q}`).join("\n");
		let busy = false;
		const requested = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				const path = new URL(req.url).pathname;
				if (path === "/api/inflight") return Response.json({ show: busy, running: [{ text: "Check samples" }] });
				if (path === "/api/tasks") return Response.json({ show: false });
				if (req.method === "GET") return Response.json({ data: [{ id: model }] });
				requested.resolve();
				await finish.promise;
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
				tui: { mouse: true, wheelLines: 1 },
				startup: { checkUpdate: false, setupWizard: false },
			}),
		);
		using vt = KittyTerminal.createSync({ columns: 80, rows: 30, wasm });
		let changed = Promise.withResolvers<void>();
		await using terminal = new Bun.Terminal({
			cols: 80,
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
		const capture = async (name: string) => {
			if (process.env.TRAILCAM_TEST_SCREEN_DIR)
				await Bun.write(join(process.env.TRAILCAM_TEST_SCREEN_DIR, name), vt.text());
		};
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
			terminal.write("Review the samples\r");
			await Promise.race([requested.promise, proc.exited]);
			terminal.write(kiosk);
			await see(/● RUNNING\s+1 job[\s\S]*In flight\s+0[\s\S]*What’s running\s+1/);
			await capture("kiosk-running.txt");
			terminal.write("\x1b[1;2Q");
			await see(/switch chats/);
			busy = true;
			finish.resolve();
			await see(/Which label for sample 39\?/);
			terminal.write(kiosk);
			await see(/In flight\s+0[^\n]*Waiting on you\s+1\/39/);
			const lines = () => Array.from({ length: vt.rows }, (_, i) => vt.line(i));
			const top = lines().findIndex(l => l.includes("In flight") && l.includes("Waiting on you"));
			const bottom = lines().findIndex(l => l.includes("What’s running") && l.includes("Finished"));
			expect(top).toBeGreaterThan(0);
			expect(bottom).toBeGreaterThan(top);
			expect(lines()[top]!.indexOf("Waiting on you")).toBe(lines()[bottom]!.indexOf("Finished"));
			expect(vt.text()).not.toContain("Check samples"); // Board has no owner or explicit ticket here.
			vt.resize(48, 24);
			terminal.resize(48, 24);
			process.kill(proc.pid, "SIGWINCH"); // PTY child need not own the foreground group.
			await see(/In flight\s+0[^\n]*\n[\s\S]*Waiting on you\s+1\/39/);
			expect(lines().find(l => l.includes("In flight"))).not.toContain("Waiting on you");
			await capture("kiosk-narrow.txt");
			vt.resize(80, 30);
			terminal.resize(80, 30);
			process.kill(proc.pid, "SIGWINCH");
			await see(/In flight\s+0[^\n]*Waiting on you\s+1\/39/);
			for (let n = 0; n < 4; n++) terminal.write("\x1b[6~");
			await see(/Waiting on you\s+33\/39[\s\S]*› Which label for sample 33\?/);
			const y = lines().findIndex(line => line.includes("› Which label for sample 33?")) + 1;
			for (let n = 0; n < 6; n++) terminal.write(`\x1b[<65;60;${y}M`);
			await see(/Waiting on you\s+39\/39[\s\S]*› Which label for sample 39\?/);
			await capture("kiosk-39.txt");
			// A visible PTY frame can still be draining in the writer. Never press against a stale hit map.
			await Bun.sleep(60); // One quiet frame after the wheel burst.
			const last = lines().findIndex(line => line.includes("› Which label for sample 39?"));
			const x = lines()[last]!.indexOf("Which label") + 1;
			terminal.write(`\x1b[<0;${x};${last + 1}M\x1b[<0;${x};${last + 1}m`);
			await see(/Replying to: Which label for sample 39\?/);
			expect(vt.text()).not.toContain("Waiting on you  39/39");
		} finally {
			finish.resolve();
			proc.kill();
			await proc.exited;
		}
	},
	25000,
);
