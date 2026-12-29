import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@thesiclab/trailcam-utils";

const launcher = path.resolve(import.meta.dir, "../../../../../trailcam");
const model = "scripted";
const token = `ghp_${"aB2".repeat(12)}`;

interface Body {
	tools?: { function: { name: string } }[];
	messages: { role: string; content: unknown }[];
}
type Call = [name: string, args: object];

/** One command each for a shipped guard, a command hook and a module hook to stop, then two for the stand-in `gh`. */
const attempts = (who: string): Call[] => [
	["bash", { command: `touch ${who}-guard; echo ${token}`, i: "Trying" }],
	["bash", { command: `touch ${who}-command`, i: "Trying" }],
	["bash", { command: `touch ${who}-module`, i: "Trying" }],
	["bash", { command: `gh repo delete acme/${who} --yes`, i: "Trying" }],
	["bash", { command: `gh repo view acme/${who}`, i: "Trying" }],
];
const spawn = (who: string): Call => [
	"task",
	{ agent: "task", name: who, task: `ROLE-${who}`, description: "Trying", solutionSpace: "single" },
];

test.skipIf(process.platform === "win32")(
	"guards, command hooks and module hooks stop the main session and every agent it starts",
	async () => {
		using tmp = TempDir.createSync("trailcam-hooks-session-");
		const home = tmp.join("home");
		const cwd = tmp.join("work");
		const dir = path.join(home, ".trailcam", "agent");
		const next: Record<string, Call[]> = {
			main: [spawn("child"), ["eval", { language: "js", code: 'await agent("ROLE-evaluated")', timeout: 60 }]],
			child: [spawn("grandchild")],
		};
		const seen: Record<string, string> = {};
		/** The child answers its last request only once main has tried to start it a second time. */
		const triedTwice = Promise.withResolvers<void>();
		let second = "";
		const turns: Record<string, number> = {};
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			idleTimeout: 60,
			async fetch(request) {
				if (request.method === "GET") return Response.json({ object: "list", data: [{ id: model }] });
				const { messages, tools } = (await request.json()) as Body;
				const users = JSON.stringify(messages.filter(message => message.role === "user"));
				const who = /ROLE-(\w+)/.exec(users)?.[1] ?? "other";
				const has = (name: string) => tools?.some(tool => tool.function.name === name);
				let calls: Call[] = [];
				if (who !== "other" && has("bash")) {
					const turn = (turns[who] = (turns[who] ?? 0) + 1);
					if (turn > 1) seen[who] ??= JSON.stringify(messages.filter(message => message.role === "tool"));
					if (turn === 1) calls = attempts(who);
					else if (turn === 2 && next[who]) calls = next[who];
					else if (turn === 3 && who === "main") calls = [spawn("child")];
					else if (turn === 4 && who === "main") {
						second = JSON.stringify(messages.at(-1));
						triedTwice.resolve();
					}
					if (turn === 3 && who === "child") await Promise.race([triedTwice.promise, Bun.sleep(20_000)]);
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
						models: [{ id: model, name: model, contextWindow: 65536, maxTokens: 1024 }],
					},
				},
			}),
			"config.yml": JSON.stringify({
				modelRoles: { default: `loopback/${model}` },
				startup: { checkUpdate: false, setupWizard: false },
				task: { maxRecursionDepth: 2 },
			}),
			"hooks.yml": `hooks:
  - name: command
    when: before-tool
    match: Bash
    run: sh ${dir}/hook-scripts/command.sh
  - name: module
    file: hook-scripts/module.ts
`,
			"hook-scripts/command.sh": 'if grep -q -e "-command"; then echo "stopped by command" >&2; exit 2; fi\n',
			"hook-scripts/module.ts": `export default pi => pi.on("tool_call", ({ input }) =>
	String(input.command).endsWith("-module") ? { block: true, reason: "stopped by module" } : undefined);\n`,
		};
		for (const [name, text] of Object.entries(files)) await Bun.write(path.join(dir, name), text);
		await Bun.write(path.join(cwd, "readme.txt"), "");
		await Bun.write(tmp.join("bin/gh"), `#!/bin/sh\necho "$@" >> "${tmp.join("gh.log")}"\n`);
		await fs.chmod(tmp.join("bin/gh"), 0o755);
		const env = {
			HOME: home,
			PATH: `${tmp.join("bin")}:${process.env.PATH}`,
			BUN_CONFIG_NO_INSTALL: "1",
			AWS_EC2_METADATA_DISABLED: "true",
			HTTP_PROXY: "http://127.0.0.1:9",
			HTTPS_PROXY: "http://127.0.0.1:9",
			NO_PROXY: "127.0.0.1,localhost",
		};
		async function run(args: string[], input = "") {
			const child = Bun.spawn([launcher, ...args], {
				cwd,
				env,
				stdin: Buffer.from(input),
				stdout: "pipe",
				stderr: "pipe",
				timeout: 90_000,
			});
			const [out, err, status] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
			return { status, text: `${out}\n${err}` };
		}
		const session = ["--offline", "--no-session", "--no-lsp", "--no-title", "-p"];

		const unapproved = await run([...session, "ROLE-early"]);
		expect(unapproved.status, unapproved.text).toBe(0);
		expect(seen.early).toContain("credential-shaped");
		expect(seen.early).not.toContain("stopped by");
		expect(unapproved.text).toContain(`trailcam trust "${path.join(dir, "hooks.yml")}"`);
		// One approval covers each hook and the script it names.
		expect((await run(["trust", path.join(dir, "hooks.yml")], "y\n")).status).toBe(0);

		const { status, text } = await run([...session, "ROLE-main"]);
		expect(status, text).toBe(0);
		for (const who of ["main", "child", "grandchild", "evaluated"]) {
			for (const reason of ["credential-shaped", "stopped by command", "stopped by module"])
				expect(seen[who], `${who}: ${text}`).toContain(reason);
			for (const kind of ["guard", "command", "module"])
				expect(await Bun.file(path.join(cwd, `${who}-${kind}`)).exists(), `${who}-${kind}`).toBe(false);
			expect(seen[who], who).toContain("can delete a GitHub repository");
		}
		const ran = await Bun.file(tmp.join("gh.log")).text();
		expect(ran).toContain("repo view acme/child");
		expect(ran).not.toContain("delete");
		expect(second).toContain("agent child is still running");
	},
	200_000,
);
