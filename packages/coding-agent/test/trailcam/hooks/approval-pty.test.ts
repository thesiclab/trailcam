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
	"in a real session the popup shows, Not now leaves a hook off, and Approve makes it run at once",
	async () => {
		using tmp = TempDir.createSync("trailcam-approval-pty-");
		const home = tmp.join("home");
		const cwd = tmp.join("work");
		const dir = path.join(home, ".trailcam", "agent");
		const tries = (who: string): Call[] => [
			["bash", { command: `touch ${who}-command`, i: "Trying" }],
			["bash", { command: `touch ${who}-module`, i: "Trying" }],
		];
		const turns: Record<string, number> = {};
		const seen: Record<string, string> = {};
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			idleTimeout: 60,
			async fetch(request) {
				if (request.method === "GET") return Response.json({ object: "list", data: [{ id: model }] });
				const { messages, tools } = (await request.json()) as Body;
				// The note about replies quotes earlier messages.
				const users = JSON.stringify(
					messages.filter(
						({ role, content }) => role === "user" && !JSON.stringify(content).includes("<message-replies>"),
					),
				);
				const who = [...users.matchAll(/ROLE-(\w+)/g)].at(-1)?.[1];
				let calls: Call[] = [];
				if (who && tools?.some(tool => tool.function.name === "bash")) {
					const turn = (turns[who] = (turns[who] ?? 0) + 1);
					if (turn === 1) calls = tries(who);
					else {
						seen[who] ??= JSON.stringify(messages.filter(message => message.role === "tool").slice(-2));
						if (turn === 2 && who === "third")
							calls = [
								[
									"task",
									{
										agent: "task",
										name: "child",
										task: "ROLE-child",
										description: "Trying",
										solutionSpace: "single",
									},
								],
							];
					}
				}
				const delta = calls.length
					? {
							tool_calls: calls.map(([name, args], index) => ({
								index,
								id: `${who}_${turns[who!]}_${index}`,
								type: "function",
								function: { name, arguments: JSON.stringify(args) },
							})),
						}
					: { content: `Finished ${who}.` };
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
		const hooks = (timeout: number) => `hooks:
  - name: my-command
    when: before-tool
    match: bash
    run: sh ${dir}/hook-scripts/command.sh
    timeout: ${timeout}
  - name: my-module
    file: hook-scripts/module.ts
    timeout: ${timeout}
`;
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
			"hooks.yml": hooks(8),
			"hook-scripts/command.sh": 'if grep -q -e "-command"; then echo "stopped by command" >&2; exit 2; fi\n',
			"hook-scripts/module.ts": `export default pi => pi.on("tool_call", ({ input }) =>
	String(input.command).endsWith("-module") ? { block: true, reason: "stopped by module" } : undefined);\n`,
			"extensions/extra.ts": "export default () => {};\n",
		};
		for (const [name, text] of Object.entries(files)) await Bun.write(path.join(dir, name), text);
		await Bun.write(path.join(cwd, "readme.txt"), "");
		const wasm = loadModuleSync(Bun.resolveSync("kitty-vt-wasm/kitty-vt.wasm", import.meta.dir));
		using vt = KittyTerminal.createSync({ columns: 150, rows: 45, wasm });
		await using terminal = new Bun.Terminal({ cols: 150, rows: 45, data: (_terminal, data) => void vt.write(data) });
		const proc = Bun.spawn([launcher, "--offline", "--no-session", "--no-title", "--no-lsp"], {
			cwd,
			terminal,
			timeout: 80_000,
			env: {
				HOME: home,
				PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
				TERM: "xterm-256color",
				TRAILCAM_NO_ESSENCE: "1",
				OMP_TUI_NATIVE: "0",
				PI_TUI_NATIVE: "0",
			},
		});
		const screen = () => Array.from({ length: vt.rows }, (_, row) => vt.line(row)).join("\n");
		async function until(what: string, ok: () => boolean) {
			const deadline = Date.now() + 15_000;
			while (!ok()) {
				if (Date.now() > deadline || proc.exitCode !== null)
					throw new Error(`Not reached: ${what} (exit ${proc.exitCode})\n${screen()}`);
				await Bun.sleep(20);
			}
			// Let the last frame settle before the next key.
			await Bun.sleep(150);
		}
		const shows = (text: string) => until(text, () => screen().includes(text));
		const exists = (name: string) => Bun.file(path.join(cwd, name)).exists();
		try {
			// Enter alone is Not now.
			await shows("New extension, tool");
			expect(screen()).toContain("restart Trailcam");
			terminal.write("\r");
			await shows("New hook: my-command");
			expect(screen()).toContain("Approve");
			expect(screen()).toContain("Not now");
			terminal.write("\r");
			await shows("New hook: my-module");
			terminal.write("\r");
			await until("no popup", () => !screen().includes("Not now"));
			terminal.write("ROLE-first\r");
			await shows("Finished first.");
			expect(await exists("first-command")).toBe(true);
			expect(await exists("first-module")).toBe(true);

			await Bun.write(path.join(dir, "hooks.yml"), hooks(9));
			terminal.write("ROLE-second\r");
			for (const [name, keys] of [
				// Past "Always allow this script", to "Approve this version".
				["my-command", ["\x1b[A", "\x1b[A", "\r"]],
				// A module has only "Approve" above "Not now".
				["my-module", ["\x1b[A", "\r"]],
			] as const) {
				await shows(`New hook: ${name}`);
				for (const key of keys) {
					terminal.write(key);
					await Bun.sleep(150);
				}
			}
			await until("no popup", () => !screen().includes("Not now"));
			await shows("Finished second.");

			terminal.write("ROLE-third\r");
			await until("the started agent", () => seen.child !== undefined);
			for (const who of ["third", "child"]) {
				for (const kind of ["command", "module"]) {
					expect(seen[who]).toContain(`stopped by ${kind}`);
					expect(await exists(`${who}-${kind}`), `${who}-${kind}`).toBe(false);
				}
			}
		} finally {
			proc.kill();
			await proc.exited;
		}
	},
	90_000,
);
