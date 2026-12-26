import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { YAML } from "bun";
import { readOldRecord } from "../../src/trailcam/claude-import/old-record";
import { importedMemory } from "../../src/trailcam/claude-import/memory";
import { type ImportWhere, planClaudeImport } from "../../src/trailcam/claude-import/plan";
import { digest, recordFile } from "../../src/trailcam/claude-import/store";
import { editUserHooks, hooksFilePath, readUserHooks } from "../../src/trailcam/hooks/file";

let where: ImportWhere;
let root: string;
const src = path.resolve(import.meta.dir, "../../src/trailcam");
const secret = "synthetic-private-sentinel";
const agent =
	"---\nname: inspector\ndescription: Inspect a fixture\ntools: Grep, WebSearch\nmodel: inherit\n---\ninspect the fixture\n";
beforeEach(async () => {
	root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "trailcam-import-")));
	where = {
		home: path.join(root, "home"),
		cwd: path.join(root, "workspace"),
		agentDir: path.join(root, "home/.trailcam/agent"),
		env: {},
	};
	await fs.mkdir(where.cwd);
});
afterEach(async () => {
	await fs.rm(root, { recursive: true, force: true });
});
async function write(file: string, data: unknown) {
	await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	await Bun.write(file, typeof data === "string" ? data : JSON.stringify(data));
}
const user = (file: string) => path.join(where.home, ".claude", file);
const project = (file: string) => path.join(where.cwd, ".claude", file);
const mine = (file: string) => path.join(where.agentDir, file);
const memory = (cwd = where.cwd) => user(`projects/${cwd.replace(/[^a-zA-Z0-9]/g, "-")}/memory/MEMORY.md`);
const text = (file: string) => Bun.file(file).text();
const exists = (file: string) => Bun.file(file).exists();
const config = async () => YAML.parse(await text(mine("config.yml"))) as Record<string, any>;
const command = (run: string, extra = {}) => ({ hooks: [{ type: "command", command: run, ...extra }] });
async function apply(undo = false) {
	const plan = await planClaudeImport(where, undo);
	await plan.apply();
	return plan;
}
/** Every path below `dir` with its bytes, mode and time of change. */
async function snapshot(dir: string) {
	const found: Record<string, unknown> = {};
	for (const name of (await fs.readdir(dir, { recursive: true })).sort()) {
		const file = path.join(dir, name);
		const stat = await fs.stat(file);
		found[name] = [stat.mode, stat.mtimeMs, stat.isFile() ? digest(await fs.readFile(file)) : "folder"];
	}
	return found;
}
async function fixture() {
	await write(user("settings.json"), {
		model: "sonnet",
		env: { INPUT: `\${FROM_LAUNCH}`, PRIVATE: secret, FIXTURE_DIR: path.join(where.home, "data-fixture") },
		hooks: {
			PreToolUse: [
				{ matcher: "Bash|Edit", ...command("python3 ~/.claude/hooks/check.py --strict", { timeout: 5 }) },
			],
			SessionStart: [command("bash /opt/fixture/outside.sh")],
			Notification: [command("bash ~/.claude/hooks/bell.sh")],
			Stop: [command("python3 $HOME/.claude/hooks/spawn-guard.py")],
		},
		permissions: {
			allow: ["Bash", "Read", "WebSearch"],
			ask: ["Read(~/protected/**)"],
			deny: ["Edit", "Bash(rm:*)"],
		},
		statusLine: { type: "command", command: secret },
	});
	await write(
		user("hooks/check.py"),
		"import json, sys\nfrom lib.words import WORD\nimport helper\nprint(WORD + helper.END + open(__file__.replace('check.py', 'list.txt')).read())\n",
	);
	await write(user("hooks/helper.py"), "END = '!'\n");
	await write(user("hooks/lib/__init__.py"), "");
	await write(user("hooks/lib/words.py"), "WORD = 'beside'\n");
	await write(user("hooks/list.txt"), "listed");
	await write(user("hooks/unrelated.py"), "pass\n");
	await write(user("hooks/spawn-guard.py"), "my own spawn guard\n");
	await write(user("CLAUDE.md"), "User fixture context\n@more/style.md\n");
	await write(user("more/style.md"), "Short sentences.");
	await write(user("commands/group/review.md"), "---\nargument-hint: input\n---\nInspect $ARGUMENTS");
	await write(user("commands/shell.md"), "!`echo fixture`");
	await write(user("agents/team/inspect.md"), agent);
	await write(user("skills/catalog/SKILL.md"), "---\nname: catalog\ndescription: Offline fixture\n---\nskill body");
	await write(user("skills/catalog/scripts/run.sh"), "echo run\n");
	await write(memory(), "- [Topic](topic.md)\n");
	await write(path.join(path.dirname(memory()), "topic.md"), "topic text\n");
	await write(path.join(where.home, ".claude.json"), {
		mcpServers: {
			public: { type: "http", url: "https://example.invalid", headers: { Authorization: `Bearer \${FROM_LAUNCH}` } },
			private: { command: "unused", env: { TOKEN: secret } },
			flagged: { command: "unused", args: ["--api-key", secret] },
		},
		projects: { [where.cwd]: { mcpServers: { local: { command: "local-command" } } } },
	});
}

