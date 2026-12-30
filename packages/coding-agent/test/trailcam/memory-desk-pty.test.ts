import { expect, test } from "bun:test";
import { join } from "node:path";
import { TempDir } from "@thesiclab/trailcam-utils";
import { inWorkspace } from "./fixtures/live-workspace-pty";

test.skipIf(process.platform === "win32")(
	"Memory follows the live forest without sending drafts or answering another chat's question",
	async () => {
		using tmp = TempDir.createSync("trailcam-memory-desk-");
		const release = Promise.withResolvers<void>();
		const requests: string[] = [];
		const toolResults: string[] = [];
		const cedar = "## Sasquatch themes";
		const birch = "# Doctor";
		const cedarSource = "trailcam://theme-notes.md";
		const birchSource = "trailcam://doctor.md";
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			idleTimeout: 60,
			async fetch(req) {
				if (req.method !== "POST") return Response.json({ data: [{ id: "forest" }] });
				const { messages } = (await req.json()) as { messages: { role: string; content: unknown }[] };
				const user = JSON.stringify(messages.filter(m => m.role === "user"));
				if (!messages.some(m => m.role === "system"))
					return Response.json({ error: "Probe unsupported" }, { status: 400 });
				requests.push(user);
				const first = user.includes("Sample cedar 237");
				const output = messages.find(m => m.role === "tool");
				if (output) {
					if (typeof output.content !== "string") throw Error("Expected one supplied text result");
					toolResults.push(output.content);
					if (first) await release.promise;
				}
				const tool = (name: string, args: object) => ({
					role: "assistant",
					tool_calls: [
						{ index: 0, type: "function", id: name, function: { name, arguments: JSON.stringify(args) } },
					],
				});
				const delta = !output
					? tool("read", { path: first ? `${cedarSource}:raw:8` : `${birchSource}:raw:1`, i: "Read one line" })
					: first
						? tool("ask", {
								html: `<form><fieldset><legend>Keep the cedar sample?</legend>
									<label><input type="radio" name="sample" value="keep" checked>Keep sample</label>
									<label><input type="radio" name="sample" value="discard">Discard sample</label>
								</fieldset></form>`,
							})
						: { content: "Birch read complete." };
				const chunk = {
					id: "fixture",
					object: "chat.completion.chunk",
					model: "forest",
					choices: [{ index: 0, delta, finish_reason: "tool_calls" in delta ? "tool_calls" : "stop" }],
				};
				return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
					headers: { "Content-Type": "text/event-stream" },
				});
			},
		});
		try {
			await inWorkspace(
				tmp.path(),
				`${server.url.origin}/v1`,
				["--motion", "none"],
				async ({ key, see, text, resize, exited }) => {
					const capture = async (name: string) => {
						if (process.env.TRAILCAM_TEST_SCREEN_DIR)
							await Bun.write(
								join(process.env.TRAILCAM_TEST_SCREEN_DIR, `907-memory-${name}.txt`),
								text() + "\n",
							);
					};
					const checkDetail = (sent: string) => {
						const rows = text().split("\n");
						const start = rows.findIndex(row => row.includes("Back to list (B)")) + 2;
						// Both fixture excerpts have one exact line followed by its newline.
						expect(
							rows
								.slice(start, start + 2)
								.map(row => row.trimStart())
								.join("\n"),
						).toBe(sent);
					};
					const has = (s: string) => (screen: string) => screen.includes(s);
					const click = async (label: string, rowMatch: (row: string) => boolean) => {
						// PTY text can arrive before the renderer finishes draining the frame.
						// Let a visible target settle, then read its actual coordinates before pressing once.
						await Bun.sleep(100);
						const rows = text().split("\n");
						const row = rows.findIndex(rowMatch);
						expect(row).toBeGreaterThanOrEqual(0);
						const cell = `${rows[row]!.indexOf(label) + 1};${row + 1}`;
						key(`\x1b[<0;${cell}M\x1b[<0;${cell}m`);
					};
					const tab = (label: string) => click(label, row => row.includes("Item 17") && row.includes("Memory"));
					await see(has("Open Chats"), "Home");
					resize(140, 48);
					// The pointer guard ignores unfinished paints. Keep the forest landmarks,
					// without streaming a large animated landscape through the test PTY.
					key("\x1bOR");
					await see(s => s.includes("Open Chats") && !s.includes("▀▀▀"), "folded forest");
					key("\r/rename Cedar\r");
					await see(s => s.includes("TRAILCAM  Cedar") && !s.includes("/rename"), "Cedar chat");
					key("Sample cedar 237\r");
					await see(() => toolResults.some(has(cedar)), "Cedar read reached the receiving endpoint");
					key("unsent cedar draft");
					await see(has("unsent cedar draft"), "Cedar working with a draft");
					key("\x1b[15;2~");
					await see(
						s =>
							s.includes("switch chats") &&
							s.includes("running") &&
							!s.includes("unsent cedar draft") &&
							s.includes("idle"),
						"new live chat",
					);
					key("/rename Birch\r");
					await see(s => s.includes("TRAILCAM  Birch") && !s.includes("/rename"), "Birch chat");
					key("Sample birch 179\r");
					await see(has("Birch read complete."), "Birch reply while Cedar is still working");
					key("unsent birch draft");
					await see(has("unsent birch draft"), "Birch draft");
					await tab("Memory");
					await see(s => s.includes("Working memory · Birch") && s.includes(birchSource), "Birch source list");
					expect(text()).not.toContain(birch);
					expect(text()).not.toContain(cedarSource);
					await capture("1-birch-list");
					await click(birchSource, row => row.trim() === birchSource);
					await see(
						s => s.includes("Back to list") && s.includes(birch),
						"Birch detail opened by clicking its name",
					);
					checkDetail(toolResults[1]!);
					await capture("2-birch-detail");
					await click("Back to list", has("Back to list"));
					await see(has("Working memory · Birch"), "Back to Birch list");
					expect(text()).not.toContain(birch);
					await capture("3-birch-back");
					expect(text()).not.toContain(cedar);
					key("n\r");
					await see(has("closed by you"), "closed only for Birch's next request");
					key("v");
					await see(has(birch), "switch away from open Birch detail");
					key("\x1b[18;2~");
					await see(
						s => s.includes("Working memory · Cedar") && s.includes(cedarSource),
						"Shift+F7 into running Cedar's desk",
					);
					expect(text()).toContain("No sources closed.");
					expect(text()).not.toContain(birch);
					expect(text()).not.toContain(cedar);
					expect(text()).not.toContain(birchSource);
					await capture("4-cedar-list");
					release.resolve();
					await see(has("NEEDS YOU"), "Cedar question pending");
					expect(text()).not.toContain("Discard sample");
					key("\x1b[B \r"); // Navigation, selection and Enter must not reach Chat's radio form.
					key("v");
					await see(
						s => s.includes("Back to list") && s.includes(cedar),
						"desk still owns its keys above the pending question",
					);
					checkDetail(toolResults[0]!);
					await capture("5-cedar-detail");
					key("\x1b[19;2~");
					await see(
						s => s.includes("Working memory · Birch") && s.includes("closed by you"),
						"Shift+F8 back to Birch's desk",
					);
					expect(text()).not.toContain("Keep the cedar sample?");
					expect(text()).not.toContain(birch);
					expect(text()).not.toContain(cedar);
					await capture("6-birch-return");
					key("n\r");
					await see(has("No sources closed."), "Birch reopened for future requests");
					await tab("Chat");
					await see(has("unsent birch draft"), "Birch draft untouched");
					await tab("Memory");
					await see(has("Working memory · Birch"), "Birch desk again");
					await click("Cedar", row => row.includes("Birch") && row.includes("Cedar"));
					await see(has("Working memory · Cedar"), "landmark click into Cedar's desk");
					await tab("Chat");
					await see(
						s => s.includes("Keep the cedar sample?") && s.includes("Discard sample"),
						"Cedar still owns its unanswered radio question",
					);
					await tab("Memory");
					await see(has("Working memory · Cedar"), "Memory above the unanswered radio form");
					const quitPrompt = (s: string) =>
						s.includes("Close the workspace?") &&
						s.includes("1 other open chat") &&
						s.includes("Yes") &&
						s.includes("No");
					key("\x03\x03");
					await see(quitPrompt, "workspace confirmation above the pending form");
					expect(text()).not.toContain("Discard sample");
					await capture("7-quit-prompt");
					await click("Birch", row => row.includes("Birch") && row.includes("Cedar"));
					key("\x1b[19;2~"); // Neither clicking a landmark nor its shortcut switches mid-decision.
					key("\x1b");
					await see(
						s => !quitPrompt(s) && s.includes("Working memory · Cedar") && s.includes("NEEDS YOU"),
						"cancel returns to Cedar's desk",
					);
					await capture("8-quit-cancel");
					await tab("Chat");
					await see(
						s =>
							s.includes("Keep the cedar sample?") &&
							s.includes("Discard sample") &&
							s.includes("unsent cedar draft"),
						"Cedar's form and draft survived cancellation",
					);
					expect(text()).toMatch(/◉ Keep sample/);
					expect(text()).toMatch(/○ Discard sample/);
					await capture("9-cedar-after-cancel");
					key("\x1b[19;2~");
					await see(
						s => s.includes("unsent birch draft") && !s.includes("Discard sample"),
						"Birch draft survived workspace cancel",
					);
					await capture("10-birch-after-cancel");
					expect(requests).toHaveLength(4);
					await tab("Memory");
					await see(has("Working memory · Birch"), "Birch desk after cancel");
					key("\x1b[18;2~");
					await see(
						s => s.includes("Working memory · Cedar") && s.includes("NEEDS YOU"),
						"pending Cedar desk before confirmed exit",
					);
					key("\x03\x03");
					await see(quitPrompt, "workspace confirmation asked again");
					key("\x1b[A\r"); // Move from No to Yes; confirm normally.
					await see(has("Resume this session with"), "confirmed workspace shutdown");
					expect(await exited).toBe(0);
					await capture("11-workspace-shutdown");
					expect(toolResults).toEqual([`${cedar}\n`, `${birch}\n`]);

					expect(requests).toHaveLength(4);
					expect(
						requests.every(
							u => !u.includes("unsent") && u.includes("Sample cedar 237") !== u.includes("Sample birch 179"),
						),
					).toBe(true);
				},
			);
		} finally {
			release.resolve();
		}
	},
	60_000,
);
