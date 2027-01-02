import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { TempDir } from "@thesiclab/trailcam-utils";
import { KittyTerminal, loadModuleSync } from "kitty-vt-wasm";
import { TestDaemon } from "../fixtures/daemon-proc-harness";

const launcher = resolve(import.meta.dir, "../../../../trailcam");
const wasm = loadModuleSync(Bun.resolveSync("kitty-vt-wasm/kitty-vt.wasm", import.meta.dir));

test.skipIf(process.platform === "win32")(
	"open chats keep independent requests and drafts while another chat is still working",
	async () => {
		using tmp = TempDir.createSync("trailcam-workspace-");
		await Bun.write(tmp.join(".local/state/trailcam/item17-declined"), "");
		// History only reopens a chat after the session lease daemon confirms no other window owns it.
		const { daemon } = await TestDaemon.start();
		await using _cleanup = { [Symbol.asyncDispose]: () => daemon.dispose() };
		const home = tmp.path();
		const dir = join(home, ".trailcam", "agent");
		const model = "workspace-test";
		const models = [{ id: model, name: model, contextWindow: 65536, maxTokens: 1024 }];
		const release = Promise.withResolvers<void>();
		let changed = Promise.withResolvers<void>();
		let cedarStarted = false;
		let birchContext = "";
		let submitted: string | undefined;
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			idleTimeout: 45,
			async fetch(request) {
				if (request.method === "GET") return Response.json({ object: "list", data: models });
				const { messages } = (await request.json()) as {
					messages: { role: string; content: string | { text: string }[]; tool_call_id?: string }[];
				};
				const context = JSON.stringify(messages.filter(message => message.role === "user"));
				const birch = context.includes("Check birch 179");
				if (birch) {
					birchContext = context;
				} else if (context.includes("Check cedar 237")) {
					cedarStarted = true;
					changed.resolve();
					changed = Promise.withResolvers<void>();
					await release.promise;
				}
				const answer = birch
					? context.includes("Use the blue label")
						? "Blue recorded."
						: "Birch answered.\n\nWhich label should birch use?"
					: "Cedar answered.";
				const review = context.includes("Review fixture samples");
				const reply = messages.findLast(m => m.role === "tool" && m.tool_call_id === "fixture-form");
				if (review && reply)
					submitted =
						typeof reply.content === "string" ? reply.content : reply.content.map(block => block.text).join("\n");
				const ask = review && !reply;
				const call = {
					index: 0,
					id: "fixture-form",
					type: "function",
					function: {
						name: "ask",
						arguments: JSON.stringify({
							html: `<form><fieldset><legend>Birch label?</legend>
								<label><input type="radio" name="birch" value="amber" checked>Amber</label>
								<label><input type="radio" name="birch" value="red">Red</label></fieldset>
								<label>Cedar label?<input name="cedar" placeholder="Label for cedar"></label></form>`,
						}),
					},
				};
				const chunk = {
					id: "reply",
					object: "chat.completion.chunk",
					model,
					choices: [
						{
							index: 0,
							delta: ask
								? { role: "assistant", tool_calls: [call] }
								: { content: review ? "Sample labels received." : answer },
							finish_reason: ask ? "tool_calls" : "stop",
						},
					],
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
				tui: { mouse: true, exitTranscript: false },
				retry: { enabled: false },
			}),
		);
		const rows = 36;
		using vt = KittyTerminal.createSync({ columns: 140, rows, wasm });
		let transition: { bytes: string; lostFrame: boolean } | undefined;
		await using terminal = new Bun.Terminal({
			cols: 140,
			rows,
			data(_term, bytes) {
				vt.write(bytes);
				if (transition) {
					transition.bytes += Buffer.from(bytes).toString("latin1");
					transition.lostFrame ||= vt.isMainScreen || !screen().some(line => line.trim());
				}
				changed.resolve();
				changed = Promise.withResolvers<void>();
			},
		});
		vt.onOutput = reply => terminal.write(reply);
		const proc = Bun.spawn([launcher, "--offline", "--no-lsp"], {
			cwd: home,
			terminal,
			timeout: 65_000,
			env: {
				HOME: home,
				OMP_DAEMON_DIR: daemon.dir,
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
		const capture = async (name: string) => {
			if (process.env.TRAILCAM_TEST_SCREEN_DIR) {
				if (name === "waiting")
					await Bun.write(
						join(process.env.TRAILCAM_TEST_SCREEN_DIR, "kiosk-waiting.ansi"),
						vt.dump({ ansi: true }),
					);
				await Bun.write(
					join(process.env.TRAILCAM_TEST_SCREEN_DIR, `kiosk-${name}.txt`),
					screen().join("\n") + "\n",
				);
			}
		};
		const has = (text: string) => screen().some(line => line.includes(text));
		const headerName = () => screen()[0]!.split("TRAILCAM  ")[1]?.split("  ")[0];
		// The spawn timeout ends a stuck run; the wait then reports the screen it stopped on.
		async function until(ok: () => boolean, what: string) {
			const deadline = AbortSignal.timeout(12_000);
			const expired = new Promise<void>(resolve => deadline.addEventListener("abort", () => resolve()));
			while (!ok()) {
				if (deadline.aborted || proc.exitCode !== null || proc.signalCode)
					throw new Error(`Missing ${what} (exit ${proc.exitCode}):\n${screen().join("\n")}`);
				await Promise.race([changed.promise, proc.exited, expired]);
			}
		}
		async function switchChat(key: string, ready: () => boolean, what: string) {
			transition = { bytes: "", lostFrame: false };
			terminal.write(key);
			await until(ready, what);
			// A leave and re-entry can land in the same PTY read and disappear from the final snapshot.
			expect(transition.bytes).not.toMatch(/\x1b\[\?1049[hl]|\x1b\[[23]J/);
			expect(transition.lostFrame).toBe(false);
			expect(vt.mode(2004)).toBe(1);
			const { bytes } = transition;
			transition = undefined;
			return bytes;
		}
		try {
			await until(() => has("Open Chats") && has("current chat"), "Home");
			const currentRow = screen().find(line => line.includes("current chat"))!;
			terminal.write("\r");
			await until(() => has("switch chats"), "the first composer");
			const cedarName = headerName();
			expect(cedarName).toMatch(/^[A-Z][a-z]+$/);
			expect(currentRow).toContain(`✓ ${cedarName} `);
			terminal.write("Check cedar 237\r");
			await until(() => cedarStarted, "the first request");
			terminal.write("cedar draft");
			await until(() => has("cedar draft"), "the first draft");
			await switchChat(
				"\x1b[15;2~",
				() => has("switch chats") && has("running") && has("idle") && !has("cedar draft"),
				"a fresh composer beside the running chat",
			);
			const birchName = headerName();
			expect(birchName).toMatch(/^[A-Z][a-z]+$/);
			terminal.write("Check birch 179\r");
			await until(() => has("Birch answered."), "the second answer before releasing the first");
			expect(headerName()).toBe(birchName);
			expect(birchContext).toContain("Check birch 179");
			expect(birchContext).not.toContain("Check cedar 237");
			expect(birchContext).not.toContain("cedar draft");
			terminal.write("birch draft");
			await until(() => has("birch draft"), "the second draft");
			release.resolve();
			await switchChat(
				"\x1b[18;2~",
				() => has("Cedar answered.") && has("cedar draft"),
				"the first answer and draft",
			);
			expect(has("birch draft")).toBe(false);
			expect(headerName()).toBe(cedarName);
			await switchChat(
				"\x1b[19;2~",
				() => has("Birch answered.") && has("birch draft"),
				"the second answer and draft",
			);
			expect(has("cedar draft")).toBe(false);

			// Quit only the sibling. Reopening it from History restores the transcript, not its draft.
			terminal.write("\x03");
			await until(() => !has("birch draft"), "an empty composer");
			const closing = await switchChat(
				"/quit\r",
				() => has("cedar draft"),
				"the original chat after its sibling closes",
			);
			expect(closing).toContain("\x1b[23;2t"); // The title it saved at its start.
			expect(closing).not.toContain("Resume this session with");
			terminal.write("\x03");
			await until(() => !has("cedar draft"), "an empty composer for Home navigation");
			terminal.write("\x1bOS"); // F4
			await until(() => has("History") && has("Birch answered."), "the saved sibling in History");
			terminal.write("\x1b[B\r");
			await until(
				() => has("Check birch 179") && has("Birch answered.") && has("switch chats"),
				"the reopened transcript",
			);
			expect(has("birch draft")).toBe(false);
			expect(headerName()).toBe(birchName);
			terminal.write("/rename Field Notes\r");
			await until(() => headerName() === "Field Notes", "the manually renamed chat");

			// The root Kiosk visits an existing child, returns without answering and resumes it after close.
			const kiosk = () => has("Waiting on you") && has("In flight") && has("Finished");
			const back = "\x1b[1;2S"; // Shift+F4
			terminal.write("\x1b[18;2~");
			await until(() => has("Cedar answered."), "the original workspace owner");
			terminal.write("\x1bOR"); // F3: fold the Forest before entering Kiosk.
			await until(() => has("Cedar answered.") && !has("▀▀▀"), "the folded Forest");
			terminal.write(back);
			await until(() => kiosk() && has("Field Notes") && has("No unanswered questions."), "the root board");
			expect(has("Which label should birch use?")).toBe(false);
			await capture("root");
			const labelRow = screen().findIndex(
				(line, i) => i > 0 && line.includes("Field Notes") && line.includes(cedarName!),
			);
			expect(labelRow).toBeGreaterThan(0);
			const labelCol = screen()[labelRow]!.indexOf("Field Notes") + 1;
			terminal.write(`\x1b[<0;${labelCol};${labelRow + 1}M\x1b[<0;${labelCol};${labelRow + 1}m`);
			await until(() => kiosk() && has("Which label should birch use?"), "the picked chat’s question");
			expect(headerName()).toBe(cedarName); // Browsing did not activate the other CLI.
			terminal.write("\x1b[18~"); // F7 returns to the previous board.
			await until(() => kiosk() && has("No unanswered questions."), "keyboard pick of the root board");
			expect(has("Which label should birch use?")).toBe(false);
			terminal.write("\x1b[19~");
			await until(() => kiosk() && has("Which label should birch use?"), "keyboard pick of the sibling board");
			expect(has("▀▀▀")).toBe(false);
			expect(has("1 question waiting below")).toBe(true);
			expect(has("ALL QUIET")).toBe(false);
			terminal.write("\x1bOR");
			await until(() => has("▀▀▀"), "the open chat landscape");
			await capture("waiting");
			terminal.write("\x1bOR");
			await until(() => !has("▀▀▀"), "the folded landscape again");
			const y = screen().findIndex(line => line.includes("Which label should birch use?"));
			const x = screen()[y]!.indexOf("Which label") + 1;
			terminal.write(`\x1b[<0;${x};${y + 1}M\x1b[<0;${x};${y + 1}m`);
			await until(
				() => !kiosk() && has("Replying to: Which label should birch use?"),
				"a click selecting the existing chat",
			);
			expect(has("▀▀▀")).toBe(false);
			terminal.write(back);
			await until(() => kiosk() && has("Which label should birch use?"), "return without answering");
			expect(has("▀▀▀")).toBe(false);
			terminal.write("\r");
			await until(
				() => !kiosk() && has("Replying to: Which label should birch use?"),
				"Enter selecting the question again",
			);
			// A quoted composer intentionally treats slash text as a literal reply: clear its target first.
			terminal.write("\x1b");
			await until(() => !has("Replying to:"), "the quote cleared");
			terminal.write("/quit\r");
			await until(() => !has("Birch answered.") && (has("Cedar answered.") || kiosk()), "the child closing");
			terminal.write(back);
			await until(() => kiosk() && has("Saved chats"), "the closed sibling in saved chats");
			terminal.write("s");
			await until(() => kiosk() && has("Which label should birch use?"), "the closed chat's exact question");
			terminal.write("\r");
			await until(() => !kiosk() && has("Replying to: Which label should birch use?"), "the resumed question");
			expect(headerName()).toBe("Field Notes");
			await capture("resumed");
			terminal.write("Use the blue label\r");
			await until(() => has("Blue recorded."), "the accepted reply in the resumed child");
			expect(headerName()).toBe("Field Notes");
			terminal.write(back);
			await until(
				() => kiosk() && has("No unanswered questions.") && !has("Which label should birch use?"),
				"the cleared question",
			);
			expect(has("▀▀▀")).toBe(false);
			expect(has("1 question waiting below")).toBe(false);
			await capture("answered");
			terminal.write("\x1b[1;2Q"); // Shift+F2: return to Chat before switching conversations.
			await until(() => has("Cedar answered.") && !kiosk(), "the original chat after Kiosk");
			terminal.write("\x1b[19;2~"); // Back to the resumed child for the exit checks.
			await until(() => has("Blue recorded.") && !kiosk(), "the resumed child after answering");
			terminal.write("Review fixture samples\r");
			await until(
				() => has("Birch label?") && has("Cedar label?") && has("1 of 2 answered"),
				"both questions on one form",
			);
			await capture("multi-question-form");
			expect(submitted).toBeUndefined(); // A preselected radio is not a submitted answer.
			terminal.write("\x1b[1;5C"); // Ctrl+Right leaves the waiting form for the next tab.
			await until(() => kiosk(), "Kiosk while the form waits");
			terminal.write("\x1b[1;5D"); // Ctrl+Left
			await until(() => !kiosk() && has("Birch label?") && has("1 of 2 answered"), "the form, still unanswered");
			expect(submitted).toBeUndefined();
			terminal.write("\x1b[1;3D"); // Alt+Left
			await until(() => has("Cedar answered.") && !has("Birch label?"), "the other chat");
			terminal.write(back);
			await until(() => kiosk() && has("Field Notes"), "the live picker");
			terminal.write("\x1b[19~"); // F8 selects the Field Notes board without leaving the root CLI.
			await until(
				() => kiosk() && has("Birch label?") && has("Cedar label?"),
				"both fields still pending on the other chat's Kiosk",
			);
			expect(headerName()).toBe(cedarName);
			const row = screen().findLastIndex(line => line.includes("Cedar label?"));
			const col = screen()[row]!.indexOf("Cedar label?") + 1;
			terminal.write(`\x1b[<0;${col};${row + 1}M\x1b[<0;${col};${row + 1}m`);
			await until(
				() => !kiosk() && has("Label for cedar") && has("1 of 2 answered"),
				"the chosen field with the first answer preserved",
			);
			expect(headerName()).toBe("Field Notes");
			expect(submitted).toBeUndefined();
			terminal.write("green\r"); // Advance to Submit without sending.
			await until(() => has("2 of 2 answered") && has("❯ Submit"), "the completed form waiting for submission");
			expect(submitted).toBeUndefined();
			terminal.write("\r");
			await until(() => has("Sample labels received."), "both answers returned to the model");
			expect(submitted).toMatch(/"birch"\s*:\s*"amber"/);
			expect(submitted).toMatch(/"cedar"\s*:\s*"green"/);
			terminal.write("/quit\r");
			await until(() => has("Cedar answered.") && !has("Birch answered."), "the original chat after History closes");
			terminal.write("/quit\r");
			expect(await proc.exited).toBe(0);
			expect(vt.isMainScreen).toBe(true);
			expect(vt.dump({ history: true })).not.toContain("Cedar answered.");
			expect(vt.mode(2004)).toBe(0);
			expect(vt.keyEncodingFlags).toBe(0);
		} finally {
			release.resolve();
			proc.kill();
			await proc.exited;
		}
	},
	75_000,
);