test("the preview names every copy and every item left out, and shows no value or writes anything", async () => {
	await fixture();
	const plan = await planClaudeImport(where);
	const rows = plan.rows.join("\n");
	for (const part of [
		"hooks.Notification stays with Claude Code",
		"statusLine",
		"grant would be broader",
		"SKIP env.PRIVATE",
		"MCP private: use environment references",
		"MCP flagged: it holds a literal key",
		"MCP local: only for this project",
		"Claude shell substitution",
		`COPY ${user("hooks/lib/words.py")} → ${mine("hook-scripts/hooks/lib/words.py")}`,
	])
		expect(rows).toContain(part);
	expect(rows).not.toContain(secret);
	expect(await exists(where.agentDir)).toBe(false);
	await expect(fs.readdir(where.agentDir)).rejects.toMatchObject({ code: "ENOENT" });
});

test("each kind of item is copied into the user's own files, and Claude Code's folder is not touched", async () => {
	await fixture();
	const before = await snapshot(user(""));
	const plan = await apply();
	const exports = `export INPUT="\${FROM_LAUNCH-}"; export FIXTURE_DIR="\${FIXTURE_DIR:-${path.join(where.home, "data-fixture")}}"`;
	expect((await readUserHooks(where.agentDir)).hooks).toEqual([
		{
			name: "check",
			when: "before-tool",
			match: "Bash|Edit",
			run: `${exports}; python3 ${mine("hook-scripts/hooks/check.py")} --strict`,
			timeout: 5,
		},
		{ name: "outside", when: "session-start", run: `${exports}; bash /opt/fixture/outside.sh` },
	]);
	expect(await text(mine("AGENTS.md"))).toBe("User fixture context\nShort sentences.\n");
	expect(await text(mine("skills/catalog/scripts/run.sh"))).toBe("echo run\n");
	expect(await text(mine("memory/topic.md"))).toBe("topic text\n");
	expect(await config()).toEqual({
		modelRoles: { default: "sonnet" },
		// The rm rule has no equivalent, so Bash is not allowed as a whole.
		tools: {
			approval: { edit: "deny", web_search: "allow" },
			restrictedFolders: [path.join(where.home, "protected"), user(".credentials.json")],
		},
	});
	expect(JSON.parse(await text(mine("mcp.json"))).mcpServers).toEqual({
		public: { type: "http", url: "https://example.invalid", headers: { Authorization: `Bearer \${FROM_LAUNCH}` } },
	});
	expect(plan.notices.join("\n")).toContain("Look at the copied scripts");
	expect((await fs.stat(recordFile(where.agentDir))).mode & 0o777).toBe(0o600);
	await apply(true);
	expect(await snapshot(user(""))).toEqual(before);
});

