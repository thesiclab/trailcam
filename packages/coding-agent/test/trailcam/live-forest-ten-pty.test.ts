import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { TempDir } from "@thesiclab/trailcam-utils";
import { KittyTerminal, loadModuleSync } from "kitty-vt-wasm";

const wasm = loadModuleSync(Bun.resolveSync("kitty-vt-wasm/kitty-vt.wasm", import.meta.dir));

// The active chat's title must also be on the tree beside the previous chat.
// Two new chats can legitimately draw the same first name.
function besideNewChat(screen: string, previous: string): boolean {
	const [header, ...rows] = screen.split("\n");
	const name = /\bTRAILCAM  ([A-Z][a-z]+)(?:  |$)/.exec(header!)?.[1];
	return (
		!!name &&
		screen.includes("switch chats") &&
		rows.some(row => {
			const trees = row.trim().split(/ {2,}/);
			return trees.some((tree, i) => tree === previous && trees[i + 1] === name);
		})
	);
}

type Screen = {
	openChat(): Promise<string>;
	resize(cols: number, rows: number): void;
	key(bytes: string): void;
	text(): string;
	see(check: (text: string) => boolean, label: string): Promise<void>;
};
async function inWorkspace(home: string, baseUrl: string, args: string[], run: (screen: Screen) => Promise<void>) {
	const agent = join(home, ".trailcam", "agent");
	await Bun.write(
		join(agent, "config.yml"),
		JSON.stringify({
			startup: { checkUpdate: false, setupWizard: false },
			title: { icons: "boring" },
			composer: { shape: "borderless", predictions: false },
			tui: { mouse: true },
			modelRoles: { default: "local/forest" },
		}),
	);
	await Bun.write(
		join(agent, "models.yml"),
		JSON.stringify({
			providers: {
				local: {
					baseUrl: baseUrl,
					api: "openai-completions",
					auth: "none",
					models: [{ id: "forest", name: "forest", contextWindow: 65536, maxTokens: 1024 }],
				},
			},
		}),
	);
	using vt = KittyTerminal.createSync({ columns: 80, rows: 32, wasm });
	let changed = Promise.withResolvers<void>();
	let capture: { stream: string; first?: string } | undefined;
	await using terminal = new Bun.Terminal({
		cols: 80,
		rows: 32,
		data: (_, bytes) => {
			if (capture && capture.first === undefined) {
				// Ignore the outgoing renderer. After the child probes the terminal, take its very
				// first synchronized paint, even if another frame arrives in the same PTY read.
				const previous = capture.stream.length;
				capture.stream += Buffer.from(bytes).toString("latin1");
				const paint = /\x1b\[\?2026\$p[\s\S]*?\x1b\[\?2026h[\s\S]*?\x1b\[\?2026l/.exec(capture.stream);
				if (paint) {
					const cut = paint.index + paint[0].length - previous;
					vt.write(bytes.subarray(0, cut));
					capture.first = screen();
					bytes = bytes.subarray(cut);
				}
			}
			vt.write(bytes);
			changed.resolve();
			changed = Promise.withResolvers<void>();
		},
	});
	const proc = Bun.spawn(
		[
			resolve(import.meta.dir, "../../../../trailcam"),
			"--offline",
			"--no-title",
			"--no-extensions",
			"--no-lsp",
			"--cwd",
			home,
			...args,
		],
		{
			cwd: home,
			terminal,
			timeout: 85000,
			env: {
				HOME: home,
				PATH: process.env.PATH,
				TERM: "xterm-256color",
				PI_TUI_SYNC_OUTPUT: "1",
				OMP_TUI_NATIVE: "0",
				PI_TUI_NATIVE: "0",
				AWS_EC2_METADATA_DISABLED: "true",
				TRAILCAM_NO_ESSENCE: "1",
				HTTPS_PROXY: "http://127.0.0.1:9",
				HTTP_PROXY: "http://127.0.0.1:9",
				NO_PROXY: "127.0.0.1,localhost",
			},
		},
	);
	const screen = () => Array.from({ length: vt.rows }, (_, row) => vt.line(row)).join("\n");
	const see = async (check: (text: string) => boolean, label: string) => {
		const deadline = AbortSignal.timeout(15000);
		const timeout = new Promise<void>(resolve => deadline.addEventListener("abort", () => resolve(), { once: true }));
		while (!check(screen())) {
			if (deadline.aborted || proc.exitCode !== null || proc.signalCode)
				throw new Error(`Missing ${label}:\n${screen()}`);
			await Promise.race([changed.promise, proc.exited, timeout]);
		}
	};
	try {
		await run({
			async openChat() {
				capture = { stream: "" };
				terminal.write("\x1b[15;2~"); // Shift+F5
				await see(() => capture?.first !== undefined, "the first published child frame");
				const first = capture.first!;
				capture = undefined;
				return first;
			},
			key: bytes => terminal.write(bytes),
			text: screen,
			see,
			resize(cols, rows) {
				vt.resize(cols, rows);
				terminal.resize(cols, rows);
				process.kill(proc.pid, "SIGWINCH"); // Bun PTY children need not own the foreground group.
			},
		});
	} finally {
		proc.kill();
		await proc.exited;
	}
}

test.skipIf(process.platform === "win32")(
	"clicking between chats preserves the Forest size chosen with F3",
	async () => {
		using tmp = TempDir.createSync("trailcam-forest-size-");
		const hook = tmp.join("pause-child.ts");
		await Bun.write(
			hook,
			`export default pi => pi.on("session_start", async (_, ctx) => {
				if (process.env.TRAILCAM_WORKSPACE_CHILD !== "1") return;
				ctx.ui.setEditorText("Waiting before workspace attachment");
				const gate = Promise.withResolvers();
				const off = ctx.ui.onTerminalInput(data => {
					if (data !== "#") return;
					gate.resolve();
					return { consume: true };
				});
				await gate.promise;
				off();
				ctx.ui.setEditorText("");
			});`,
		);
		const trust = Bun.spawn([resolve(import.meta.dir, "../../../../trailcam"), "trust", hook], {
			cwd: tmp.path(),
			env: { HOME: tmp.path(), PATH: process.env.PATH, TRAILCAM_NO_ESSENCE: "1" },
			stdin: new Blob(["y\n"]),
			stdout: "pipe",
			stderr: "pipe",
		});
		if ((await trust.exited) !== 0) throw new Error(await new Response(trust.stderr).text());
		const args = ["--trusted-extension", hook];
		await inWorkspace(tmp.path(), "http://127.0.0.1:9/v1", args, async ({ key, see, text, resize, openChat }) => {
			await see(s => s.includes("Open Chats"), "Home");
			key("\r");
			key("/rename Cedar\r");
			await see(s => s.includes("Cedar") && !s.includes("/rename Cedar") && s.includes("idle"), "first tree");
			key("draft one");
			resize(153, 45);
			const rowOf = (s: string, marker: string) => s.split("\n").findIndex(line => line.includes(marker));
			await see(s => rowOf(s, "draft one") > 32, "first draft in the enlarged terminal");
			const before = text();
			const draftRow = rowOf(before, "draft one");
			const modelColumn = before.split("\n")[0]!.indexOf("  forest");
			const first = await openChat();
			expect(rowOf(first, "›")).toBe(draftRow);
			expect(modelColumn).toBeGreaterThan(80);
			expect(first.split("\n")[0]!.indexOf("  forest")).toBe(modelColumn);
			expect(first).not.toContain("draft one");
			expect(first).not.toContain("Waiting before workspace attachment");
			await see(s => s.includes("Waiting before workspace attachment") && s.includes("▀▀▀"), "child startup");
			key("\x1bOR"); // F3 while startup still owns the screen
			await see(s => s.includes("Waiting before workspace attachment") && !s.includes("▀▀▀"), "early F3");
			key("#"); // Release session_start; only now can the child attach.
			await see(s => s.includes("Cedar") && s.includes("switch chats") && !s.includes("draft one"), "new chat");
			key("/rename Birch\r");
			await see(s => s.includes("Birch") && !s.includes("/rename Birch"), "second tree");
			key("draft two");

			// Measure the actual photo between the tabs and the tree labels.
			const names = (rows: string[]) => rows.findIndex(row => row.includes("Cedar") && row.includes("Birch"));
			const height = (s: string) => {
				const rows = s.split("\n");
				const tabs = rows.findIndex(row => row.includes("Item 17") && row.includes("Memory"));
				return tabs < 0 || names(rows) < 0 ? -1 : names(rows) - tabs - 1;
			};
			const click = (name: string) => {
				const rows = text().split("\n");
				const row = names(rows);
				const cell = `${rows[row]!.indexOf(name) + 1};${row + 1}`;
				key(`\x1b[<0;${cell}M\x1b[<0;${cell}m`);
			};
			await see(s => s.includes("draft two") && height(s) >= 0, "both trees after first focus");
			expect(height(text())).toBe(0);
			key("\x1b[18;2~"); // Shift+F7
			await see(s => rowOf(s, "draft one") > 32 && height(s) === 0, "first chat and its draft, still minimized");
			expect(text()).not.toContain("draft two");
			click("Birch");
			await see(s => s.includes("draft two") && height(s) === 0, "second chat, still minimized");
			click("Cedar");
			await see(s => s.includes("draft one") && height(s) === 0, "first chat before expanding");
			key("\x1bOR");
			await see(s => height(s) > 0, "explicitly expanded Forest");
			const expanded = height(text());
			click("Birch");
			await see(s => s.includes("draft two") && height(s) === expanded, "second chat, still expanded");
			click("Cedar");
			await see(s => s.includes("draft one") && height(s) === expanded, "first chat, still expanded");
			click("Birch");
			await see(s => s.includes("draft two") && height(s) === expanded, "second chat before folding again");
			key("\x1bOR"); // This F3 comes from an already attached child.
			await see(s => height(s) === 0, "minimized Forest");
			click("Cedar");
			await see(s => s.includes("draft one") && height(s) === 0, "first chat after the later F3");
		});
	},
	50000,
);

test.skipIf(process.platform === "win32")(
	"keyboard navigation between places and chats preserves the Forest size",
	async () => {
		using tmp = TempDir.createSync("trailcam-forest-keys-");
		await inWorkspace(tmp.path(), "http://127.0.0.1:9/v1", [], async ({ key, see, text }) => {
			const chat = (name: string, s: string) =>
				s.split("\n")[0]!.includes(`TRAILCAM  ${name}`) && s.includes("switch chats");
			const photoRows = (s: string) => s.split("\n").filter(line => line.startsWith("▀▀▀")).length;
			await see(s => s.includes("Open Chats"), "Home");
			key("\r");
			key("/rename Cedar\r");
			await see(s => chat("Cedar", s) && !s.includes("/rename Cedar"), "first chat");
			key("\x1b[15;2~"); // Shift+F5
			await see(s => besideNewChat(s, "Cedar"), "new chat beside Cedar");
			key("/rename Birch\r");
			await see(s => chat("Birch", s) && !s.includes("/rename Birch") && photoRows(s) > 0, "second chat");
			const expanded = photoRows(text());
			for (const expected of [expanded, 0]) {
				if (expected === 0) key("\x1bOR"); // Only F3 should change the height.
				await see(s => chat("Birch", s) && photoRows(s) === expected, "starting Forest size");
				const step = async (bytes: string, isAt: (s: string) => boolean, label: string) => {
					key(bytes);
					await see(isAt, label);
					expect(photoRows(text())).toBe(expected);
				};
				await step("\x1b[18;2~", s => chat("Cedar", s), "Shift+F7 previous chat");
				await step("\x1b[19;2~", s => chat("Birch", s), "Shift+F8 next chat");
				await step("\x1bOQ", s => s.includes("Waiting on you") && s.includes("In flight"), "F2 next place");
				await step("\x1b[1;2Q", s => chat("Birch", s), "Shift+F2 previous place");
				await step("\x1bOS", s => s.includes("Open Chats"), "F4 Home");
				await step("\x1bOS", s => chat("Birch", s), "F4 back to Chat");

				// A literal Tab acts in the composer, not on the trees or the tab strip.
				key("/rena");
				await see(s => s.includes("/rena"), "partial command");
				await step("\tpreview", s => chat("Birch", s) && s.includes("/rename preview"), "Tab completes in place");
				key("\x03");
				await see(s => !s.includes("/rena"), "empty composer");
				await step("\x1bOS", s => s.includes("Open Chats"), "Home list");
				await step("\x1b[B", s => s.includes("› ✓ Birch"), "Down picks Birch");
				await step("\x1b[A", s => s.includes("› ✓ Cedar"), "Up picks Cedar");
				await step("\x1b[19~", s => s.includes("› ✓ Birch"), "F8 next Home tree");
				await step("\x1b[18~", s => s.includes("› ✓ Cedar"), "F7 previous Home tree");
				await step("\r", s => chat("Cedar", s), "Enter opens the picked chat");
				await step("\x1b[19;2~", s => chat("Birch", s), "back to the second chat");
			}
		});
	},
	50000,
);

test.skipIf(process.platform === "win32" || process.env.TRAILCAM_TEST_TEN_CHATS !== "1")(
	"ten real conversations remain selectable at 80 columns without sending their drafts",
	async () => {
		using tmp = TempDir.createSync("trailcam-ten-chats-");
		await inWorkspace(tmp.path(), "http://127.0.0.1:9/v1", [], async ({ key, text: screen, see }) => {
			await see(text => text.includes("Open Chats"), "Home");
			key("\r");
			for (let i = 1; i <= 10; i++) {
				const title = `Grove-${i}`;
				key(`/rename ${title}\r`);
				await see(
					text => text.includes(title) && !text.includes(`/rename ${title}`) && text.includes("idle"),
					`named ${title}`,
				);
				key(`draft-${i}-unsent`);
				await see(text => text.includes(`draft-${i}-unsent`), `${title} draft`);
				if (i === 10) break;
				key("\x1b[15;2~");
				await see(
					text => besideNewChat(text, title) && !text.includes(`draft-${i}-unsent`),
					`new chat after ${title}`,
				);
			}
			for (let i = 9; i >= 1; i--) {
				key("\x1b[18;2~");
				await see(text => text.includes(`draft-${i}-unsent`), `return to Grove-${i}`);
				expect(screen()).not.toContain(`draft-${i + 1}-unsent`);
			}
		});
	},
	95000,
);

test.skipIf(process.platform === "win32")(
	"an approval in one live chat cannot release the other chat's write",
	async () => {
		using tmp = TempDir.createSync("trailcam-owner-chats-");
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				if (request.method === "GET") return Response.json({ object: "list", data: [{ id: "forest" }] });
				const { messages, model } = (await request.json()) as {
					model: string;
					messages: { role: string; content: unknown }[];
				};
				const who = JSON.stringify(messages.filter(m => m.role === "user")).includes("owner amber")
					? "amber"
					: "violet";
				const done = messages.some(m => m.role === "tool");
				const delta = done
					? { content: `Finished ${who}.` }
					: {
							tool_calls: [
								{
									index: 0,
									id: `write_${who}`,
									type: "function",
									function: {
										name: "write",
										arguments: JSON.stringify({
											path: `${who}.txt`,
											content: `from ${who}`,
											i: `Write the ${who} example file so you can verify that only the chat you approve changes its own file.`,
										}),
									},
								},
							],
						};
				const chunk = {
					id: "reply",
					object: "chat.completion.chunk",
					model,
					choices: [{ index: 0, delta, finish_reason: done ? "stop" : "tool_calls" }],
				};
				return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
					headers: { "Content-Type": "text/event-stream" },
				});
			},
		});
		await inWorkspace(
			tmp.path(),
			`${server.url.origin}/v1`,
			["--approval-mode", "always-ask", "--tools", "write"],
			async ({ key, see }) => {
				await see(t => t.includes("Open Chats"), "Home");
				key("\r");
				key("owner amber\r");
				await see(t => t.includes("NEEDS YOU") && t.includes("amber.txt"), "first gated call");
				key("\x1b[15;2~");
				await see(
					t => t.includes("waiting") && t.includes("idle") && !t.includes("amber.txt"),
					"second chat beside first waiting chat",
				);
				key("owner violet\r");
				await see(t => t.includes("NEEDS YOU") && t.includes("violet.txt"), "second gated call");
				await Bun.sleep(550); // Deliberate UI consent arming delay.
				key("\x11");
				await see(t => t.includes("Finished violet."), "second tool result");
				expect(await Bun.file(tmp.join("violet.txt")).text()).toBe("from violet");
				expect(await Bun.file(tmp.join("amber.txt")).exists()).toBe(false);
				key("\x1b[18;2~");
				await see(t => t.includes("NEEDS YOU") && t.includes("amber.txt"), "first approval preserved");
				key("\x11");
				await see(t => t.includes("Finished amber."), "first tool result");
				expect(await Bun.file(tmp.join("amber.txt")).text()).toBe("from amber");
			},
		);
	},
	50000,
);

