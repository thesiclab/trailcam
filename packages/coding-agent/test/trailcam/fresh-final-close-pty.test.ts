import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { TempDir } from "@thesiclab/trailcam-utils";
import { inWorkspace } from "./fixtures/live-workspace-pty";

test.skipIf(process.platform === "win32")(
	"/fresh recovers from the original chat's final journal failure without losing a sibling's live ask",
	async () => {
		using tmp = TempDir.createSync("trailcam-fresh-final-close-");
		await Bun.write(tmp.join(".local/state/trailcam/item17-declined"), "");
		const armed = tmp.join("arm-final-close"),
			trace = tmp.join("fault-events"),
			hook = tmp.join("journal-fault.ts");
		// Fault only this disposable root manager's final storage drain. Nothing throws during preflight,
		// or until disposal has started and the real SessionManager.close() is releasing its writer.
		await Bun.write(
			hook,
			`import { appendFileSync, existsSync } from "node:fs";
			export default pi => {
				if (process.env.TRAILCAM_WORKSPACE_CHILD === '1') return;
				let flushed = false;
				const record = event => appendFileSync(${JSON.stringify(trace)}, event + '\\n');
				pi.on('session_start', (_, {sessionManager: manager}) => {
					const flush = manager.flush.bind(manager);
					manager.flush = async () => {
						await flush();
						if (!flushed && existsSync(${JSON.stringify(armed)})) { flushed = true; record('flushed'); }
					};
				});
				pi.on('session_shutdown', (_, {sessionManager: manager}) => {
					if (!flushed) return;
					record('disposing');
					const close = manager.close.bind(manager);
					manager.close = async () => {
						const storage = manager.getStorage(), drain = storage.drain;
						storage.drain = async () => { record('final drain failed'); throw Object.assign(new Error('fixture journal EIO'), {code:'EIO'}); };
						try { await close(); } finally { storage.drain = drain; manager.close = close; }
					};
				});
			}`,
		);
		const trust = Bun.spawn([resolve(import.meta.dir, "../../../../trailcam"), "trust", hook], {
			cwd: tmp.path(),
			env: { HOME: tmp.path(), PATH: process.env.PATH, TRAILCAM_NO_ESSENCE: "1" },
			stdin: new Blob(["y\n"]),
			stdout: "pipe",
			stderr: "pipe",
		});
		if (await trust.exited) throw new Error(await new Response(trust.stderr).text());

		const question = "Keep the birch sample?";
		const callId = "ask-birch-sample";
		let asks = 0;
		const answers: string[] = [];
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				if (request.method === "GET") return Response.json({ object: "list", data: [{ id: "forest" }] });
				const { messages, model } = (await request.json()) as {
					model: string;
					messages: { role: string; content: unknown; tool_call_id?: string }[];
				};
				const result = messages.findLast(m => m.role === "tool" && m.tool_call_id === callId);
				const asksBirch = messages.some(
					m => m.role === "user" && JSON.stringify(m.content).includes("Check birch sample 179"),
				);
				const ask = asksBirch && !result;
				if (ask) asks++;
				if (result) answers.push(String(result.content));
				const delta = ask
					? {
							role: "assistant",
							tool_calls: [
								{
									index: 0,
									id: callId,
									type: "function",
									function: {
										name: "ask",
										arguments: JSON.stringify({
											html: `<form><label>${question}<input name='birch' placeholder='Type your answer'></label></form>`,
										}),
									},
								},
							],
						}
					: { content: result ? "Birch answer received." : "Cedar checkpoint saved." };
				const chunk = {
					id: "reply",
					object: "chat.completion.chunk",
					model,
					choices: [{ index: 0, delta, finish_reason: ask ? "tool_calls" : "stop" }],
				};
				return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
					headers: { "Content-Type": "text/event-stream" },
				});
			},
		});
		await inWorkspace(
			tmp.path(),
			`${server.url.origin}/v1`,
			["--trusted-extension", hook, "--tools", "ask"],
			async ({ key, see }) => {
				await see(s => s.includes("Open Chats"), "Home");
				key("\r/rename Cedar\r");
				await see(s => s.includes("Cedar") && !s.includes("/rename Cedar"), "original chat");
				key("Save a checkpoint.\r");
				await see(s => s.includes("Cedar checkpoint saved."), "original saved turn");
				key("\x1b[15;2~"); // Shift+F5: add a chat
				await see(s => s.includes("switch chats") && !s.includes("Cedar checkpoint saved."), "sibling chat");
				key("Check birch sample 179\r");
				await see(s => s.includes(question) && s.includes("Type your answer"), "sibling's live question");
				key("\x1b[18;2~"); // Shift+F7: park the question and return to Cedar
				await see(s => s.includes("Cedar checkpoint saved.") && !s.includes(question), "original owner");
				key("/fresh\r");
				await see(s => s.includes("Replace Cedar") && s.includes("Keep its history"), "fresh confirmation");
				await Bun.write(armed, "Cedar only");
				key("\x1b[A\r");
				await see(
					s => s.includes("Final journal save failed") && s.includes("[B]ack"),
					"recoverable final-close failure",
				);
				expect((await Bun.file(trace).text()).trim().split("\n")).toEqual([
					"flushed",
					"disposing",
					"final drain failed",
				]);
				key("b"); // Recover the parked chat, without answering its ask.
				await see(s => s.includes(question) && s.includes("Type your answer"), "unanswered question after Back");
				expect(answers).toEqual([]);
				key("keep\r");
				await see(s => s.includes("Birch answer received."), "sibling recording its original answer");
				expect(asks).toBe(1);
				expect(answers).toHaveLength(1);
				expect(answers[0]).toMatch(/"birch"\s*:\s*"keep"/);
			},
		);
	},
	55_000,
);