test("a hook that Trailcam or Essence ships is archived with its script, and the user is told", async () => {
	await fixture();
	const { notices } = await apply();
	const folder = mine("hooks-archive/spawn-guard");
	expect(notices).toContain(
		`Trailcam or Essence has its own spawn-guard, so yours is not used. A copy is in ${folder}`,
	);
	expect(await text(path.join(folder, "spawn-guard.py"))).toBe("my own spawn guard\n");
	expect(JSON.parse(await text(path.join(folder, "claude-code-hook.json")))[0].event).toBe("Stop");
	expect(await exists(mine("hook-scripts/hooks/spawn-guard.py"))).toBe(false);
});

test("a script named after the removed restart check is copied as the user's own hook", async () => {
	await write(user("hooks/restart-claim-guard.py"), "mine\n");
	await write(user("settings.json"), {
		hooks: { Stop: [command("python3 ~/.claude/hooks/restart-claim-guard.py")] },
	});
	const { notices } = await apply();
	expect((await readUserHooks(where.agentDir)).hooks.map(hook => hook.name)).toEqual(["restart-claim-guard"]);
	expect(notices.join("\n")).not.toContain("has its own");
});

test("a hook is not archived because its text contains essence", async () => {
	await write(user("scripts/essence-tickets.sh"), "echo mine\n");
	await write(user("settings.json"), {
		hooks: {
			Stop: [command("bash ~/.claude/scripts/essence-tickets.sh")],
			SessionStart: [command("echo read the essence pages"), command("bash ~/.claude/scripts/essence-now.sh")],
		},
	});
	await apply();
	expect((await readUserHooks(where.agentDir)).hooks.map(hook => hook.name)).toEqual([
		"essence-tickets",
		"session-start-hook",
	]);
});

test("a second import changes nothing, and a later one brings only what changed in Claude Code", async () => {
	await fixture();
	await apply();
	const before = await snapshot(where.agentDir);
	expect((await apply()).changed).toBe(false);
	expect(await snapshot(where.agentDir)).toEqual(before);
	await write(user("hooks/helper.py"), "END = '?'\n");
	await write(user("CLAUDE.md"), "Newer context\n");
	await write(mine("AGENTS.md"), "My own edit\n");
	const plan = await apply();
	expect(await text(mine("hook-scripts/hooks/helper.py"))).toBe("END = '?'\n");
	expect(await text(mine("AGENTS.md"))).toBe("My own edit\n");
	expect(plan.notices.join("\n")).toContain(`KEEP ${mine("AGENTS.md")}`);
});

test("what the user already has in Trailcam wins, and each difference is reported", async () => {
	await fixture();
	const skill = "---\nname: catalog\ndescription: Mine\n---\nmine";
	await write(mine("skills/my-catalog/SKILL.md"), skill);
	await write(mine("agents/mine.md"), agent.replace("inspect the fixture", "mine"));
	await write(mine("AGENTS.md"), "Mine\n");
	await write(mine("mcp.json"), { mcpServers: { public: { command: "mine" } } });
	const settings =
		"# my settings\nmodelRoles:\n  default: opus\ntools:\n  approval:\n    edit: allow\n  restrictedFolders: [~/own]\n";
	await write(mine("config.yml"), settings);
	await write(
		hooksFilePath(where.agentDir),
		"version: 1\nhooks:\n  - name: check # mine\n    when: reply\n    run: mine\n",
	);
	const { notices } = await apply();
	const told = notices.join("\n");
	for (const kept of [
		`KEEP ${mine("skills/my-catalog")}`,
		`KEEP ${mine("agents/mine.md")}`,
		`KEEP ${mine("AGENTS.md")}`,
		"KEEP MCP public",
		"KEEP modelRoles.default: opus",
		"KEEP tools.approval.edit: allow",
		"KEEP tools.restrictedFolders",
		"KEEP hook check",
	])
		expect(told).toContain(kept);
	expect(await exists(mine("skills/catalog/SKILL.md"))).toBe(false);
	expect(await text(mine("AGENTS.md"))).toBe("Mine\n");
	expect(await text(mine("config.yml"))).toStartWith("# my settings\n");
	expect(await config()).toMatchObject({
		modelRoles: { default: "opus" },
		tools: { approval: { edit: "allow", web_search: "allow" }, restrictedFolders: ["~/own"] },
	});
	expect((await readUserHooks(where.agentDir)).hooks[0]).toEqual({ name: "check", when: "reply", run: "mine" });
	await apply(true);
	expect(await text(mine("skills/my-catalog/SKILL.md"))).toBe(skill);
	expect(await config()).toEqual(YAML.parse(settings) as Record<string, unknown>);
	expect(await text(hooksFilePath(where.agentDir))).toContain("check # mine");
});

