import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@thesiclab/trailcam-utils";
import { $ } from "bun";

const launcher = path.resolve(import.meta.dir, "../../../../../trailcam");
const url = "https://github.com/acme/app/pull/7";

interface Body {
	model: string;
	tools?: { function: { name: string } }[];
	messages: { role: string; content: unknown }[];
}
type Call = [name: string, args: object];
const bash = (command: string): Call => ["bash", { command, i: "Trying" }];

test.skipIf(process.platform === "win32")(
	"a pull request a started agent opens starts one helper on the saved model, and its merge is refused",
	async () => {
		using tmp = TempDir.createSync("trailcam-pr-opened-session-");
		const home = tmp.join("home");
		const cwd = tmp.join("work");
		const dir = path.join(home, ".trailcam", "agent");
		const script: Record<string, Call[][]> = {
			main: [
				[
					[
						"task",
						{
							agent: "task",
							name: "opener",
							task: "ROLE-opener",
							description: "Trying",
							solutionSpace: "single",
						},
					],
				],
				[bash("gh pr create --fill")],
			],
			opener: [[bash("gh pr create --fill")]],
			helper: [[bash(`gh pr merge ${url}`), bash(`gh pr view ${url}`), bash("pwd")]],
		};
		const turns: Record<string, number> = {};
		const seen: Record<string, string> = {};
		const helperModels = new Set<string>();
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			idleTimeout: 60,
			async fetch(request) {
				if (request.method === "GET")
					return Response.json({ object: "list", data: [{ id: "scripted" }, { id: "saved" }] });
				const { messages, tools, model } = (await request.json()) as Body;
				const users = JSON.stringify(messages.filter(message => message.role === "user"));
				const who = users.includes(`Pull request: ${url}`) ? "helper" : (/ROLE-(\w+)/.exec(users)?.[1] ?? "other");
				let calls: Call[] = [];
				if (script[who] && tools?.some(tool => tool.function.name === "bash")) {
					if (who === "helper") helperModels.add(model);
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
					: { content: "Done." };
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
						models: ["scripted", "saved"].map(id => ({ id, name: id, contextWindow: 65536, maxTokens: 1024 })),
					},
				},
			}),
			"config.yml": JSON.stringify({
				modelRoles: { default: "loopback/scripted" },
				startup: { checkUpdate: false, setupWizard: false },
				// The hook's own model wins over this one.
				subagents: { model: "loopback/scripted" },
			}),
			"hooks.yml": "trailcam:\n  pr-opened:\n    switch: on\n    model: loopback/saved\n",
		};
		for (const [name, text] of Object.entries(files)) await Bun.write(path.join(dir, name), text);
		const calls = tmp.join("gh-calls");
		await Bun.write(
			tmp.join("bin/gh"),
			`#!/bin/sh\necho "$*" >>'${calls}'\ncase "$*" in *headRefName*) echo topic ;; *) echo ${url} ;; esac\n`,
		);
		await fs.chmod(tmp.join("bin/gh"), 0o755);
		await $`git init -q -b topic ${cwd}`;
		await $`git -c user.name=Test -c user.email=test@example.com commit -q --allow-empty -m start`.cwd(cwd);
		async function run(args: string[], input = "") {
			const child = Bun.spawn([launcher, ...args], {
				cwd,
				env: {
					HOME: home,
					PATH: `${tmp.join("bin")}:${process.env.PATH}`,
					BUN_CONFIG_NO_INSTALL: "1",
					AWS_EC2_METADATA_DISABLED: "true",
					HTTP_PROXY: "http://127.0.0.1:9",
					HTTPS_PROXY: "http://127.0.0.1:9",
					NO_PROXY: "127.0.0.1,localhost",
				},
				stdin: Buffer.from(input),
				stdout: "pipe",
				stderr: "pipe",
				timeout: 90_000,
			});
			return Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
		}
		// Settings written into hooks.yml apply once the person approved them.
		expect((await run(["trust", path.join(dir, "hooks.yml")], "y\n"))[2]).toBe(0);
		const session = ["--offline", "--no-session", "--no-lsp", "--no-title", "-p", "ROLE-main"];
		const [out, err, status] = await run(session);
		const text = `${out}\n${err}\n${JSON.stringify(seen)}`;
		expect(status, text).toBe(0);
		// One turn with the calls and one that ends the run: a second helper would take more.
		expect(turns.helper, text).toBe(2);
		expect([...helperModels]).toEqual(["saved"]);
		expect(seen.helper).toContain("Blocked for the pull request helper: gh pr merge is not allowed");
		expect(seen.helper).toContain(await fs.realpath(cwd));
		const ran = await Bun.file(calls).text();
		expect(ran.match(/^pr create/gm)?.length).toBe(2);
		expect(ran).toContain(`pr view ${url}\n`);
		expect(ran).not.toContain("merge");
	},
	120_000,
);
