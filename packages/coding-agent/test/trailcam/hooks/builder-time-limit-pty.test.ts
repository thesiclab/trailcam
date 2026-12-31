import { expect, test } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@thesiclab/trailcam-utils";
import { KittyTerminal, loadModuleSync } from "kitty-vt-wasm";

const launcher = path.resolve(import.meta.dir, "../../../../../trailcam");
const model = "scripted";

type Call = [name: string, args: object];
interface Body {
	tools?: { function: { name: string } }[];
	messages: { role: string; content: unknown }[];
}

test.skipIf(process.platform !== "linux")(
	"in a real session a builder over the limit waits until the main agent reported and wrote to it",
	async () => {
		using tmp = TempDir.createSync("trailcam-builder-time-limit-pty-");
		const home = tmp.join("home");
		const cwd = tmp.join("work");
		const dir = path.join(home, ".trailcam", "agent");
		const after = Bun.file(path.join(cwd, "after"));
		const release: Call = ["write", { path: "agent://child", content: "Go on.", i: "Releasing" }];
		/** Whether the builder's next step had run when the main agent got each note. */
		const ranAt: boolean[] = [];
		let childTurns = 0;
		let started = false;
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			idleTimeout: 60,
			async fetch(request) {
				if (request.method === "GET") return Response.json({ object: "list", data: [{ id: model }] });
				const { messages, tools } = (await request.json()) as Body;
				const users = JSON.stringify(messages.filter(({ role }) => role === "user"));
				const who = /ROLE-(\w+)/.exec(users)?.[1];
				let content = "Finished.";
				let calls: Call[] = [];
				if (tools?.some(tool => tool.function.name === "bash")) {
					if (who === "child") {
						childTurns++;
						if (childTurns === 1) calls = [["bash", { command: "sleep 4", i: "Building" }]];
						else if (childTurns === 2) calls = [["bash", { command: "touch after", i: "Building" }]];
					} else if (who === "main" && !started) {
						started = true;
						const task = { agent: "task", name: "child", task: "ROLE-child", solutionSpace: "single" };
						calls = [["task", { ...task, description: "Building" }]];
					} else if (who === "main" && ranAt.length === 0 && users.includes("is paused at its next step")) {
						ranAt.push(await after.exists());
						content = "";
						calls = [release];
					} else if (who === "main" && ranAt.length === 1 && users.includes("have not told the user")) {
						ranAt.push(await after.exists());
						content = "The builder child has one step left.";
						calls = [release];
					}
				}
				const delta = {
					content,
					...(calls.length && {
						tool_calls: calls.map(([name, args], index) => ({
							index,
							id: `${who}_${childTurns}_${ranAt.length}_${index}`,
							type: "function",
							function: { name, arguments: JSON.stringify(args) },
						})),
					}),
				};
				const chunk = {
					id: "reply",
					object: "chat.completion.chunk",
					model,
					choices: [{ index: 0, delta, finish_reason: calls.length ? "tool_calls" : "stop" }],
				};
				return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
					headers: { "Content-Type": "text/event-stream" },
				});
			},
		});
		const files = {
			"models.yml": JSON.stringify({
				providers: {
					loopback: {
						baseUrl: `${server.url.origin}/v1`,
						api: "openai-completions",
						auth: "none",
						models: [{ id: model, name: model, contextWindow: 65536, maxTokens: 1024 }],
					},
				},
			}),
			"config.yml": JSON.stringify({
				modelRoles: { default: `loopback/${model}` },
				composer: { predictions: false },
				startup: { checkUpdate: false, setupWizard: false },
			}),
			"hooks.yml": "trailcam:\n  builder-time-limit:\n    minutes: 0.05\n    extra-minutes: 5\n",
		};
		for (const [name, text] of Object.entries(files)) await Bun.write(path.join(dir, name), text);
		await Bun.write(path.join(cwd, "readme.txt"), "");
		const env = {
			HOME: home,
			PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
			TERM: "xterm-256color",
			TRAILCAM_NO_ESSENCE: "1",
			OMP_TUI_NATIVE: "0",
			PI_TUI_NATIVE: "0",
		};
		// Settings written into hooks.yml apply once the person approved them.
		const trust = Bun.spawn([launcher, "trust", path.join(dir, "hooks.yml")], {
			cwd,
			env,
			stdin: Buffer.from("y\n"),
			stdout: "ignore",
			stderr: "ignore",
		});
		expect(await trust.exited).toBe(0);
		const wasm = loadModuleSync(Bun.resolveSync("kitty-vt-wasm/kitty-vt.wasm", import.meta.dir));
		using vt = KittyTerminal.createSync({ columns: 150, rows: 45, wasm });
		await using terminal = new Bun.Terminal({ cols: 150, rows: 45, data: (_terminal, data) => void vt.write(data) });
		const proc = Bun.spawn([launcher, "--offline", "--no-session", "--no-title", "--no-lsp", "ROLE-main"], {
			cwd,
			terminal,
			timeout: 80_000,
			env,
		});
		try {
			const deadline = Date.now() + 45_000;
			while (!(await after.exists())) {
				if (Date.now() > deadline || proc.exitCode !== null) {
					const screen = Array.from({ length: vt.rows }, (_, row) => vt.line(row)).join("\n");
					throw new Error(`Not released (notes ${ranAt.length}, turns ${childTurns})\n${screen}`);
				}
				await Bun.sleep(50);
			}
			expect(ranAt).toEqual([false, false]);
		} finally {
			proc.kill();
			await proc.exited;
		}
	},
	90_000,
);