test("undo leaves no copy behind", async () => {
	await fixture();
	await write(mine("notes.md"), "mine");
	await apply();
	await apply(true);
	const left = (await fs.readdir(where.agentDir, { recursive: true })).filter(name => !name.endsWith(".lock")).sort();
	expect(left).toEqual(["config.yml", "hooks.yml", "mcp.json", "notes.md"]);
	expect(await config()).toEqual({});
	expect((await readUserHooks(where.agentDir)).hooks).toEqual([]);
	expect(JSON.parse(await text(mine("mcp.json"))).mcpServers).toEqual({});
	expect((await planClaudeImport(where, true)).changed).toBe(false);
});

test("undo keeps what the user changed since the import", async () => {
	await fixture();
	await apply();
	await write(mine("skills/catalog/SKILL.md"), "edited");
	await editUserHooks(where.agentDir, file => {
		file.hooks[0].timeout = 9;
	});
	await write(mine("config.yml"), (await text(mine("config.yml"))).replace("sonnet", "opus"));
	const { notices } = await apply(true);
	expect(notices.join("\n")).toContain(`KEEP ${mine("skills/catalog/SKILL.md")}`);
	expect(await text(mine("skills/catalog/SKILL.md"))).toBe("edited");
	expect(await exists(mine("skills/catalog/scripts/run.sh"))).toBe(false);
	expect((await readUserHooks(where.agentDir)).hooks.map(hook => [hook.name, hook.timeout])).toEqual([["check", 9]]);
	expect(await config()).toEqual({ modelRoles: { default: "opus" } });
});

test("a second project's memory gets its own folder and its own index", async () => {
	await fixture();
	await apply();
	const other = path.join(root, "other");
	await fs.mkdir(other);
	await write(memory(other), "other index\n");
	where = { ...where, cwd: other };
	await apply();
	const second = mine(path.join("memory", path.basename(path.dirname(path.dirname(memory(other)))), "MEMORY.md"));
	expect(await text(second)).toBe("other index\n");
	const sent = async (cwd: string) =>
		(await importedMemory({ ...where, cwd, repoRoot: null })).items.map(file => file.content);
	expect(await sent(other)).toEqual(["other index\n"]);
	expect(await sent(path.join(root, "workspace"))).toEqual(["- [Topic](topic.md)\n"]);
	expect(await sent(path.join(root, "third"))).toEqual([]);
});

test("the memory index of an import by 3.0.1 is sent in its own project only, and cut as in 2.1.0", async () => {
	await fixture();
	await write(memory(), Array.from({ length: 210 }, (_, i) => `line ${i + 1}`).join("\n"));
	await apply();
	const record = JSON.parse(await text(recordFile(where.agentDir)));
	const index = mine("memory/MEMORY.md");
	const name = where.cwd.replace(/[^a-zA-Z0-9]/g, "-");
	await write(recordFile(where.agentDir), { ...record, reread: [index], memory: { [name]: "memory" } });
	const sent = async (cwd: string) => (await importedMemory({ ...where, cwd, repoRoot: null })).items;
	const [file] = await sent(where.cwd);
	expect(file.path).toBe(index);
	expect(file.content).toEndWith("line 200");
	expect(await sent(path.join(root, "other"))).toEqual([]);
	// Importing again keeps the folder and notes the project itself.
	await apply();
	expect(JSON.parse(await text(recordFile(where.agentDir))).memory).toEqual({ [where.cwd]: "memory" });
	expect(await exists(index)).toBe(true);
});

