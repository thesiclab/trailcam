import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { KittyTerminal, loadModuleSync } from "kitty-vt-wasm";

// A source checkout deliberately cannot resolve a companion. Run against the installed pair.
const cli = process.env.TRAILCAM_TEST_NATIVE_CLI;
const wasm = loadModuleSync(Bun.resolveSync("kitty-vt-wasm/kitty-vt.wasm", import.meta.dir));
test.skipIf(!cli || process.platform === "win32")(
	"Essence turns itself on, browses and searches locally, edits against the preview, and appends a real sketch",
	async () => {
		const scratch = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "trailcam-memory-")));
		const home = join(scratch, "home"),
			cwd = join(scratch, "project");
		await fs.mkdir(home, { mode: 0o700 });
		await fs.mkdir(cwd);
		const model = "local-observer";
		const models = [{ id: model, name: model, contextWindow: 65536, maxTokens: 1024 }];
		const requests: string[] = [];
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				if (req.method === "GET") return Response.json({ object: "list", data: models });
				requests.push(await req.text());
				const events = [
					{
						type: "message_start",
						message: {
							id: "msg_field",
							type: "message",
							role: "assistant",
							model,
							content: [],
							stop_reason: null,
							stop_sequence: null,
							usage: { input_tokens: 3, output_tokens: 0 },
						},
					},
					{
						type: "content_block_start",
						index: 0,
						content_block: { type: "text", text: "" },
					},
					{
						type: "content_block_delta",
						index: 0,
						delta: { type: "text_delta", text: "Local observation complete." },
					},
					{ type: "content_block_stop", index: 0 },
					{
						type: "message_delta",
						delta: { stop_reason: "end_turn", stop_sequence: null },
						usage: { output_tokens: 3 },
					},
					{ type: "message_stop" },
				];
				return new Response(
					events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
					{ headers: { "Content-Type": "text/event-stream" } },
				);
			},
		});
		await Bun.write(
			join(home, ".trailcam/agent/models.yml"),
			JSON.stringify({
				providers: {
					anthropic: {
						baseUrl: server.url.origin,
						api: "anthropic-messages",
						auth: "none",
						models,
					},
				},
			}),
		);
		await Bun.write(
			join(home, ".trailcam/agent/config.yml"),
			JSON.stringify({ startup: { setupWizard: false, checkUpdate: false } }),
		);
		using vt = KittyTerminal.createSync({ columns: 116, rows: 38, wasm });
		let change = Promise.withResolvers<void>();
		await using terminal = new Bun.Terminal({
			cols: 116,
			rows: 38,
			data(_, bytes) {
				vt.write(bytes);
				change.resolve();
				change = Promise.withResolvers<void>();
			},
		});
		const proc = Bun.spawn(
			[process.execPath, cli!, "--offline", "--no-lsp", "--no-title", "--model", `anthropic/${model}`],
			{
				cwd,
				terminal,
				timeout: 24000,
				env: {
					HOME: home,
					PATH: process.env.PATH,
					TERM: "xterm-256color",
					NO_PROXY: "127.0.0.1,localhost",
					ANTHROPIC_BASE_URL: server.url.origin,
					BUN_CONFIG_NO_INSTALL: "1",
					PI_TUI_NATIVE: "0",
					OMP_TUI_NATIVE: "0",
					XDG_CACHE_HOME: join(home, "cache"),
					XDG_DATA_HOME: join(home, "data"),
					XDG_CONFIG_HOME: join(home, "config"),
					XDG_STATE_HOME: join(home, "state"),
					HTTP_PROXY: "http://127.0.0.1:9",
					HTTPS_PROXY: "http://127.0.0.1:9",
					AWS_EC2_METADATA_DISABLED: "true",
				},
			},
		);
		const screen = () => vt.text();
		async function see(text: string, visible = true) {
			const timeout = Promise.withResolvers<void>();
			const timer = setTimeout(() => timeout.reject(Error(`Missing ${text}:\n${screen()}`)), 4500);
			try {
				while (screen().includes(text) !== visible) {
					if (proc.exitCode !== null || proc.signalCode) throw Error(`Missing ${text}:\n${screen()}`);
					await Promise.race([change.promise, proc.exited, timeout.promise]);
				}
			} finally {
				clearTimeout(timer);
			}
		}
		async function step(text: string, keys: string) {
			await see(text);
			terminal.write(keys);
		}
		async function command(text: string) {
			terminal.write(text);
			await see(text);
			terminal.write("\r");
		}
		async function capture(name: string) {
			if (process.env.TRAILCAM_TEST_SCREEN_DIR)
				await Bun.write(join(process.env.TRAILCAM_TEST_SCREEN_DIR, `${name}.txt`), screen());
		}
		const down = "\x1b[B",
			enter = "\r",
			esc = "\x1b";
		try {
			// The first session with a model turns Essence on and says so once.
			await see("Essence is on.");
			await capture("essence-on");
			terminal.write(enter);
			await see("Essence is on.", false);
			// Then it asks once which model picks the memory page; filter the list down to "Off".
			await see("Which model picks the memory page");
			terminal.write("word ranking");
			await see("❯ Off: word ranking alone");
			terminal.write("\r");
			await see("Which model picks the memory page", false);
			await see("Open Chats");
			terminal.write("\x1bOS"); // F4: commands belong to Chat.
			const profile = join(home, ".trailcam-essence/default");
			await command("/essence browse");
			const store = join(profile, "essence-store");
			await see("Memory browser");
			await capture("browser");
			const fixture = async (name: string, text: string) => fs.writeFile(join(store, name), text, { mode: 0o600 });
			await fixture(
				"landscapes/orchard.md",
				"# Orchard\nTriggers: apple\n\nStrokes: [Water](strokes/water.md)\nBrushes: [Gauge](brushes/gauge.md)\n",
			);
			await fixture("strokes/water.md", "# Water\n\nNever run: touch should-not-exist\n");
			await fixture("brushes/gauge.md", "# Gauge\n\nDescription only\n");
			await fixture(
				"sketchbook/2024-02.md",
				// The newest sketch lines go to chat (recentSketches); an older line deep in the month never does.
				"# February field notes\nNeedle in the orchard\n" + "Ordinary row\n".repeat(1500),
			);
			// Portrait, then Stories, then Landscapes.
			terminal.write(down + down + enter);
			await step("Orchard · landscape:orchard", enter);
			await see("Triggers: apple");
			await capture("landscape");
			await step("l links", "l");
			await see("Open linked description");
			await capture("links");
			terminal.write(enter);
			await see("description only");
			terminal.write("\x1b[27u");
			await see("t edit triggers");
			terminal.write("t");
			await see("one per line");
			terminal.write("tree");
			await step("appletree", "\x11");
			await see("Triggers: appletree");
			expect(await fs.readFile(join(store, "landscapes/orchard.md"), "utf8")).toContain("Triggers: appletree");
			terminal.write("t");
			await see("one per line");
			await fs.appendFile(join(store, "landscapes/orchard.md"), "\nConcurrent user edit.\n");
			terminal.write("z\x11");
			await see("store changed");
			expect(await fs.readFile(join(store, "landscapes/orchard.md"), "utf8")).toContain("Concurrent user edit.");
			expect(requests).toEqual([]);
			await command("/essence context");
			await step("Choose action rules", enter);
			await step("Orchard · landscape:orchard", enter);
			await see("Orchard · landscape:orchard", false);
			await command("Observe the weather.");
			await see("Local observation complete.");
			const firstChat = requests.find(body => body.includes("Observe the weather."));
			expect(firstChat).toContain("Essence memory (your own notes):");
			expect(firstChat).toContain("Concurrent user edit.");
			expect(requests.join("")).not.toContain("Needle in the orchard");
			await command("/essence context");
			await see("Loaded: portrait, landscape:orchard");
			await capture("context");
			terminal.write(esc);
			await see("Loaded: portrait, landscape:orchard", false);
			await command("/essence browse");
			await step("Memory browser", enter);
			await step("· portrait", enter);
			await see("Essence • portrait · page 1");
			await see("The user's name:");
			terminal.write("q");
			await step("Memory browser", esc);
			await see("Memory browser", false);
			await command("/essence sketch");
			await step("Monthly sketches", enter);
			await step("month:2024-02", enter);
			await see("n next");
			terminal.write("n");
			await see("page 2");
			terminal.write("/");
			await see("Search this month");
			terminal.write("needle" + enter);
			await see("Needle in the orchard");
			await capture("month-search");
			terminal.write(esc);
			await see("Append a sketch");
			terminal.write(down + enter);
			await see("Append a timestamped sketch");
			terminal.write("Record the rain gauge.");
			await step("Record the rain gauge.", "\x11");
			await see("↑↓ scroll");
			await see("Record the rain gauge.");
			await capture("sketch");
			const files = await fs.readdir(join(store, "sketchbook"));
			expect(await Promise.all(files.map(f => fs.readFile(join(store, "sketchbook", f), "utf8")))).toContainEqual(
				expect.stringContaining("Record the rain gauge."),
			);
			terminal.write("q");
			await step("Append a sketch", esc);
			await see("Append a sketch", false);
			// The off switch works even without an inspectable store, and keeps the files.
			const receiptFile = join(profile, "essence-consent.json");
			await fs.rename(store, `${store}.offline`);
			await command("/essence");
			await step("Turn Essence off", down.repeat(3) + enter);
			await see("Essence is off.");
			expect(JSON.parse(await fs.readFile(receiptFile, "utf8")).consent).toEqual({ mode: "off" });
			expect((await fs.stat(`${store}.offline`)).isDirectory()).toBe(true);
			expect(await fs.stat(join(cwd, "should-not-exist")).catch(() => undefined)).toBeUndefined();
		} finally {
			proc.kill();
			await proc.exited;
			await fs.rm(scratch, { recursive: true, force: true });
		}
	},
	30000,
);
