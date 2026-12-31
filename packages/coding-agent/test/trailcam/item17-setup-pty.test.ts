import { expect, test } from "bun:test";
import { chmod, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { TempDir } from "@thesiclab/trailcam-utils";
import { KittyTerminal, loadModuleSync } from "kitty-vt-wasm";

const launcher = resolve(import.meta.dir, "../../../../trailcam");
const wasm = loadModuleSync(Bun.resolveSync("kitty-vt-wasm/kitty-vt.wasm", import.meta.dir));
const supported = process.platform === "linux" && process.arch === "x64" && existsSync("/run/systemd/system");

/** A stand-in for `item17 install --no-browser`: the documented steps, with a password prompt on the terminal. */
const installer = `
const [action, ...args] = process.argv.slice(2);
if (action === "status") {
  console.log(JSON.stringify({ schema: 1, installed: false, components: {} }));
  process.exit(0);
}
if (action !== "install" || args.join(" ") !== "--client trailcam --no-browser") process.exit(2);
const { appendFileSync } = require("node:fs");
const token = "fixture-token";
let state = { seq: 1, screen: "welcome", data: {}, log: [], client: "Trailcam", final: false, notice: "Beta software." };
const show = (screen, data = {}, more = {}) => { state = { ...state, seq: state.seq + 1, screen, data, ...more }; };
async function answered(choice) {
  if (state.screen === "welcome") return show("keys", { findings: [{ path: "~/hidden-project/.env", line: 2, type: "environment" }] });
  if (state.screen === "keys") return show("password", { what: "install" });
  if (state.screen !== "password") return;
  show("working", { what: "install", pkexec: false });
  const ask = "stty -echo </dev/tty; printf 'Fixture password: ' >/dev/tty; IFS= read -r a </dev/tty; stty echo </dev/tty; [ \\"$a\\" = typed-password ]";
  const ok = (await Bun.spawn(["/bin/sh", "-c", ask]).exited) === 0;
  show(ok ? "done" : "stopped", { phone: false, keys: 1, undo: "/undo" }, { final: true, log: ["==> done"] });
  setTimeout(() => process.exit(0), 1500);
}
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const { pathname, origin } = new URL(request.url);
    if (pathname === "/s/" + token + "/state") return Response.json(state);
    if (pathname !== "/s/" + token + "/answer" || request.headers.get("origin") !== origin) return new Response(null, { status: 403 });
    const { seq, choice } = await request.json();
    if (seq !== state.seq) return new Response(null, { status: 409 });
    appendFileSync(process.env.ITEM17_TEST_CALLS, state.screen + " " + choice + "\\n");
    void answered(choice);
    return Response.json({});
  },
});
console.log("Item 17 setup steps: http://127.0.0.1:" + server.port + "/s/" + token + "/");
`;

test.skipIf(!supported)(
	"/item17 install shows the steps beside a working chat, hands over the terminal for the password and tells the agent no secret",
	async () => {
		using tmp = TempDir.createSync("trailcam-item17-setup-");
		const home = tmp.path();
		const bin = join(home, ".local/bin");
		await mkdir(bin, { recursive: true });
		await Bun.write(join(home, "installer.js"), installer);
		const cli = join(bin, "item17");
		await Bun.write(cli, `#!/bin/sh\nexec '${process.execPath}' '${join(home, "installer.js")}' "$@"\n`);
		await chmod(cli, 0o700);
		const calls = join(home, "calls");
		const state = join(home, ".local/state");
		await Bun.write(join(state, "trailcam/item17-declined"), "");

		const asked: string[] = [];
		using model = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				const body = await request.text();
				// Trailcam also checks the model with questions of its own; those are not about setup.
				if (body.includes("item17-setup")) asked.push(body);
				const chunk = (delta: object, finish: string | null) =>
					`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
				return new Response(
					`${chunk({ role: "assistant", content: `Explained ${asked.length}.` }, null)}${chunk({}, "stop")}data: [DONE]\n\n`,
					{ headers: { "content-type": "text/event-stream" } },
				);
			},
		});
		await Bun.write(
			join(home, ".trailcam/agent/models.yml"),
			JSON.stringify({
				providers: {
					loopback: {
						baseUrl: `http://127.0.0.1:${model.port}/v1`,
						api: "openai-completions",
						auth: "none",
						models: [{ id: "fixture", name: "fixture", contextWindow: 65536, maxTokens: 1024 }],
					},
				},
			}),
		);
		await Bun.write(
			join(home, ".trailcam/agent/config.yml"),
			JSON.stringify({
				modelRoles: { default: "loopback/fixture" },
				startup: { checkUpdate: false, setupWizard: false },
			}),
		);
		using vt = KittyTerminal.createSync({ columns: 126, rows: 44, wasm });
		let changed = Promise.withResolvers<void>();
		let output = "";
		const decoder = new TextDecoder();
		await using terminal = new Bun.Terminal({
			cols: 126,
			rows: 44,
			data(_tty, bytes) {
				vt.write(bytes);
				output += decoder.decode(bytes, { stream: true });
				changed.resolve();
				changed = Promise.withResolvers<void>();
			},
		});
		const proc = Bun.spawn(
			[
				"script",
				"-qefc",
				'exec "$SETUP_TEST_LAUNCHER" --no-session --no-lsp --no-title --prepaint=off',
				"/dev/null",
			],
			{
				cwd: home,
				terminal,
				timeout: 40_000,
				env: {
					HOME: home,
					XDG_STATE_HOME: state,
					SHELL: "/bin/sh",
					SETUP_TEST_LAUNCHER: launcher,
					PATH: process.env.PATH,
					TERM: "xterm-256color",
					COLORTERM: "truecolor",
					PI_TUI_NATIVE: "0",
					OMP_TUI_NATIVE: "0",
					TRAILCAM_NO_ESSENCE: "1",
					BUN_CONFIG_NO_INSTALL: "1",
					AWS_EC2_METADATA_DISABLED: "true",
					ITEM17_TEST_CALLS: calls,
				},
			},
		);
		async function until(what: string, ready: () => boolean) {
			while (!ready()) {
				if (proc.exitCode !== null || proc.signalCode) throw new Error(`Missing ${what}:\n${vt.text()}`);
				await Promise.race([changed.promise, proc.exited, Bun.sleep(100)]);
			}
		}
		const see = (text: string) => until(text, () => vt.text().includes(text));
		try {
			await see("Open Chats");
			terminal.write("\x1bOS");
			terminal.write("/item17 install\r");
			await see("Set up Item 17 on this computer");
			// The agent explains the step without being asked.
			await see("Explained 1.");

			// Typing stays in the chat, and Enter there presses no button.
			terminal.write("still typing");
			await see("still typing");
			expect(existsSync(calls)).toBe(false);

			terminal.write("\x1b[17;2~\r");
			await see("Keys saved in plain files");
			await see("~/hidden-project/.env:2");
			terminal.write("\r");
			await see("Your password, in the terminal");
			expect(vt.text()).toContain("still typing");
			terminal.write("\r");
			await until("password prompt", () => output.includes("Fixture password:"));
			terminal.write("typed-password\r");
			await see("Item 17 is set up");
			await until("the last step at the agent", () => asked.some(body => body.includes("Item 17 is set up")));

			expect(await Bun.file(calls).text()).toBe("welcome yes\nkeys leave\npassword yes\n");
			const told = asked.join("\n");
			expect(told).toContain("1 × service key");
			for (const secret of ["hidden-project", "typed-password", "fixture-token"]) expect(told).not.toContain(secret);
			expect(output).not.toContain("typed-password");
			expect(output).not.toContain("fixture-token");
		} finally {
			proc.kill();
			await proc.exited;
		}
	},
	45_000,
);