test("a project's own Claude files are named as not applying, deny and ask rules apart, and are not copied", async () => {
	await write(project("settings.json"), {
		model: "haiku",
		permissions: { deny: ["Read(./secrets/**)"], ask: ["Bash(git push:*)"] },
		hooks: { Stop: [command("project-check")] },
	});
	await write(project("agents/local.md"), agent);
	const told = (await apply()).notices.join("\n");
	expect(told).toContain(`${project("settings.json")} stays with the project and does not apply in Trailcam`);
	expect(told).toContain("deny rules do not protect you in Trailcam: Read(./secrets/**)");
	expect(told).toContain("ask rules do not protect you in Trailcam: Bash(git push:*)");
	expect(told).toContain("does not apply in Trailcam: local.md");
	expect((await readUserHooks(where.agentDir)).hooks).toEqual([]);
	expect(await config()).not.toHaveProperty("modelRoles");
	expect(await exists(mine("agents/local.md"))).toBe(false);
});

test("a link from Trailcam into Claude Code's folder is never written through", async () => {
	await fixture();
	await fs.mkdir(mine("skills"), { recursive: true, mode: 0o700 });
	await fs.symlink(user("skills/catalog"), mine("skills/catalog"));
	const before = await snapshot(user(""));
	const { notices } = await apply();
	expect(notices.join("\n")).toContain("is a link into Claude Code's folder");
	expect(await snapshot(user(""))).toEqual(before);
});

test("nothing is written when a file changed after the preview, and a broken source is not quoted", async () => {
	await fixture();
	const plan = await planClaudeImport(where);
	await write(mine("AGENTS.md"), "just written\n");
	await expect(plan.apply()).rejects.toThrow("changed since this preview");
	expect(await exists(recordFile(where.agentDir))).toBe(false);
	await write(user("settings.json"), `{${secret}`);
	await expect(planClaudeImport(where)).rejects.toThrow(`Expected a JSON object: ${user("settings.json")}`);
});

test("a profile inside the project is refused", async () => {
	await expect(planClaudeImport({ ...where, agentDir: path.join(where.cwd, "profile") })).rejects.toThrow(
		"outside the project",
	);
});

test("the old record can still be read for the upgrade", async () => {
	expect(await readOldRecord(where.agentDir)).toBeUndefined();
	const file = mine("claude-code-import.json");
	await write(file, { version: 1, projects: { [where.cwd]: { hooks: [] } } });
	expect(Object.keys((await readOldRecord(where.agentDir))!.projects)).toEqual([where.cwd]);
	await write(file, { version: 2 });
	await expect(readOldRecord(where.agentDir)).rejects.toThrow("Not a Claude Code import record");
});

