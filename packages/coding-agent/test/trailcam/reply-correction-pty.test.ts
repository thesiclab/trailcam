import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { TempDir } from "@thesiclab/trailcam-utils";
import { KittyTerminal, loadModuleSync } from "kitty-vt-wasm";

const launcher = resolve(import.meta.dir, "../../../../trailcam");
const wasm = loadModuleSync(Bun.resolveSync("kitty-vt-wasm/kitty-vt.wasm", import.meta.dir));
const model = "scripted";
const original =
	"| Tree | Height |\n|---|---|\n| Oak | 9000 m |\n| Birch | 25 m |\n| Pine | 40 m |\n\nHeights are typical.";
const fix = "<old>\n| Oak | 9000 m |\n</old>\n<new>\n| Oak | 30 m |\n</new>";
const columns = 140;
const split = columns / 2;

test.skipIf(process.platform !== "linux")(
	"a caught answer is corrected in place in the chat and stays readable in the tool details, also after a resume",
	async () => {
		using tmp = TempDir.createSync("reply-correction-pty-");
		const home = tmp.join("home");
		const cwd = tmp.join("work");
		const dir = join(home, ".trailcam", "agent");
		const models = [{ id: model, name: model, contextWindow: 65_536, maxTokens: 2048 }];
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				if (request.method === "GET") return Response.json({ object: "list", data: models });
				const { messages } = (await request.json()) as { messages: object[] };
				const content = JSON.stringify(messages).includes("Oaks are not that tall") ? fix : original;
				const chunk = {
					id: "reply",
					object: "chat.completion.chunk",
					model,
					choices: [{ index: 0, delta: { content }, finish_reason: "stop" }],
				};
				return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
					headers: { "content-type": "text/event-stream" },
				});
			},
		});
		const block = JSON.stringify({ decision: "block", reason: "Oaks are not that tall." });
		await Promise.all([
			Bun.write(join(cwd, "readme.txt"), ""),
			Bun.write(
				join(dir, "models.yml"),
				JSON.stringify({
					providers: {
						loopback: { baseUrl: `${server.url.origin}/v1`, api: "openai-completions", auth: "none", models },
					},
				}),
			),
			Bun.write(
				join(dir, "config.yml"),
				JSON.stringify({
					modelRoles: { default: `loopback/${model}` },
					composer: { predictions: false },
					startup: { checkUpdate: false, setupWizard: false },
					retry: { enabled: false },
				}),
			),
			Bun.write(
				join(dir, "hooks.yml"),
				`hooks:\n  - name: tree-heights\n    when: reply\n    run: sh ${dir}/tree-heights.sh\n`,
			),
			Bun.write(join(dir, "tree-heights.sh"), `if grep -q 9000; then echo '${block}'; fi\n`),
		]);
		const env = {
			HOME: home,
			PATH: process.env.PATH,
			TERM: "xterm-256color",
			TRAILCAM_NO_ESSENCE: "1",
			OMP_TUI_NATIVE: "0",
			PI_TUI_NATIVE: "0",
			HTTP_PROXY: "http://127.0.0.1:9",
			HTTPS_PROXY: "http://127.0.0.1:9",
			NO_PROXY: "127.0.0.1,localhost",
		};
		const trust = Bun.spawnSync([launcher, "trust", join(dir, "hooks.yml")], { cwd, env, stdin: Buffer.from("y\n") });
		expect(trust.exitCode, `${trust.stdout}${trust.stderr}`).toBe(0);

		/** Start Trailcam, optionally type a prompt, and return the screen once the corrected answer is there. */
		async function run(args: string[], prompt?: string) {
			using vt = KittyTerminal.createSync({ columns, rows: 36, wasm });
			let changed = Promise.withResolvers<void>();
			await using terminal = new Bun.Terminal({
				cols: columns,
				rows: 36,
				data(_terminal, bytes) {
					vt.write(bytes);
					changed.resolve();
					changed = Promise.withResolvers<void>();
				},
			});
			const proc = Bun.spawn([launcher, "--offline", "--no-title", "--no-lsp", ...args], {
				cwd,
				terminal,
				env,
				timeout: 20_000,
			});
			const screen = () => Array.from({ length: vt.rows }, (_, row) => vt.line(row).trimEnd());
			async function until(ok: () => boolean, what: string) {
				while (!ok()) {
					if (proc.exitCode !== null || proc.signalCode)
						throw new Error(`Missing ${what}:\n${screen().join("\n")}`);
					await Promise.race([changed.promise, proc.exited]);
				}
			}
			try {
				if (prompt) {
					await until(() => screen().some(line => line.includes("Open Chats")), "Home");
					terminal.write("\x1bOS");
					terminal.write(`${prompt}\r`);
				}
				const side = (from: number, to?: number) =>
					screen()
						.map(line => line.slice(from, to))
						.join("\n");
				await until(() => side(0, split).includes("30 m") && side(split).includes("9000 m"), "both versions");
				if (Bun.env.TRAILCAM_CAPTURE_CORRECTION) console.log(`\n${prompt ?? "Resumed"}\n${screen().join("\n")}`);
				return { chat: side(0, split), details: side(split) };
			} finally {
				proc.kill();
				await proc.exited;
			}
		}
		for (const { chat, details } of [await run([], "How tall are trees?"), await run(["--continue"])]) {
			for (const part of ["Oak", "Birch", "Pine", "Heights are typical."]) expect(chat.split(part)).toHaveLength(2);
			for (const part of ["9000 m", "<old>", "Oaks are not that tall", "withdrawn"])
				expect(chat).not.toContain(part);
			for (const part of ["caught answer", "tree-heights", "Birch", "Heights are typical."])
				expect(details).toContain(part);
		}
	},
	60_000,
);
