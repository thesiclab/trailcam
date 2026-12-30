import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KittyTerminal, loadModuleSync } from "kitty-vt-wasm";

// A source checkout deliberately cannot resolve a companion. Run against an installed pair whose Essence has
// synthesis v3 (the release after 5.0.0): TRAILCAM_TEST_NATIVE_CLI=<prefix>/node_modules/@thesiclab/trailcam/dist/cli.js
const cli = process.env.TRAILCAM_TEST_NATIVE_CLI;
const wasm = loadModuleSync(Bun.resolveSync("kitty-vt-wasm/kitty-vt.wasm", import.meta.dir));
const preference = "I prefer short summaries.";
const correction = "You should already know this.";

function sse(events: object[]) {
	return new Response(
		events.map(e => `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
		{
			headers: { "Content-Type": "text/event-stream" },
		},
	);
}
function reply(model: string, text: string, readTool?: string) {
	return sse([
		{
			type: "message_start",
			message: {
				id: "msg_view",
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
			content_block: readTool
				? { type: "tool_use", id: "toolu_discover", name: readTool, input: {} }
				: { type: "text", text: "" },
		},
		{
			type: "content_block_delta",
			index: 0,
			delta: readTool
				? { type: "input_json_delta", partial_json: JSON.stringify({ path: "reference.txt", i: "Read reference" }) }
				: { type: "text_delta", text },
		},
		{ type: "content_block_stop", index: 0 },
		{
			type: "message_delta",
			delta: { stop_reason: readTool ? "tool_use" : "end_turn", stop_sequence: null },
			usage: { output_tokens: 3 },
		},
		{ type: "message_stop" },
	]);
}

test.skipIf(!cli || process.platform === "win32")(
	"memory search quotes every match, a learning run shows its outcome, and Changes shows what was learned and from where",
	async () => {
		const scratch = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "trailcam-learned-")));
		const home = join(scratch, "home"),
			cwd = join(scratch, "project");
		await fs.mkdir(home, { mode: 0o700 });
		await fs.mkdir(cwd);
		const model = "chat";
		const models = [{ id: model, name: model, contextWindow: 65536, maxTokens: 2048, reasoning: false }];
		const synthesis: string[] = [];
		const chat: string[] = [];
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				if (req.method === "GET") return Response.json({ object: "list", data: models });
				const body = (await req.json()) as {
					messages: { content: string | { text?: string }[] }[];
					tools?: { name: string }[];
				};
				const read = body.tools?.find(t => /^_?read$/i.test(t.name));
				if (read) {
					chat.push(JSON.stringify(body));
					return reply(model, "Noted.", chat.length === 1 ? read.name : undefined);
				}
				const last = body.messages.at(-1)?.content;
				const text = typeof last === "string" ? last : (last?.[0]?.text ?? "");
				let prompt: { requestHash?: string; targets?: { documentId: string; baseHash: string }[] };
				try {
					prompt = JSON.parse(text);
				} catch {
					return reply(model, "Noted.");
				}
				// A learning (synthesis) request: append the stated preference to the page it is about.
				const target = prompt.targets?.find(t => t.documentId === "landscape:summaries");
				if (!prompt.requestHash || !target) return reply(model, "Noted.");
				synthesis.push(text);
				return reply(
					model,
					JSON.stringify({
						schemaVersion: 2,
						requestHash: prompt.requestHash,
						edits: [
							{
								documentId: target.documentId,
								baseHash: target.baseHash,
								append: preference,
								reason: "The person asked for short summaries.",
							},
						],
					}),
				);
			},
		});
		await Bun.write(
			join(home, ".trailcam/agent/models.yml"),
			JSON.stringify({
				providers: {
					anthropic: { baseUrl: server.url.origin, api: "anthropic-messages", type: "vllm", auth: "none", models },
				},
			}),
		);
		await Bun.write(
			join(home, ".trailcam/agent/config.yml"),
			JSON.stringify({ startup: { setupWizard: false, checkUpdate: false }, retry: { enabled: false } }),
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
		const launch = (...extra: string[]) =>
			Bun.spawn(
				[process.execPath, cli!, "--offline", "--no-lsp", "--no-title", "--model", `anthropic/${model}`, ...extra],
				{
					cwd,
					terminal,
					timeout: 50000,
					env: {
						HOME: home,
						PATH: process.env.PATH,
						TERM: "xterm-256color",
						NO_PROXY: "127.0.0.1,localhost",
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
		let proc = launch();
		const screen = () => vt.text();
		async function see(text: string, visible = true, ms = 8000) {
			const timeout = Promise.withResolvers<void>();
			const timer = setTimeout(() => timeout.reject(Error(`Missing ${text}:\n${screen()}`)), ms);
			try {
				while (screen().includes(text) !== visible) {
					if (proc.exitCode !== null || proc.signalCode) throw Error(`Exited waiting for ${text}:\n${screen()}`);
					await Promise.race([change.promise, proc.exited, timeout.promise]);
				}
			} finally {
				clearTimeout(timer);
			}
		}
		async function command(text: string) {
			terminal.write(text);
			await see(text);
			terminal.write("\r");
		}
		/** Move the highlight in the newest menu titled `title` to `label`, then choose it. */
		async function pick(title: string, label: string) {
			await see(title);
			for (let i = 0; i < 32; i++) {
				const rows = screen().split("\n");
				const start = rows.findLastIndex(l => l.includes(title));
				const selected = rows
					.slice(start + 1)
					.map(l => l.trim().replace(/^[│┃|]\s*/, ""))
					.find(l => /^[❯>●]\s/.test(l));
				if (selected?.includes(label)) return terminal.write("\r");
				terminal.write("\x1b[B");
				await Promise.race([change.promise, proc.exited]);
			}
			throw Error(`No option ${label} in ${title}:\n${screen()}`);
		}
		async function capture(name: string) {
			if (process.env.TRAILCAM_TEST_SCREEN_DIR)
				await Bun.write(join(process.env.TRAILCAM_TEST_SCREEN_DIR, `${name}.txt`), screen());
		}
		try {
			await see("Essence is on.", true, 20000);
			terminal.write("\r");
			await see("Essence is on.", false);
			// Then it asks once which model picks the memory page; filter the list down to "Off".
			await see("Which model picks the memory page");
			terminal.write("word ranking");
			await see("Off: word ranking alone");
			await see("1 of 1 (");
			terminal.write("\r");
			await see("Which model picks the memory page", false);
			await see("Open Chats");
			terminal.write("\x1bOS"); // F4: commands belong to Chat.
			const store = join(home, ".trailcam-essence/default/essence-store");
			const fixture = (name: string, text: string) => fs.writeFile(join(store, name), text, { mode: 0o600 });
			// Two notes that disagree about the deadline; search must show both, in place.
			await fixture("landscapes/orchard.md", "# Orchard\nTriggers: apple\n\n## Now\nThe deadline is Friday.\n");
			await fixture("landscapes/summaries.md", "# Summaries\nTriggers: summaries\n\n## Now\nOne page each.\n");
			const portrait = await fs.readFile(join(store, "portrait.md"), "utf8");
			await fixture("sketchbook/2024-02.md", "# February field notes\n\n## Week 2\nDeadline moved to Monday.\n");

			// 1. Search memory: exact quotes by file and section, and a plain "no match".
			await command("/essence search");
			await see("Search memory • a word or phrase");
			terminal.write("deadline\r");
			await see("Exact quotes for “deadline”, by file and section:");
			await see("landscapes/orchard.md § Now");
			await see("line 5: The deadline is Friday.");
			await see("sketchbook/2024-02.md § Week 2");
			await see("line 4: Deadline moved to Monday.");
			await see("Found in 2 places. They may disagree");
			await capture("search-matches");
			terminal.write("/");
			await see("Search memory • a word or phrase");
			terminal.write("kumquat\r");
			await see("No memory matches “kumquat”.");
			await capture("search-no-match");
			terminal.write("\x1b");
			await see("No memory matches", false);

			// Only the read result introduces the orchard. Recall must reach the very next request, not the transcript.
			await Bun.write(join(cwd, "reference.txt"), "Check the apple orchard before harvest.");
			await command(`${correction} ${preference}`);
			await see("Noted.");
			expect(chat).toHaveLength(2);
			expect(chat[0]).not.toContain("The deadline is Friday.");
			expect(chat[1]).toContain("The deadline is Friday.");
			expect(screen()).not.toContain("The deadline is Friday.");

			// 2. A learning run: the range is captured at shutdown and learned on the next launch.
			await command("/quit");
			expect(await proc.exited).toBe(0);
			expect(synthesis).toEqual([]);
			vt.write("\x1b[2J\x1b[H");
			proc = launch("--continue");
			await see("Essence learning: saved · 1 change applied", true, 20000);
			expect(synthesis).toHaveLength(1);
			expect(synthesis[0]).not.toContain(correction);
			expect(synthesis[0]).not.toContain("The deadline is Friday.");
			expect(synthesis[0]).not.toContain("Check the apple orchard");
			await capture("learning-outcome");
			// The card is quiet: the next key press takes it down and still reaches the composer.
			terminal.write("x");
			await see("Essence learning: saved", false);
			terminal.write("\x7f");

			await command("/essence");
			await pick("Essence: on", "Learning");
			await see("Recall misses? 7d: 1 (topic matches: 1), prior 7d: 0");
			await capture("recall-misses");
			terminal.write("\x1b");
			await see("Recall", false);

			// 3. Changes: what was learned, why, and the source conversation read from this computer.
			await command("/essence");
			await pick("Essence: on", "Changes");
			await pick("Essence • Changes", "Learned changes");
			await pick("Essence • Learned changes", "approved ·");
			await see("Outcome: approved (saved)");
			await see("What was learned, and why:");
			await see("Reason: The person asked for short summaries.");
			await see(preference);
			await see("Source conversation (read from this computer):");
			await see(`You: ${correction} ${preference}`);
			await capture("learned-change");
			terminal.write("\x1b");
			expect(await fs.readFile(join(store, "landscapes/summaries.md"), "utf8")).toContain(preference);
			expect(await fs.readFile(join(store, "portrait.md"), "utf8")).toBe(portrait);
		} finally {
			proc.kill();
			await proc.exited;
			await fs.rm(scratch, { recursive: true, force: true });
		}
	},
	90000,
);
