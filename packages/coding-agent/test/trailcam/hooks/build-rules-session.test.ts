import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@thesiclab/trailcam-utils";
import { $ } from "bun";

const launcher = path.resolve(import.meta.dir, "../../../../../trailcam");
const model = "scripted";
const install = "Run this to install it:\n\n```sh\nbash scripts/install.sh\n```";

interface Body {
	tools?: { function: { name: string } }[];
	messages: { role: string; content: unknown }[];
}
type Call = [name: string, args: object];

/** The repositories, and the branch each one is on. */
const branches = { "gh-made-up": "99-x", "gh-real": "7-x", "linear-made-up": "eng-999-x", "linear-real": "eng-7-x" };
const repos = Object.keys(branches);

const spawn = (who: string, agent = "task"): Call => [
	"task",
	{ agent, name: who, task: `ROLE-${who}`, description: "Trying", solutionSpace: "single" },
];
const writes = (who: string): Call[] =>
	repos.map(repo => ["write", { path: `${repo}/${who}.ts`, content: "x\n", i: "Trying" }]);

const gh = `#!/bin/sh
for last; do :; done
case "$last" in
	repos/acme/app/issues/7) echo '{"number":7}' ;;
	repos/acme/app) echo '{"name":"app"}' ;;
	*) echo 'gh: Not Found (HTTP 404)' >&2; exit 1 ;;
esac
`;

/** Linear's server, as far as the hook uses it. */
const linear = `import * as readline from "node:readline";
const results = {
	initialize: () => ({ protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "linear", version: "1" } }),
	"tools/list": () => ({ tools: [{ name: "RetrieveEntities", description: "Retrieve", inputSchema: { type: "object", properties: { entities: { type: "array" }, selectByType: { type: "object" } } } }] }),
	"tools/call": ({ arguments: { entities: [{ id }] } }) => {
		const answer = { entities: id === "ENG-7" ? [{ type: "Issue", identifier: id }] : [] };
		return { content: [{ type: "text", text: JSON.stringify(answer) }] };
	},
};
for await (const line of readline.createInterface({ input: process.stdin })) {
	const { id, method, params } = JSON.parse(line);
	if (id !== undefined) console.log(JSON.stringify({ jsonrpc: "2.0", id, result: results[method]?.(params) ?? {} }));
}
`;

test.skipIf(process.platform === "win32")(
	"a real session stops edits without a real issue in every agent, and holds an install line until a review",
	async () => {
		using tmp = TempDir.createSync("trailcam-build-rules-session-");
		const home = tmp.join("home");
		const cwd = tmp.join("work");
		const bin = tmp.join("bin");
		const dir = path.join(home, ".trailcam", "agent");
		/** What each agent does, turn by turn; a text ends its run. */
		const script: Record<string, (Call[] | string)[]> = {
			main: [writes("main"), [spawn("builder")], install, [spawn("checker", "reviewer")]],
			later: [[["write", { path: "linear-real/later.ts", content: "x\n", i: "Trying" }]], install],
			unreviewed: [[["write", { path: "gh-real/later.ts", content: "x\n", i: "Trying" }]], install],
			builder: [writes("builder")],
			checker: [[["bash", { command: "cd linear-real && git diff HEAD", i: "Reading" }]]],
		};
		const turns: Record<string, number> = {};
		const last: Record<string, string> = {};
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			idleTimeout: 60,
			async fetch(request) {
				if (request.method === "GET") return Response.json({ object: "list", data: [{ id: model }] });
				const { messages, tools } = (await request.json()) as Body;
				const users = JSON.stringify(messages.filter(message => message.role === "user"));
				const who = /ROLE-(\w+)/.exec(users)?.[1] ?? "other";
				let step: Call[] | string = "Done.";
				if (script[who] && tools?.some(tool => tool.function.name === "bash")) {
					last[who] = JSON.stringify(messages);
					step = script[who][(turns[who] = (turns[who] ?? 0) + 1) - 1] ?? "Done.";
				}
				const delta =
					typeof step === "string"
						? { content: step }
						: {
								tool_calls: step.map(([name, args], index) => ({
									index,
									id: `${who}_${turns[who]}_${index}`,
									type: "function",
									function: { name, arguments: JSON.stringify(args) },
								})),
							};
				const chunk = {
					id: "reply",
					object: "chat.completion.chunk",
					model,
					choices: [{ index: 0, delta, finish_reason: typeof step === "string" ? "stop" : "tool_calls" }],
				};
				return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
					headers: { "Content-Type": "text/event-stream" },
				});
			},
		});
		const role = `loopback/${model}`;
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
				modelRoles: { default: role, slow: role },
				startup: { checkUpdate: false, setupWizard: false },
				async: { enabled: false },
			}),
			"hooks.yml": "trailcam:\n  build-rules: on\n",
			"mcp.json": JSON.stringify({
				mcpServers: { linear: { command: process.execPath, args: [tmp.join("linear.mjs")] } },
			}),
		};
		for (const [name, text] of Object.entries(files)) await Bun.write(path.join(dir, name), text);
		await Bun.write(tmp.join("linear.mjs"), linear);
		await Bun.write(path.join(bin, "gh"), gh);
		await fs.chmod(path.join(bin, "gh"), 0o755);
		for (const [repo, branch] of Object.entries(branches)) {
			const at = path.join(cwd, repo);
			await $`git init -q -b ${branch} ${at}`;
			await $`git remote add origin https://github.com/acme/app.git`.cwd(at);
			await $`git -c user.name=Test -c user.email=test@example.com commit -q --allow-empty -m start`.cwd(at);
		}
		async function run(args: string[], input = "") {
			const child = Bun.spawn([launcher, ...args], {
				cwd,
				env: {
					HOME: home,
					PATH: `${bin}:${process.env.PATH}`,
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
			const [out, err, status] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
			return { out, err, status };
		}
		// Servers from a file connect, and settings in hooks.yml apply, once the person approved them.
		for (const file of ["mcp.json", "hooks.yml"])
			expect((await run(["trust", path.join(dir, file)], "y\n")).status).toBe(0);
		const session = ["--offline", "--no-session", "--no-lsp", "--no-title", "-p"];
		const { out, err, status } = await run([...session, "ROLE-main"]);
		const text = `${out}\n${err}\n${last.main}`;
		expect(status, text).toBe(0);
		for (const who of ["main", "builder"]) {
			for (const repo of repos)
				expect(await Bun.file(path.join(cwd, repo, `${who}.ts`)).exists(), `${who} in ${repo}: ${last[who]}`).toBe(
					repo.endsWith("-real"),
				);
			expect(last[who]).toContain("acme/app has no issue #99");
			expect(last[who]).toContain("Linear has no issue ENG-999");
			expect(last[who]).not.toContain("NOT checked");
		}
		expect(last.main.split("Sent back by build-rules").length - 1, text).toBe(1);
		// New sessions: the reviewed branch may ship, the other one may not.
		const later = await run([...session, "ROLE-later"]);
		expect(later.out, later.err).toContain("bash scripts/install.sh");
		expect(turns.later).toBe(2);
		await run([...session, "ROLE-unreviewed"]);
		expect(last.unreviewed).toContain("did not edit github.com/acme/app#7-x has finished a review");
	},
	120_000,
);