test.skipIf(process.platform === "win32")(
	"with Claude Code's folder gone, Trailcam still loads everything and the hook still runs",
	async () => {
		await fixture();
		// A 2.x record beside the copies must not bring the old links back.
		await write(mine("claude-code-import.json"), {
			version: 1,
			user: { assets: [{ kind: "command", file: user("commands/shell.md"), name: "linked" }], model: "haiku" },
			projects: {},
		});
		await apply();
		await fs.rm(user(""), { recursive: true });
		await fs.rm(path.join(where.home, ".claude.json"));
		const run = Bun.spawn(
			[
				process.execPath,
				"--no-env-file",
				"--no-install",
				"-e",
				`
	import { enableTrailcam } from ${JSON.stringify(path.join(src, "policy.ts"))};
	import { editApprovals, fingerprint } from ${JSON.stringify(path.join(src, "trust-store.ts"))};
	import { loadCapability } from ${JSON.stringify(path.join(src, "../discovery/index.ts"))};
	import { discoverAgents } from ${JSON.stringify(path.join(src, "../task/discovery.ts"))};
	import { Settings } from ${JSON.stringify(path.join(src, "../config/settings.ts"))};
	enableTrailcam();
	const cwd = ${JSON.stringify(where.cwd)}, agentDir = ${JSON.stringify(where.agentDir)};
	const load = async id => (await loadCapability(id, { cwd })).items;
	const settings = await Settings.loadIsolated({ cwd, agentDir });
	const untrusted = (await load("mcps")).length;
	const mcp = agentDir + "/mcp.json";
	await editApprovals(cwd, () => [{ path: mcp, ...fingerprint(mcp) }]);
	console.log(JSON.stringify({
		untrusted,
		servers: (await load("mcps")).map(s => s.name),
		context: (await load("context-files")).map(c => c.content),
		commands: (await load("slash-commands")).map(c => c.name),
		skills: (await load("skills")).map(s => s.name),
		agents: (await discoverAgents(cwd)).agents.filter(a => a.source === "user").map(a => [a.name, a.tools]),
		model: settings.getModelRole("default"),
	}));`,
			],
			{
				cwd: where.cwd,
				env: { PATH: process.env.PATH, HOME: where.home, PI_CONFIG_DIR: ".trailcam", FROM_LAUNCH: "value" },
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const [out, err, status] = await Promise.all([run.stdout.text(), run.stderr.text(), run.exited]);
		expect(status, err).toBe(0);
		expect(JSON.parse(out)).toEqual({
			untrusted: 0,
			servers: ["public"],
			context: ["User fixture context\nShort sentences.\n", "- [Topic](topic.md)\n"],
			commands: ["group:review"],
			skills: ["catalog"],
			agents: [["inspector", ["grep", "web_search"]]],
			model: "sonnet",
		});
		const [hook] = (await readUserHooks(where.agentDir)).hooks;
		const ran = Bun.spawnSync(["bash", "-c", hook.run!], { cwd: where.cwd, env: { PATH: process.env.PATH } });
		expect(ran.stdout.toString(), ran.stderr.toString()).toBe("beside!listed\n");
	},
);

test.skipIf(process.platform === "win32")(
	"imported hooks run in a real session after approval, with Claude Code's folder gone",
	async () => {
		const model = "scripted";
		const outside = path.join(where.home, "tools");
		await write(user("settings.json"), {
			env: { GUARD_DIR: user("hooks"), TOOLS_DIR: outside, CHOSEN: `\${FROM_LAUNCH}` },
			hooks: {
				PreToolUse: [{ matcher: "Bash", ...command('python3 "$GUARD_DIR"/stop.py "$CHOSEN"') }],
				SessionStart: [command("sh $TOOLS_DIR/start.sh")],
			},
		});
		await write(
			user("hooks/stop.py"),
			"import json, sys\nfrom words import WHY\nif 'touch' in json.load(sys.stdin)['tool_input']['command']:\n    print(WHY, sys.argv[1:], file=sys.stderr)\n    sys.exit(2)\n",
		);
		await write(user("hooks/words.py"), "WHY = 'stopped by the copy for'\n");
		await write(path.join(outside, "start.sh"), 'echo "$TOOLS_DIR" > started\n');

		const results: string[] = [];
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				if (request.method === "GET") return Response.json({ object: "list", data: [{ id: model }] });
				const { messages } = (await request.json()) as { messages: { role: string; content: unknown }[] };
				const answered = messages.filter(message => message.role === "tool");
				if (answered.length) results.push(JSON.stringify(answered));
				const call = { name: "bash", arguments: JSON.stringify({ command: "touch made", i: "Trying" }) };
				const delta = answered.length
					? { content: "Done." }
					: { tool_calls: [{ index: 0, id: "call", type: "function", function: call }] };
				const choices = [{ index: 0, delta, finish_reason: answered.length ? "stop" : "tool_calls" }];
				const chunk = { id: "reply", object: "chat.completion.chunk", model, choices };
				return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
					headers: { "Content-Type": "text/event-stream" },
				});
			},
		});
		const models = [{ id: model, name: model, contextWindow: 65536, maxTokens: 1024 }];
		const loopback = { baseUrl: `${server.url.origin}/v1`, api: "openai-completions", auth: "none", models };
		await write(mine("models.yml"), { providers: { loopback } });
		await write(mine("config.yml"), {
			modelRoles: { default: `loopback/${model}` },
			startup: { checkUpdate: false, setupWizard: false },
		});
		await apply();
		await fs.rm(user(""), { recursive: true });

		async function run(args: string[], input = "") {
			const child = Bun.spawn([path.resolve(src, "../../../../trailcam"), ...args], {
				cwd: where.cwd,
				env: {
					HOME: where.home,
					PATH: process.env.PATH,
					FROM_LAUNCH: "launch value",
					BUN_CONFIG_NO_INSTALL: "1",
					HTTP_PROXY: "http://127.0.0.1:9",
					HTTPS_PROXY: "http://127.0.0.1:9",
					NO_PROXY: "127.0.0.1,localhost",
				},
				stdin: Buffer.from(input),
				stdout: "pipe",
				stderr: "pipe",
				timeout: 60_000,
			});
			const [out, err, status] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
			expect(status, `${out}\n${err}`).toBe(0);
			return err;
		}
		const session = ["--offline", "--no-session", "--no-lsp", "--no-title", "-p", "Go"];
		const made = path.join(where.cwd, "made");
		const started = path.join(where.cwd, "started");
		const unapproved = await run(session);
		expect(unapproved).toContain(mine("hooks.yml"));
		expect([await exists(made), await exists(started)]).toEqual([true, false]);
		await fs.rm(made);
		// One approval covers each hook and the script it names.
		await run(["trust", mine("hooks.yml")], "y\n");
		await run(session);
		expect(results.at(-1)).toContain("stopped by the copy for ['launch value']");
		expect(await exists(made)).toBe(false);
		expect(await text(started)).toBe(`${outside}\n`);
	},
	200_000,
);

