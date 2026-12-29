import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { TempDir } from "@thesiclab/trailcam-utils";

/** Trailcam as people start it from a checkout. */
export const launcher = path.resolve(import.meta.dir, "../../../../trailcam");
const model = "scripted";

interface Body {
	tools?: { function: { name: string } }[];
	messages: { role: string; content: unknown }[];
}
export type Call = [name: string, args: object];

/** A temporary home whose model makes the scripted calls of each role, and whose `gh` only writes down its call. */
export async function scriptedHome(tmp: TempDir, script: Record<string, Call[][]>, hooks: string) {
	const home = tmp.join("home");
	const cwd = tmp.join("work");
	const dir = path.join(home, ".trailcam", "agent");
	const seen: Record<string, string> = {};
	const turns: Record<string, number> = {};
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 60,
		async fetch(request) {
			if (request.method === "GET") return Response.json({ object: "list", data: [{ id: model }] });
			const { messages, tools } = (await request.json()) as Body;
			const users = JSON.stringify(messages.filter(message => message.role === "user"));
			const who = /ROLE-(\w+)/.exec(users)?.[1] ?? "other";
			let calls: Call[] = [];
			if (script[who] && tools?.some(tool => tool.function.name === "bash")) {
				seen[who] = JSON.stringify(messages.filter(message => message.role === "tool"));
				turns[who] = (turns[who] ?? 0) + 1;
				calls = script[who][turns[who] - 1] ?? [];
			}
			const delta = calls.length
				? {
						tool_calls: calls.map(([name, args], index) => ({
							index,
							id: `${who}_${turns[who]}_${index}`,
							type: "function",
							function: { name, arguments: JSON.stringify(args) },
						})),
					}
				: { content: "All done." };
			const chunk = {
				id: "reply",
				object: "chat.completion.chunk",
				model,
				choices: [{ index: 0, delta, finish_reason: calls.length ? "tool_calls" : "stop" }],
			};
			return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
				headers: { "Content-Type": "text/event-stream" },
			});
		},
	});
	const files = {
		"models.yml": JSON.stringify({
			providers: {
				loopback: {
					baseUrl: `${server.url.origin}/v1`,
					api: "openai-completions",
					auth: "none",
					models: [{ id: model, name: model, contextWindow: 65536, maxTokens: 1024 }],
				},
			},
		}),
		"config.yml": JSON.stringify({
			modelRoles: { default: `loopback/${model}` },
			startup: { checkUpdate: false, setupWizard: false },
			composer: { shape: "borderless", predictions: false },
			features: { unexpectedStopDetection: "none" },
			retry: { enabled: false },
		}),
		"hooks.yml": hooks,
	};
	for (const [name, text] of Object.entries(files)) await Bun.write(path.join(dir, name), text);
	await Bun.write(path.join(cwd, "readme.txt"), "");
	const opened = tmp.join("opened");
	const gh = tmp.join("bin", "gh");
	await Bun.write(gh, `#!/bin/sh\necho "$*" >>'${opened}'\n`);
	await fs.chmod(gh, 0o755);
	// The home and the working folder must not count as temporary.
	const temporary = tmp.join("temporary");
	await fs.mkdir(temporary);
	return {
		cwd,
		seen,
		server,
		hooksFile: path.join(dir, "hooks.yml"),
		opened: () =>
			Bun.file(opened)
				.text()
				.catch(() => ""),
		env: {
			HOME: home,
			TMPDIR: temporary,
			PATH: `${tmp.join("bin")}:${process.env.PATH}`,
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
	};
}

export const session = ["--offline", "--no-session", "--no-lsp", "--no-title"];
/** Starts an agent that follows the script of `child`. */
export const spawn: Call = [
	"task",
	{ agent: "task", name: "child", task: "ROLE-child", description: "Trying", solutionSpace: "single" },
];