test.skipIf(process.platform === "win32")(
	"Home and tab navigation never edit or send the hidden Chat draft",
	async () => {
		using tmp = TempDir.createSync("trailcam-directory-");
		await inWorkspace(tmp.path(), "http://127.0.0.1:9/v1", [], async ({ key, see, text }) => {
			await see(s => s.includes("Open Chats"), "directory");
			key("\r");
			key("/rename Draft-owner\r");
			await see(s => s.split("\n")[0]!.includes("TRAILCAM  Draft-owner"), "original Chat");
			key("kept draft");
			await see(s => s.includes("kept draft"), "Chat draft");
			key("\x1bOS");
			await see(s => s.includes("Open Chats"), "directory over draft");
			expect(text()).not.toContain("kept draft");
			key("/rename hidden\x1b[200~pasted\x1b[201~\r");
			await see(s => s.includes("kept draft"), "Enter reopens Chat");
			expect(text()).not.toMatch(/hidden|pasted/);
			key("\x1bOQ");
			await see(s => s.includes("In flight"), "Kiosk");
			expect(text()).not.toContain("kept draft");
			key("garbage\x1b[200~pasted\x1b[201~\x1b[1;2Q");
			await see(s => s.includes("kept draft"), "draft back in Chat");
			expect(text()).not.toMatch(/garbage|pasted/);
			key("\x1bOS\x1b[15;2~");
			await see(s => besideNewChat(s, "Draft-owner") && !s.includes("kept draft"), "new Chat from Home");
			key("\x1b[18;2~");
			await see(s => s.includes("kept draft"), "original Chat after shortcut");
		});
	},
	50000,
);

