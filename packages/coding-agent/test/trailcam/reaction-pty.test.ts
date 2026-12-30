import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { TempDir } from "@thesiclab/trailcam-utils";
import { KittyTerminal, loadModuleSync } from "kitty-vt-wasm";

const launcher = resolve(import.meta.dir, "../../../../trailcam");
const wasm = loadModuleSync(Bun.resolveSync("kitty-vt-wasm/kitty-vt.wasm", import.meta.dir));

test.skipIf(process.platform === "win32")(
	"the reply picker sends both thumbs to the selected assistant message",
	async () => {
		using tmp = TempDir.createSync("trailcam-reaction-");
		const home = tmp.path();
		const dir = join(home, ".trailcam", "agent");
		const model = "reaction-test";
		const models = [{ id: model, name: model, contextWindow: 65536, maxTokens: 1024 }];
		const reactions = new Map<string, string>();
		let lastRequest = "";
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				if (request.method === "GET") return Response.json({ object: "list", data: models });
				const { messages } = (await request.json()) as {
					messages: { role: string; content: string | { text: string }[] }[];
				};
				lastRequest = JSON.stringify(messages.slice(-5));
				let answer = "Earlier plan: check A and B.";
				for (const { role, content } of messages) {
					if (role !== "user") continue;
					const text = typeof content === "string" ? content : content.map(part => part.text).join("\n");
					const reaction = text.match(/\[reaction to [^\n]+\] (👍|👎)/)?.[1];
					if (!reaction) continue;
					reactions.set(reaction, text);
					answer = reaction === "👍" ? "Up received." : "Down received.";
				}
				const chunk = {
					id: "reply",
					object: "chat.completion.chunk",
					model,
					choices: [{ index: 0, delta: { content: answer }, finish_reason: "stop" }],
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
					loopback: { baseUrl: `${server.url.origin}/v1`, api: "openai-completions", auth: "none", models },
				},
			}),
		);
		await Bun.write(
			join(dir, "config.yml"),
			JSON.stringify({
				composer: { shape: "borderless" },
				features: { unexpectedStopDetection: "none" },
				modelRoles: { default: `loopback/${model}` },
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
		async function react(emoji: string, shortcode: string, selection: string) {
			terminal.write("\x1b[114;4u"); // Alt+Shift+R
			await see("Reply to message");
			terminal.write(`${selection}\r`);
			await see("Replying to");
			for (const key of shortcode) terminal.write(key);
			await see(emoji);
			terminal.write("\r");
		}
		try {
			await see("Open Chats");
			terminal.write("\x1bOS");
			terminal.write("Make a plan.\r");
			await see("Earlier plan: check A and B.");
			await react("👍", ":thumbsup:", "");
			await see("Up received.");
			await react("👎", ":thumbsdown:", "\x1b[B\x1b[B"); // Past the newer reply and its prompt.
			await see("Down received.");
			const up = reactions.get("👍");
			const marker = up?.match(/\[reaction to [\w.-]+ at \d\d:\d\d: "Earlier plan: check A and B\."\]/)?.[0];
			expect(marker).toBeDefined();
			expect(up).toContain(`${marker} 👍\nI agree with everything`);
			expect(reactions.get("👎")).toContain(`${marker} 👎\nI disagree with at least one item`);
		} finally {
			proc.kill();
			await proc.exited;
		}
	},
	16_000,
);
