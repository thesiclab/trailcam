import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { visibleWidth } from "@thesiclab/trailcam-tui/text/width";
import { TempDir } from "@thesiclab/trailcam-utils";
import { KittyTerminal, loadModuleSync } from "kitty-vt-wasm";
import { MORGAN_LINE_PREFIX } from "../../src/modes/interactive/morgan-line";

const launcher = resolve(import.meta.dir, "../../../../trailcam");
const path = "guard-target.txt";
const nextPath = "next-live-call.txt";
const reason = "Fixture guard refused this call";
const question = "Why did the guard refuse?";
const notice = "Passive Morgan notice";

test.skipIf(process.platform !== "linux")(
	"references a guard refusal without stopping live tool details",
	async () => {
		using tmp = TempDir.createSync("tool-reference-pty-");
		const home = tmp.join("home");
		const cwd = tmp.join("work");
		const dir = join(home, ".trailcam", "agent");
		await Promise.all([mkdir(cwd), mkdir(join(home, ".trailcam"), { recursive: true, mode: 0o700 })]);
		await mkdir(join(dir, "extensions"), { recursive: true });
		let notify = Promise.withResolvers<void>();
		const changed = () => {
			notify.resolve();
			notify = Promise.withResolvers<void>();
		};
		let delivered: string | undefined;
		const models = [{ id: "reference-model", name: "reference-model", contextWindow: 65_536, maxTokens: 2048 }];
		using model = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				if (req.method === "GET") return Response.json({ object: "list", data: models });
				const { messages } = (await req.json()) as { messages: { role: string; content: unknown }[] };
				const user = messages.find(msg => {
					if (msg.role !== "user") return false;
					const content = JSON.stringify(msg.content);
					return content.includes(question) && !content.includes("<message-replies>");
				});
				if (user) {
					delivered = typeof user.content === "string" ? user.content : JSON.stringify(user.content);
					changed();
				}
				const call = messages.filter(msg => msg.role === "tool").length < (user ? 2 : 1);
				const delta = call
					? {
							tool_calls: [
								{
									index: 0,
									id: user ? "call_next" : "call_refusal",
									type: "function",
									function: { name: "read", arguments: JSON.stringify({ path: user ? nextPath : path }) },
								},
							],
						}
					: { content: user ? "Follow-up received." : "The guarded call finished." };
				const chunk = {
					id: "fixture-response",
					object: "chat.completion.chunk",
					model: "reference-model",
					choices: [{ index: 0, delta, finish_reason: call ? "tool_calls" : "stop" }],
				};
				return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
					headers: { "content-type": "text/event-stream" },
				});
			},
		});
		const guard = join(dir, "extensions", "guard.ts");
		await Promise.all([
			Bun.write(
				guard,
				`export default pi => {
				pi.on("session_start", () => pi.sendMessage({
					customType: "morgan-line", display: true,
					content: ${JSON.stringify(`${MORGAN_LINE_PREFIX}\n${notice}`)}
				}));
				pi.on("tool_call", event => event.toolName === "read" ? { block: true, reason: ${JSON.stringify(reason)} } : undefined);
			};`,
			),
			Bun.write(
				join(dir, "models.yml"),
				JSON.stringify({
					providers: {
						loopback: { baseUrl: `${model.url.origin}/v1`, api: "openai-completions", auth: "none", models },
					},
				}),
			),
			Bun.write(
				join(dir, "config.yml"),
				JSON.stringify({
					modelRoles: { default: "loopback/reference-model" },
					composer: { predictions: false },
					startup: { checkUpdate: false, setupWizard: false },
					tui: { mouse: true },
					retry: { enabled: false },
				}),
			),
		]);
		const columns = 140;
		const split = columns / 2;
		const wasm = loadModuleSync(Bun.resolveSync("kitty-vt-wasm/kitty-vt.wasm", import.meta.dir));
		const vt = KittyTerminal.createSync({ columns, rows: 30, wasm, onEvent: () => {} });
		await using terminal = new Bun.Terminal({
			cols: columns,
			rows: 30,
			data(_terminal, data) {
				vt.write(data);
				changed();
			},
		});
		const env = {
			HOME: home,
			PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
			TERM: "xterm-256color",
			TRAILCAM_NO_ESSENCE: "1",
			OMP_TUI_NATIVE: "0",
			PI_TUI_NATIVE: "0",
			HTTP_PROXY: "http://127.0.0.1:9",
			HTTPS_PROXY: "http://127.0.0.1:9",
			NO_PROXY: "127.0.0.1,localhost",
		};
		const trust = Bun.spawnSync([launcher, "trust", "--project", guard], {
			cwd,
			env,
			stdin: Buffer.from("y\n"),
			stderr: "pipe",
		});
		expect(trust.stderr.toString()).toBe("");
		expect(trust.exitCode).toBe(0);
		const proc = Bun.spawn([launcher, "--offline", "--no-session", "--no-title", "--no-lsp"], {
			cwd,
			terminal,
			env,
			timeout: 10_000,
		});
		const screen = () => Array.from({ length: vt.rows }, (_, row) => vt.line(row).trimEnd());
		const inDetails = (s: string) => screen().some(line => line.slice(split).includes(s));
		const rowOf = (s: string) => screen().findIndex(line => line.includes(s));
		async function until(ok: () => boolean) {
			const timeout = Promise.withResolvers<"timeout">();
			// Bound a failed wait without sleeping or losing the terminal screen when the child exits.
			const timer = setTimeout(() => timeout.resolve("timeout"), 4500);
			try {
				while (!ok()) {
					const advanced = await Promise.race([notify.promise, proc.exited, timeout.promise]);
					if (proc.exitCode !== null || advanced === "timeout") {
						throw new Error(`PTY state not reached (exit ${proc.exitCode}):\n${screen().join("\n")}`);
					}
				}
			} finally {
				clearTimeout(timer);
			}
		}
		function click(s: string, row = rowOf(s)) {
			const line = screen()[row]!;
			const col = visibleWidth(line.slice(0, line.indexOf(s))) + Math.floor(visibleWidth(s) / 2) + 1;
			terminal.write(`\x1b[<0;${col};${row + 1}M\x1b[<0;${col};${row + 1}m`);
		}
		function capture(stage: string) {
			if (Bun.env.TRAILCAM_TOOL_REFERENCE_PREVIEW) console.log(`\n${stage}\n${screen().join("\n")}`);
		}
		try {
			await until(() => rowOf("reference-model") >= 0 && rowOf("Tool details") >= 0 && rowOf(notice) >= 0);
			terminal.write("Run the fixture tool\r");
			await until(() => rowOf("The guarded call finished.") >= 0 && rowOf("[Reference]") >= 0);
			click(path, rowOf("[Reference]"));
			await until(() => rowOf("Pinned: read") >= 0 && rowOf(reason) >= 0 && rowOf("[Reference · F10]") >= 0);
			terminal.write("\x1b[20~"); // F9 must work with the passive Morgan card still visible.
			await until(() => inDetails("Following live") && rowOf(notice) >= 0);
			click(path, rowOf("[Reference]"));
			await until(() => rowOf("Pinned: read") >= 0);
			capture("1. Clicked the tool row; the pinned details show the guard refusal and Reference action.");
			terminal.write(question);
			await until(() => rowOf(question) >= 0);
			click("[Reference · F10]");
			await until(() => rowOf("Referencing: read") >= 0);
			expect(inDetails("Following live")).toBe(true);
			capture("2. Clicked Reference; the chip appears above the unsent draft.");
			click("Referencing: read");
			await until(() => rowOf("Referencing: read") < 0 && rowOf(question) >= 0);
			click("[Reference]");
			await until(() => rowOf("Referencing: read") >= 0);
			terminal.write("\x1b");
			await until(() => rowOf("Referencing: read") < 0 && rowOf(question) >= 0);
			capture("3. Removed the chip by click and Escape (after reattaching from the left row). The draft remains.");
			click(path, rowOf("[Reference]"));
			await until(() => rowOf("Pinned: read") >= 0);
			terminal.write("\x1b[21~"); // F10
			await until(() => rowOf("Referencing: read") >= 0);
			terminal.write("\r");
			await until(() => delivered !== undefined && rowOf("Follow-up received.") >= 0);
			expect(inDetails(nextPath)).toBe(true);
			expect(inDetails("Following live")).toBe(true);
			click(
				nextPath,
				screen().findIndex(line => line.slice(0, split).includes(nextPath)),
			);
			await until(() => rowOf("Pinned: read") >= 0);
			terminal.write("\x1b[20~"); // F9
			await until(() => inDetails("Following live"));
			expect(rowOf("Referencing: read")).toBe(-1);
			expect(delivered).toMatch(/\[reply to [\w.-]+ at \d\d:\d\d:/);
			expect(delivered).toContain("Tool: read");
			expect(delivered).toContain(path);
			expect(delivered).toContain("Output (error):");
			expect(delivered).toContain(reason);
			capture("4. Pressed F10 to reattach, then Enter to send. The composer chip is gone.");
			if (Bun.env.TRAILCAM_TOOL_REFERENCE_PREVIEW)
				console.log(`\nModel endpoint received this user message:\n${delivered}`);
		} finally {
			proc.kill();
			await proc.exited;
			vt.dispose();
		}
	},
	12_000,
);
