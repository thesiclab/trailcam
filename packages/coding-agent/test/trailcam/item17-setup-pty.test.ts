import { expect, test } from "bun:test";
import { chmod, mkdir } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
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
const end = (screen, data = {}) => {
  show(screen, data, { final: true });
  setTimeout(() => { appendFileSync(process.env.ITEM17_TEST_CALLS, "exit\\n"); process.exit(screen === "done" ? 0 : 3); }, 1500);
};
process.on("SIGINT", () => end("stopped"));
async function answered(choice) {
  if (state.screen === "failed" && choice === "no") {
    // As the real one: the same step once more, now final.
    state = { ...state, seq: state.seq + 1, final: true };
    return setTimeout(() => process.exit(1), 1500);
  }
  if (state.screen === "welcome") await Bun.sleep(Number(process.env.ITEM17_TEST_DELAY));
  if (state.screen === "welcome") return show("keys", { findings: [{ path: "~/hidden-project/.env", line: 2, type: "environment" }] });
  if (state.screen === "password" && choice === "no") return end("stopped");
  if (state.screen !== "password") {
    show("working", { what: "install", pkexec: false });
    await Bun.sleep(1200);
    return show("password", { what: "install" });
  }
  show("working", { what: "install", pkexec: false });
  const ask = "stty -echo </dev/tty; printf 'Fixture password: ' >/dev/tty; IFS= read -r a </dev/tty; stty echo </dev/tty; [ \\"$a\\" = typed-password ]";
  const ok = (await Bun.spawn(["/bin/sh", "-c", ask]).exited) === 0;
  if (state.final) return;
  if (ok) end("done", { phone: false, keys: 1, undo: "/undo" });
  else show("failed", { what: "install" }, { log: ["fixture log line"] });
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

/** The real Trailcam screen with the stand-in installer and a model that answers every notice. */
async function open(stack: AsyncDisposableStack, flags = "--no-session", delay = 0) {
	const tmp = stack.use(TempDir.createSync("trailcam-item17-setup-"));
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
	const model = stack.use(
		Bun.serve({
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
		}),
	);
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
	const vt = stack.use(KittyTerminal.createSync({ columns: 126, rows: 44, wasm }));
	let changed = Promise.withResolvers<void>();
	let output = "";
	const decoder = new TextDecoder();
	const terminal = stack.use(
		new Bun.Terminal({
			cols: 126,
			rows: 44,
			data(_tty, bytes) {
				vt.write(bytes);
				output += decoder.decode(bytes, { stream: true });
				changed.resolve();
				changed = Promise.withResolvers<void>();
			},
		}),
	);
	const proc = Bun.spawn(
		["script", "-qefc", `exec "$SETUP_TEST_LAUNCHER" ${flags} --no-lsp --no-title --prepaint=off`, "/dev/null"],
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
				ITEM17_TEST_DELAY: String(delay),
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
	stack.defer(async () => {
		proc.kill();
		await proc.exited;
	});
	const pressed = () => (existsSync(calls) ? readFileSync(calls, "utf8") : "");
	/** Longer than the time in which a second Enter does not count. */
	const enter = async () => {
		await Bun.sleep(1000);
		terminal.write("\r");
	};
	await see("Open Chats");
	terminal.write("\x1bOS");
	return { asked, enter, output: () => output, pressed, proc, see, terminal, until, vt };
}

const TO_BUTTONS = "\x1b[17;2~";

test.skipIf(!supported)(
	"/item17 install shows the steps beside a working chat, hands over the terminal for the password and tells the agent no secret",
	async () => {
		await using stack = new AsyncDisposableStack();
		const { asked, enter, output, pressed, see, terminal, until, vt } = await open(stack);
		terminal.write("/item17 install\r");
		await see("Set up Item 17 on this computer");
		// The agent explains the step without being asked.
		await see("Explained 1.");

		// Typing stays in the chat, and Enter there presses no button.
		terminal.write("still typing");
		await see("still typing");
		expect(pressed()).toBe("");

		// A held Enter presses the button once, not the ones of the steps that follow.
		await Bun.sleep(1000);
		terminal.write(`${TO_BUTTONS}\r`);
		// Keyboards wait before they repeat.
		await Bun.sleep(650);
		for (let i = 0; i < 20; i++) {
			terminal.write("\r");
			await Bun.sleep(100);
		}
		await see("Keys saved in plain files");
		await see("~/hidden-project/.env:2");
		expect(pressed()).toBe("welcome yes\n");
		await enter();
		await see("Setting up Item 17");
		await see("Your password, in the terminal");
		expect(vt.text()).toContain("still typing");

		// After a wrong password the keys belong to the chat again.
		terminal.write(TO_BUTTONS);
		await enter();
		await until("password prompt", () => output().includes("Fixture password:"));
		terminal.write("wrong\r");
		await see("That step didn't work");
		terminal.write(" and on");
		await see("still typing and on");
		expect(pressed()).toBe("welcome yes\nkeys leave\npassword yes\n");

		terminal.write(TO_BUTTONS);
		await enter();
		await see("Your password, in the terminal");
		const before = output().length;
		terminal.write(TO_BUTTONS);
		await enter();
		await until("second prompt", () => output().slice(before).includes("Fixture password:"));
		terminal.write("typed-password\r");
		await see("Item 17 is set up");
		// Close only shows once the installer has ended, so it cannot interrupt it.
		expect(pressed()).toBe("welcome yes\nkeys leave\npassword yes\nfailed again\npassword yes\nexit\n");
		await until("the last step at the agent", () => asked.some(body => body.includes("Item 17 is set up")));

		const told = asked.join("\n");
		expect(told).toContain("1 × service key");
		for (const secret of ["hidden-project", "typed-password", "fixture-token"]) expect(told).not.toContain(secret);
		expect(output()).not.toContain("typed-password");
		expect(output()).not.toContain("fixture-token");
	},
	45_000,
);

test.skipIf(!supported)(
	"Ctrl+C at the password prompt stops setup and keeps the chat",
	async () => {
		await using stack = new AsyncDisposableStack();
		const { enter, output, proc, see, terminal, until } = await open(stack);
		terminal.write("/item17 install\r");
		await see("Set up Item 17 on this computer");
		terminal.write(TO_BUTTONS);
		await enter();
		await see("Keys saved in plain files");
		await enter();
		await see("Your password, in the terminal");
		terminal.write(TO_BUTTONS);
		await enter();
		await until("password prompt", () => output().includes("Fixture password:"));
		terminal.write("\x03");
		await see("Setup stopped where you asked");
		terminal.write("the chat goes on");
		await see("the chat goes on");
		expect(proc.exitCode).toBeNull();
	},
	45_000,
);

test.skipIf(!supported)(
	"a chat that shares its terminal never asks for the password",
	async () => {
		await using stack = new AsyncDisposableStack();
		// Chats without saved sessions cannot open a second one.
		const { enter, output, pressed, see, terminal, until, vt } = await open(stack, "");
		const name = () => /TRAILCAM +(\S+)/.exec(vt.text())?.[1];
		await until("the first chat", () => name() !== undefined);
		const first = name();
		terminal.write("\x1b[15;2~");
		await until("the second chat", () => name() !== undefined && name() !== first);
		// Its first frame is there before it reads keys: type until the text shows, then send it once.
		while (!vt.text().includes("/item17 install")) {
			terminal.write("\x15/item17 install");
			await Bun.sleep(500);
		}
		terminal.write("\r");
		await see("Set up Item 17 on this computer");
		terminal.write(TO_BUTTONS);
		await enter();
		await see("Keys saved in plain files");
		await enter();
		await see("This chat can't ask for your password");
		terminal.write(TO_BUTTONS);
		await enter();
		await see("Setup stopped where you asked");
		expect(pressed()).toBe("welcome yes\nkeys leave\npassword no\nexit\n");
		expect(output()).not.toContain("Fixture password:");
	},
	45_000,
);

test.skipIf(!supported)(
	"a button press costs the chat no keys, presses nothing on the next step, and Stop after a failure can be closed",
	async () => {
		await using stack = new AsyncDisposableStack();
		const { asked, enter, output, pressed, see, terminal, until, vt } = await open(stack, "--no-session", 1500);
		terminal.write("/item17 install\r");
		await see("Set up Item 17 on this computer");
		terminal.write(TO_BUTTONS);
		await enter();
		// The next step takes its time; an Enter that is held as it shows was not meant for it.
		await see("Keys saved in plain files");
		for (let i = 0; i < 15; i++) {
			terminal.write("\r");
			await Bun.sleep(100);
		}
		expect(pressed()).toBe("welcome yes\n");

		await enter();
		await see("Setting up Item 17");
		for (const key of "i am on my way") {
			terminal.write(key);
			await Bun.sleep(60);
		}
		await see("i am on my way");

		await see("Your password, in the terminal");
		terminal.write(TO_BUTTONS);
		await enter();
		await until("password prompt", () => output().includes("Fixture password:"));
		terminal.write("wrong\r");
		await see("That step didn't work");
		await see("[ Stop ]");
		// The agent gets the log once, however often the button is pressed.
		const logs = () => asked.at(-1)?.split("fixture log line").length ?? 0;
		expect(logs()).toBe(1);
		terminal.write(`${TO_BUTTONS}\x1b[C`);
		await enter();
		await until("the log at the agent", () => logs() > 1);
		await enter();
		await Bun.sleep(700);
		expect(logs()).toBe(2);
		terminal.write("\x1b[C");
		await enter();
		await see("[ Close ]");
		expect(vt.text()).not.toContain("[ Try again ]");
		await enter();
		await until("the panel to close", () => !vt.text().includes("Item 17 setup ·"));
		expect(pressed()).toBe("welcome yes\nkeys leave\npassword yes\nfailed no\n");
	},
	45_000,
);

test.skipIf(!supported)(
	"a double click presses one button, not the one that takes its place",
	async () => {
		await using stack = new AsyncDisposableStack();
		const { pressed, see, terminal, vt } = await open(stack);
		terminal.write("/item17 install\r");
		await see("[ Start ]");
		await Bun.sleep(1000);
		const lines = vt.text().split("\n");
		const row = lines.findIndex(line => line.includes("[ Start ]"));
		const at = `${lines[row]!.indexOf("[ Start ]") + 4};${row + 1}`;
		const click = `\x1b[<0;${at}M\x1b[<0;${at}m`;
		terminal.write(click);
		await see("Keys saved in plain files");
		terminal.write(click);
		await Bun.sleep(1200);
		expect(pressed()).toBe("welcome yes\n");
		// A click of its own counts.
		terminal.write(click);
		await see("Your password, in the terminal");
		expect(pressed()).toBe("welcome yes\nkeys leave\n");
	},
	45_000,
);
