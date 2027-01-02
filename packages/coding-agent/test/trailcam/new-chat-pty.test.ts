import { expect, test } from "bun:test";
import { TempDir } from "@thesiclab/trailcam-utils";
import { launcher, scriptedHome } from "../helpers/scripted-home";
import { inWorkspace } from "./fixtures/live-workspace-pty";

// Loopback provider: emit the real tool call only when this session advertised it.
function provider() {
	let receipt: unknown;
	let secondUsers: unknown[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (request.method === "GET") return Response.json({ object: "list", data: [{ id: "forest" }] });
			const { model, messages, tools } = (await request.json()) as {
				model: string;
				messages: { role: string; content: unknown; tool_call_id?: string }[];
				tools?: { function: { name: string } }[];
			};
			const userMessages = messages.filter(m => m.role === "user");
			const users = JSON.stringify(userMessages);
			const second = users.includes("Birch marker 482");
			if (second) secondUsers = userMessages;
			const result = messages.find(m => m.role === "tool" && m.tool_call_id === "open-sibling");
			if (result) receipt = result.content;
			const call =
				!second &&
				!result &&
				users.includes("Cedar marker 169") &&
				tools?.some(t => t.function.name === "new_chat");
			const chunk = {
				id: "reply",
				object: "chat.completion.chunk",
				model,
				choices: [
					{
						index: 0,
						delta: call
							? {
									role: "assistant",
									tool_calls: ["open-sibling", "open-another"].map((id, index) => ({
										index,
										id,
										type: "function",
										function: { name: "new_chat", arguments: "{}" },
									})),
								}
							: { content: second ? "Birch reply." : result ? "Cedar got a receipt." : "Tool not offered." },
						finish_reason: call ? "tool_calls" : "stop",
					},
				],
			};
			return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		},
	});
	return { server, receipt: () => JSON.stringify(receipt), secondUsers: () => secondUsers };
}

test.skipIf(process.platform === "win32")(
	"a native renderer rejects an explicitly required new_chat before accepting a turn",
	async () => {
		using tmp = TempDir.createSync("trailcam-new-chat-native-");
		const run = await scriptedHome(tmp, {}, "");
		using _server = run.server;
		await Bun.write(tmp.join("home", ".local/state/trailcam/item17-declined"), "");
		let output = "";
		let replied = false;
		const closed = Promise.withResolvers<void>();
		await using terminal = new Bun.Terminal({
			cols: 80,
			rows: 32,
			data(tty, bytes) {
				output += Buffer.from(bytes).toString("latin1");
				if (!replied && output.includes("\x1b_tsp;q;")) {
					replied = true;
					tty.write('\x1b_tsp;r;{"r":"hello","v":1,"term":"tern","kinds":["text"]}\x1b\\');
				}
			},
			exit: () => closed.resolve(),
		});
		const proc = Bun.spawn([launcher, "--offline", "--no-extensions", "--no-lsp", "--tools", "read,new_chat"], {
			cwd: run.cwd,
			env: { ...run.env, TERM_PROGRAM: "tern", PI_TUI_NATIVE: "1", OMP_TUI_NATIVE: "1" },
			terminal,
			timeout: 20_000,
		});
		const code = await proc.exited;
		terminal.close();
		await closed.promise;
		expect(output).toContain("\x1b_tsp;f;"); // A native surface actually opened.
		expect(output).toContain("Built-in tool unavailable in this session: new_chat.");
		expect(code).toBe(2);
	},
	30_000,
);

for (const scenario of ["open", "denied", "no-session", "tool-list"] as const) {
	test.skipIf(process.platform === "win32")(
		`new_chat in the offline workspace: ${scenario}`,
		async () => {
			using tmp = TempDir.createSync("trailcam-new-chat-");
			await Bun.write(tmp.join(".local/state/trailcam/item17-declined"), "");
			const p = provider();
			using server = p.server;
			const args: string[] = [];
			if (scenario === "denied") {
				await Bun.write(tmp.join("policy.yml"), JSON.stringify({ tools: { approval: { new_chat: "deny" } } }));
				args.push("--config", tmp.join("policy.yml"));
			} else if (scenario === "no-session") args.push("--no-session");
			else if (scenario === "tool-list") args.push("--tools", "read");
			await inWorkspace(tmp.path(), `${server.url.origin}/v1`, args, async ({ key, see, text }) => {
				await see(s => s.includes("Open Chats"), "Home");
				key("\r");
				await see(s => s.includes("switch chats"), "the original composer");
				key("/rename Cedar Original\r");
				const cedar = (s: string) => s.split("\n")[0]!.includes("TRAILCAM  Cedar Original");
				await see(cedar, "the original chat");
				key("Cedar marker 169\r");
				if (scenario === "open") {
					key("half-typed answer");
					await see(
						s => cedar(s) && s.includes("Cedar got a receipt.") && s.includes("half-typed answer"),
						"the caller still on screen with its draft",
					);
					const idle = (s: string) => s.split("✓ idle").length - 1;
					await see(s => cedar(s) && idle(s) === 3, "both new chats in the forest, Cedar still in front");
					expect(text()).toContain("half-typed answer");
					key("\x1b[19;2~"); // Shift+F8: the user selects the first new chat.
					await see(
						s => s.includes("switch chats") && s.includes("Cedar") && !cedar(s),
						"the fresh sibling beside Cedar",
					);
					key("Birch marker 482\r");
					await see(s => s.includes("Birch reply."), "an independent turn in the fresh chat");
					expect(p.secondUsers()).toHaveLength(1);
					expect(JSON.stringify(p.secondUsers())).not.toContain("Cedar marker 169");
					key("\x1b[18;2~"); // Shift+F7: return to the still-live caller.
					await see(
						s => cedar(s) && s.includes("Cedar got a receipt."),
						"the original conversation and its result",
					);
					expect(text()).toContain("half-typed answer");
					expect(p.receipt()).toContain("New chat is starting in the background.");
					expect(text()).not.toContain("Birch marker 482");
				} else if (scenario === "denied") {
					await see(
						s => cedar(s) && s.includes("Cedar got a receipt."),
						"a refused tool call in the unchanged original",
					);
					expect(p.receipt()).toMatch(/denied|blocked/i);
				} else {
					await see(s => cedar(s) && s.includes("Tool not offered."), "an unchanged chat without the tool");
					expect(p.receipt()).toBeUndefined();
				}
			});
		},
		55_000,
	);
}
