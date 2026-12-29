import * as path from "node:path";
import { expect, test } from "bun:test";
import { TempDir } from "@thesiclab/trailcam-utils";

const launcher = path.resolve(import.meta.dir, "../../../../trailcam");

function reply(model: string, delta: object, finish: string) {
	const chunk = {
		id: "fixture-response",
		object: "chat.completion.chunk",
		model,
		choices: [{ index: 0, delta, finish_reason: finish }],
	};
	return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
		headers: { "Content-Type": "text/event-stream" },
	});
}

test.skipIf(process.platform === "win32")(
	"background builds run on the main model and deliver results while chat stays available",
	async () => {
		using tmp = TempDir.createSync("trailcam-background-task-pty-");
		const home = tmp.join("home");
		const dir = path.join(home, ".trailcam", "agent");
		const release = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();
		const acknowledged = Promise.withResolvers<void>();
		const replied = Promise.withResolvers<void>();
		const delivered = Promise.withResolvers<void>();
		const calls: string[] = [];
		const workerModels: string[] = [];
		let dispatched = false;
		let terminalOutput = "";
		const decoder = new TextDecoder();
		const provider = "loopback";
		const models = [{ id: "main-chat", name: "main-chat", contextWindow: 65536, maxTokens: 2048 }];
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				if (req.method === "GET") return Response.json({ object: "list", data: models });
				const body = (await req.json()) as {
					model: string;
					tools?: { function?: { name?: string } }[];
					messages: { role: string; content: unknown }[];
				};
				const taskEnabled = body.tools?.some(t => t.function?.name === "task");
				calls.push(
					`${body.model} (${taskEnabled ? "task" : "no task"}; ${JSON.stringify(body.messages.filter(m => m.role === "tool").at(-1)?.content)?.slice(0, 350) ?? "no result"})`,
				);
				if (
					body.messages.some(m => m.role === "user" && JSON.stringify(m.content).includes("Check this sample."))
				) {
					workerModels.push(body.model);
					started.resolve();
					await release.promise;
					return reply(body.model, { content: "Build complete." }, "stop");
				}
				if (
					!dispatched &&
					taskEnabled &&
					body.messages.some(m => m.role === "user" && JSON.stringify(m.content).includes("Build the sample."))
				) {
					dispatched = true;
					return reply(
						body.model,
						{
							tool_calls: [
								{
									index: 0,
									id: "call_worker",
									type: "function",
									function: {
										name: "task",
										arguments: JSON.stringify({
											agent: "task",
											name: "Build",
											task: "Check this sample.",
											description: "Checking sample",
											solutionSpace: "single",
										}),
									},
								},
							],
						},
						"tool_calls",
					);
				}
				if (taskEnabled && body.messages.some(m => JSON.stringify(m.content).includes("Build complete."))) {
					return reply(body.model, { content: "Worker result delivered." }, "stop");
				}
				if (body.messages.some(m => m.role === "user" && JSON.stringify(m.content).includes("Second question"))) {
					return reply(body.model, { content: "Foreground reply received." }, "stop");
				}
				return reply(body.model, { content: "Build dispatched." }, "stop");
			},
		});
		await Bun.write(
			path.join(dir, "models.yml"),
			JSON.stringify({
				providers: {
					[provider]: { baseUrl: `${server.url.origin}/v1`, api: "openai-completions", auth: "none", models },
				},
			}),
		);
		await Bun.write(
			path.join(dir, "config.yml"),
			JSON.stringify({
				modelRoles: { default: `${provider}/main-chat` },
				startup: { checkUpdate: false, setupWizard: false },
				task: { batch: false, steps: false },
				retry: { enabled: false },
			}),
		);
		await using terminal = new Bun.Terminal({
			cols: 140,
			rows: 38,
			data(_tty, data) {
				terminalOutput += decoder.decode(data, { stream: true });
				const text = Bun.stripANSI(terminalOutput);
				if (text.includes("Build dispatched.")) acknowledged.resolve();
				if (text.includes("Foreground reply received.")) replied.resolve();
				if (text.includes("Worker result delivered.")) delivered.resolve();
			},
		});
		const proc = Bun.spawn(
			[launcher, "--offline", "--no-title", "--no-extensions", "--no-lsp", "Build the sample."],
			{
				cwd: tmp.path(),
				env: {
					HOME: home,
					PATH: Bun.env.PATH,
					TERM: "xterm-256color",
					PI_TUI_NATIVE: "0",
					OMP_TUI_NATIVE: "0",
					HTTP_PROXY: "http://127.0.0.1:9",
					HTTPS_PROXY: "http://127.0.0.1:9",
					NO_PROXY: "127.0.0.1,localhost",
				},
				terminal,
				timeout: 14000,
			},
		);
		const exited = proc.exited.then(code => {
			throw new Error(
				`CLI exited (${code}); local model calls: ${calls.join(",")}; terminal: ${Bun.stripANSI(terminalOutput).replace(/\s+/g, " ").slice(-2600)}`,
			);
		});
		try {
			await Promise.race([Promise.all([started.promise, acknowledged.promise]), exited]);
			terminal.write("Second question\r");
			await Promise.race([replied.promise, exited]);
			release.resolve();
			await Promise.race([delivered.promise, exited]);
			expect([...new Set(workerModels)]).toEqual(["main-chat"]);
			expect(terminalOutput).toContain("\x1b[?1049h");
		} finally {
			release.resolve();
			proc.kill();
			await proc.exited;
			terminal.close();
		}
	},
	20000,
);
