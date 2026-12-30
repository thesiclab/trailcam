import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { TempDir } from "@thesiclab/trailcam-utils";
import { visibleWidth } from "@thesiclab/trailcam-tui/text/width";
import { KittyTerminal, loadModuleSync } from "kitty-vt-wasm";

const launcher = resolve(import.meta.dir, "../../../../trailcam");
const wasm = loadModuleSync(Bun.resolveSync("kitty-vt-wasm/kitty-vt.wasm", import.meta.dir));
const FOOTER = "👍  👎  ↩ reply";

test.skipIf(process.platform === "win32")(
	"the thumb buttons reply to their own assistant message and keep the composer draft",
	async () => {
		using tmp = TempDir.createSync("trailcam-thumbs-");
		const home = tmp.path();
		const dir = join(home, ".trailcam", "agent");
		const model = "thumbs-test";
		const models = [{ id: model, name: model, contextWindow: 65536, maxTokens: 1024 }];
		const reactions = new Map<string, string>();
		const sent: string[] = [];
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				if (request.method === "GET") return Response.json({ object: "list", data: models });
				const { messages } = (await request.json()) as {
					messages: { role: string; content: string | { text: string }[] }[];
				};
				let answer = "Earlier plan: check A and B.";
				for (const { role, content } of messages) {
					if (role !== "user") continue;
					const text = typeof content === "string" ? content : content.map(part => part.text).join("\n");
					sent.push(text);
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
				composer: { shape: "borderless", predictions: false },
				features: { unexpectedStopDetection: "none" },
				modelRoles: { default: `loopback/${model}` },
				startup: { checkUpdate: false, setupWizard: false },
				tui: { mouse: true },
				retry: { enabled: false },
			}),
		);
		const rows = 44; // Keep the original answer above its quoted reaction at 64 columns.
		using vt = KittyTerminal.createSync({ columns: 140, rows, wasm });
		let changed = Promise.withResolvers<void>();
		await using terminal = new Bun.Terminal({
			cols: 140,
			rows,
			data(_term, bytes) {
				vt.write(bytes);
				changed.resolve();
				changed = Promise.withResolvers<void>();
			},
		});
		const proc = Bun.spawn([launcher, "--offline", "--no-session", "--no-lsp", "--no-title"], {
			cwd: home,
			terminal,
			timeout: 20_000,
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
		const screen = () => Array.from({ length: vt.rows }, (_, row) => vt.line(row).trimEnd());
		const has = (text: string) => screen().some(line => line.includes(text));
		// The spawn timeout ends a stuck run; the wait then reports the screen it stopped on.
		async function until(ok: () => boolean, what: string) {
			while (!ok()) {
				if (proc.exitCode !== null || proc.signalCode)
					throw new Error(`Missing ${what} (exit ${proc.exitCode}):\n${screen().join("\n")}`);
				await Promise.race([changed.promise, proc.exited]);
			}
		}
		function capture(stage: string) {
			if (process.env.TRAILCAM_CAPTURE_THUMBS)
				console.log(`\n${stage} (${vt.columns}×${vt.rows})\n${screen().join("\n")}`);
		}
		/** Click `thumb` in the first action footer below the message that shows `message`. */
		function clickThumb(thumb: "👍" | "👎", message: string) {
			const lines = screen();
			const y = lines.findIndex(
				(line, i) => i > lines.findIndex(row => row.includes(message)) && line.includes(FOOTER),
			);
			expect(y).toBeGreaterThan(0);
			const line = lines[y]!;
			const x = visibleWidth(line.slice(0, line.indexOf(thumb))) + 1;
			terminal.write(`\x1b[<0;${x};${y + 1}M\x1b[<0;${x};${y + 1}m`);
		}
		const plan = "Earlier plan: check A and B.";
		const draft = "half-typed draft";
		try {
			await until(() => has("Open Chats"), "Home");
			terminal.write("\r");
			terminal.write("Make a plan.\r");
			await until(() => has(plan) && has(FOOTER), "the first answer and its footer");
			for (const key of draft) terminal.write(key);
			await until(() => has(draft), "the draft");
			capture("Before 👍");
			clickThumb("👍", plan);
			await until(() => has("Up received."), "the 👍 answer");
			capture("After 👍");
			expect(has(draft)).toBe(true);

			vt.resize(64, rows);
			terminal.resize(64, rows);
			process.kill(proc.pid, "SIGWINCH"); // A Bun PTY child need not own the foreground process group.
			await until(
				() => has(plan) && screen().filter(line => line.includes(FOOTER)).length >= 2,
				"the narrow footers",
			);
			capture("Before 👎 at a narrow width");
			// The older answer, not the newer one directly above the composer.
			clickThumb("👎", plan);
			await until(() => has("Down received."), "the 👎 answer");
			capture("After 👎 at a narrow width");
			terminal.write("!");
			await until(() => has(`${draft}!`), "the draft taking more keys");

			const up = reactions.get("👍");
			const marker = up?.match(/\[reaction to [\w.-]+ at \d\d:\d\d: "Earlier plan: check A and B\."\]/)?.[0];
			expect(marker).toBeDefined();
			expect(up).toContain(`${marker} 👍\nI agree with everything`);
			expect(reactions.get("👎")).toContain(`${marker} 👎\nI disagree with at least one item`);
			expect(sent.some(text => text.includes(draft))).toBe(false);
		} finally {
			proc.kill();
			await proc.exited;
		}
	},
	30_000,
);
