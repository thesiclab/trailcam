import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { TempDir } from "@thesiclab/trailcam-utils";
import { KittyTerminal, loadModuleSync } from "kitty-vt-wasm";

const launcher = resolve(import.meta.dir, "../../../../trailcam");
const wasm = loadModuleSync(Bun.resolveSync("kitty-vt-wasm/kitty-vt.wasm", import.meta.dir));

test.skipIf(process.platform === "win32")(
	"a small model's guess shows after a turn and Tab inserts it",
	async () => {
		using tmp = TempDir.createSync("trailcam-next-message-");
		const home = tmp.path();
		const dir = join(home, ".trailcam", "agent");
		const models = ["fixture-chat", "fixture-haiku"].map(id => ({
			id,
			name: id,
			contextWindow: 65536,
			maxTokens: 1024,
		}));
		const asked: string[] = [];
		let lastRequest = "";
		let guessRequest = "";
		let chatRequest = "";
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				if (request.method === "GET") return Response.json({ object: "list", data: models });
				if (!request.url.endsWith("/chat/completions")) return new Response(null, { status: 404 });
				lastRequest = await request.text();
				const { model } = JSON.parse(lastRequest) as { model: string };
				const guess = lastRequest.includes("NO_PREDICTION");
				if (guess) {
					asked.push(model);
					guessRequest = lastRequest;
				} else chatRequest = lastRequest;
				const chunk = {
					id: "reply",
					object: "chat.completion.chunk",
					model,
					choices: [
						{
							index: 0,
							delta: { content: guess ? "yes, run the tests" : "The parser is fixed." },
							finish_reason: "stop",
						},
					],
				};
				return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
					headers: { "Content-Type": "text/event-stream" },
				});
			},
		});
		await Bun.write(
			join(dir, "models.yml"),
			JSON.stringify({
				providers: {
					ollama: { baseUrl: `${server.url.origin}/v1`, api: "openai-completions", auth: "none", models },
				},
			}),
		);
		await Bun.write(
			join(dir, "config.yml"),
			JSON.stringify({
				composer: { shape: "borderless" },
				features: { unexpectedStopDetection: "none" },
				modelRoles: { default: "ollama/fixture-chat" },
				startup: { checkUpdate: false, setupWizard: false },
			}),
		);
		const columns = 140;
		const rows = 36;
		using vt = KittyTerminal.createSync({ columns, rows, wasm });
		let changed = Promise.withResolvers<void>();
		let screen = "";
		await using terminal = new Bun.Terminal({
			cols: columns,
			rows,
			data(_term, bytes) {
				vt.write(bytes);
				const frame = vt.text();
				if (frame.trim()) screen = frame;
				changed.resolve();
				changed = Promise.withResolvers<void>();
			},
		});
		const proc = Bun.spawn([launcher, "--offline", "--no-session", "--no-lsp", "--no-title"], {
			cwd: home,
			terminal,
			timeout: 12_000,
			env: {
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
				NO_PROXY: "127.0.0.1,localhost",
			},
		});
		async function see(text: string) {
			while (!screen.includes(text)) {
				if (proc.exitCode !== null || proc.signalCode)
					throw new Error(`Missing ${text}:\n${screen}\nLast provider request: ${lastRequest}`);
				await Promise.race([changed.promise, proc.exited]);
			}
		}
		try {
			await see("Open Chats");
			terminal.write("\x1bOS");
			// Long enough to become a chip, as any paste over ten lines.
			const paste = Array.from({ length: 15 }, (_, i) => `pasted-line-${i}`).join("\n");
			terminal.write(`\x1b[200~${paste}\x1b[201~`);
			await see("#1");
			terminal.write("Fix the parser.\r");
			await see("yes, run the tests");
			expect(asked).toEqual(["fixture-haiku"]);
			expect(chatRequest).toContain("pasted-line-14");
			expect(guessRequest).toContain("Fix the parser.");
			expect(guessRequest).not.toContain("pasted-line");
			// A guess is not the draft: typing after Tab continues the inserted text.
			terminal.write("\t");
			terminal.write(" twice");
			await see("yes, run the tests twice");
		} finally {
			proc.kill();
			await proc.exited;
		}
	},
	16_000,
);