test("the CLI previews without a terminal, refuses piped confirmation, and leaves the profile untouched", async () => {
	await write(user("settings.json"), {
		model: "haiku",
		env: { PRIVATE: secret },
	});
	const args = [
		process.execPath,
		"--no-env-file",
		"--no-install",
		path.join(src, "../trailcam-entry.ts"),
		"import",
		"claude-code",
	];
	const env = {
		HOME: where.home,
		USERPROFILE: where.home,
		PATH: process.env.PATH,
		PI_CONFIG_DIR: ".trailcam",
		PI_BUNDLED: "true",
	};
	for (const dry of [true, false]) {
		const proc = Bun.spawn(dry ? [...args, "--dry-run"] : args, {
			cwd: where.cwd,
			env,
			stdin: Buffer.from("y\n"),
			stdout: "pipe",
			stderr: "pipe",
		});
		const [out, err, code] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
		expect(code, err).toBe(dry ? 0 : 1);
		expect(out).toContain("modelRoles.default: haiku");
		expect(out + err).not.toContain(secret);
		if (!dry) expect(err).toContain("Run in a terminal");
		expect(await Bun.file(recordFile(where.agentDir)).exists()).toBe(false);
	}
});

test.skipIf(process.platform === "win32")(
	"first-run review requires a second affirmative answer to apply",
	async () => {
		await write(user("settings.json"), { model: "opus" });
		const env = {
			HOME: where.home,
			USERPROFILE: where.home,
			PATH: process.env.PATH,
			PI_CONFIG_DIR: ".trailcam",
			PI_BUNDLED: "true",
		};
		const program = `import {initializeTrailcamHome} from ${JSON.stringify(path.join(src, "import-omp.ts"))};await initializeTrailcamHome(true)`;
		for (const yes of [false, true]) {
			let out = "",
				step = 0;
			await using tty = new Bun.Terminal({
				cols: 120,
				rows: 30,
				data(terminal, chunk) {
					out += new TextDecoder().decode(chunk);
					if (step === 0 && out.includes("Review your Claude Code setup")) {
						step++;
						terminal.write("y\n");
					}
					if (step === 1 && out.includes("Apply this plan?")) {
						step++;
						terminal.write(yes ? "y\n" : "n\n");
					}
				},
			});
			const child = Bun.spawn([process.execPath, "--no-env-file", "--no-install", "-e", program], {
				cwd: where.cwd,
				env,
				terminal: tty,
				timeout: 3000,
			});
			expect(await child.exited, out).toBe(0);
			expect(step).toBe(2);
			expect(out.indexOf("modelRoles.default: opus")).toBeLessThan(out.indexOf("Apply this plan?"));
			expect(await Bun.file(recordFile(where.agentDir)).exists()).toBe(yes);
			if (!yes) await fs.rmdir(path.join(where.home, ".trailcam"));
		}
	},
);