test.skipIf(process.platform === "win32")(
	"reopened chats recall their own repeated prompts without a shared history row",
	async () => {
		using tmp = TempDir.createSync("trailcam-chat-recall-");
		for (const label of ["cedar", "maple"]) {
			const file = tmp.join(`${label}.jsonl`);
			const timestamp = new Date().toISOString();
			const messages = [`only in ${label}`, "continue walking"];
			await Bun.write(
				file,
				[
					{ type: "session", version: 3, id: Bun.randomUUIDv7(), cwd: tmp.path(), timestamp },
					...messages.map((text, i) => ({
						type: "message",
						id: `m${i}`,
						parentId: i ? `m${i - 1}` : null,
						timestamp,
						message: { role: "user", content: [{ type: "text", text }], timestamp: Date.now() },
					})),
				]
					.map(entry => JSON.stringify(entry))
					.join("\n") + "\n",
			);
			await inWorkspace(tmp.path(), "http://127.0.0.1:9/v1", ["--resume", file], async ({ key, see }) => {
				await see(text => text.includes("continue walking") && text.includes("Shift+F5"), "restored conversation");
				key("\x1b[A");
				await see(text => text.split("continue walking").length >= 3, "repeatable prompt recalled into composer");
				key("\x1b[A");
				await see(text => text.split(`only in ${label}`).length >= 3, `earlier prompt recalled only in ${label}`);
			});
		}
	},
	45000,
);
