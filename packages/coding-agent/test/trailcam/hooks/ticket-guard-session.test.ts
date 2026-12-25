import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { KittyTerminal, loadModuleSync } from "kitty-vt-wasm";

const launcher = path.resolve(import.meta.dir, "../../../../../trailcam");
const wasm = loadModuleSync(Bun.resolveSync("kitty-vt-wasm/kitty-vt.wasm", import.meta.dir));
const model = "scripted";

interface Body {
	tools?: { function: { name: string } }[];
	messages: { role: string; content: unknown }[];
}
type Call = [name: string, args: object];

const open = (repo: string, body: string): Call => [
	"bash",
	{ command: `gh pr create -R ${repo} --title x --body "${body}"`, i: "Opening" },
];

/** A temporary home whose model makes the scripted calls of each role, and whose `gh` only writes down its call. */
async function setup(tmp: TempDir, script: Record<string, Call[][]>, hooks: string) {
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

const session = ["--offline", "--no-session", "--no-lsp", "--no-title"];
const spawn: Call = [
	"task",
	{ agent: "task", name: "child", task: "ROLE-child", description: "Trying", solutionSpace: "single" },
];

test.skipIf(process.platform === "win32")(
	"a required repo refuses a pull request without a ticket, in the main session and in a started agent",
	async () => {
		using tmp = TempDir.createSync("trailcam-ticket-session-");
		const attempts = (who: string) => [open("acme/app", `${who} none`), open("acme/app", `${who} Refs ABC-1`)];
		const run = await setup(
			tmp,
			{ main: [attempts("main"), [spawn]], child: [attempts("child")] },
			"trailcam:\n  ticket-guard:\n    repos:\n      acme/*: required\n",
		);
		using _server = run.server;
		// Settings written into hooks.yml apply once the person approved them.
		const trust = Bun.spawn([launcher, "trust", run.hooksFile], {
			cwd: run.cwd,
			env: run.env,
			stdin: Buffer.from("y\n"),
			stdout: "ignore",
			stderr: "ignore",
			timeout: 30_000,
		});
		expect(await trust.exited).toBe(0);
		const child = Bun.spawn([launcher, ...session, "-p", "ROLE-main"], {
			cwd: run.cwd,
			env: run.env,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			timeout: 90_000,
		});
		const [out, err, status] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
		expect(status, `${out}\n${err}`).toBe(0);
		const opened = await run.opened();
		for (const who of ["main", "child"]) {
			expect(run.seen[who], who).toContain("a pull request in acme/app needs a ticket");
			expect(opened).toContain(`--body ${who} Refs ABC-1`);
			expect(opened).not.toContain(`${who} none`);
		}
	},
	120_000,
);

test.skipIf(process.platform === "win32")(
	"a started agent's pull request asks once on the main screen and saves the answer",
	async () => {
		using tmp = TempDir.createSync("trailcam-ticket-pty-");
		const attempts = [open("globex/site", "none"), open("globex/shop", "none")];
		const run = await setup(tmp, { main: [[spawn]], child: [attempts] }, "version: 1\n");
		using _server = run.server;
		using vt = KittyTerminal.createSync({ columns: 140, rows: 40, wasm });
		const screen = () => Array.from({ length: vt.rows }, (_, row) => vt.line(row).trimEnd()).join("\n");
		const question = /globex\/(?:site|shop): should pull requests here need a ticket\?/;
		const asked = new Set<string>();
		let changed = Promise.withResolvers<void>();
		await using terminal = new Bun.Terminal({
			cols: 140,
			rows: 40,
			data(_term, bytes) {
				vt.write(bytes);
				const title = question.exec(screen())?.[0];
				if (title) asked.add(title);
				changed.resolve();
				changed = Promise.withResolvers<void>();
			},
		});
		const proc = Bun.spawn([launcher, ...session], { cwd: run.cwd, env: run.env, terminal, timeout: 60_000 });
		// The spawn timeout ends a stuck run; the wait then reports the screen it stopped on.
		async function until(ok: () => boolean, what: string) {
			while (!ok()) {
				if (proc.exitCode !== null || proc.signalCode) throw new Error(`Missing ${what}:\n${screen()}`);
				await Promise.race([changed.promise, proc.exited]);
			}
		}
		try {
			await until(() => screen().includes("❯"), "the composer");
			terminal.write("ROLE-main\r");
			await until(() => question.test(screen()) && screen().includes("Never ask again"), "the question");
			terminal.write("\x1b[B");
			await until(() => /❯[^\n]*Yes, in all of globex's repos/.test(screen()), "the second choice");
			terminal.write("\r");
			await until(() => run.seen.child.match(/needs a ticket/g)?.length === 2, "both refusals");
			await until(() => !screen().includes("Never ask again"), "the closed question");
			expect(asked.size).toBe(1);
			expect(await Bun.file(run.hooksFile).text()).toContain("globex/*: required");
			expect(await run.opened()).toBe("");
		} finally {
			proc.kill();
			await proc.exited;
		}
	},
	90_000,
);
