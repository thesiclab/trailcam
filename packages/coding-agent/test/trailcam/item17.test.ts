import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { runGuard } from "../../../../extensions/item17/guard";
import item17, { guardTargets, parkedNote } from "../../../../extensions/item17/index";
import {
	approvalsText,
	asking,
	monitor,
	OperatorQueue,
	type Queue,
	reading,
} from "../../../../extensions/item17/indicator";
import type { Sas } from "../../../../extensions/item17/sas";
import type { ExtensionAPI, ExtensionContext, ExtensionCornerCard } from "../../src/extensibility/extensions/types";

const origin = "https://approval.example.org";
const windowReview = {
	id: "q20261210150000-00000001",
	who: "job:publisher",
	operation: "POST /items/42",
	tier: "window",
} as const;
const touch = {
	...windowReview,
	id: "q20261210150100-00000002",
	who: "job:backup",
	operation: "rotate_archive",
	tier: "touch",
} as const;
const snapshot = (...reviews: Queue["reviews"]): Queue => ({
	at: Math.floor(Date.now() / 1000),
	window_until: null,
	reviews,
});

test("only fresh, complete snapshots can offer an action", () => {
	const q = { ...snapshot(windowReview), v: 1, ok: true };
	expect(reading(q)?.reviews).toEqual([windowReview]);
	for (const data of [
		{ ...q, at: q.at - 61 },
		{ ...q, reviews: [touch, touch] },
		{ ...q, reviews: [{ ...touch, tier: "free" }] },
		{
			...q,
			reviews: [{ ...touch, operation: "bad\\u001b".replace("\\u001b", "\x1b") }],
		},
		{ ...q, reviews: [{ ...touch, id: "//elsewhere" }] },
	])
		expect(reading(data)).toBeUndefined();
	expect(approvalsText(snapshot())).toContain("nothing waits");
	expect(approvalsText(snapshot(touch))).toBe(
		"Item 17: 1 waiting. Window closed.\njob:backup · touch · rotate_archive",
	);
});

test("a denied hook or a broken guard blocks instead of running the tool or leaking its output", async () => {
	const guard =
		"const {tool_name} = JSON.parse(await Bun.stdin.text()); if (tool_name === 'Bash') process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:'Window closed'}}));";
	const cmd = [process.execPath, "-e", guard];
	const signal = AbortSignal.timeout(4000);
	expect(await runGuard(cmd, import.meta.dir, { tool_name: "Bash" }, signal)).toBe("Window closed");
	expect(await runGuard(cmd, import.meta.dir, { tool_name: "Read" }, signal)).toBeUndefined();
	for (const script of [
		'process.stdout.write("private output")',
		'process.stderr.write("private output");process.exit(2)',
	]) {
		expect(await runGuard([process.execPath, "-e", script], import.meta.dir, {}, signal)).toMatch(
			/^Item 17 guard unavailable/,
		);
	}
});

test("the key's current job comes only from a fresh, well-formed signers.json", () => {
	const at = Math.floor(Date.now() / 1000);
	const doc = { v: 1, at, yubikey: "desk", asking: { what: "approval", request: touch.id, text: "rotate_archive" } };
	expect(asking(doc)).toEqual({ what: "approval", request: touch.id, text: "rotate_archive" });
	expect(asking({ ...doc, asking: { what: "sas_on", request: null, text: "Sas Mode on" } })?.text).toBe("Sas Mode on");
	expect(asking({ ...doc, asking: { what: "sas_renew", request: null, text: "Renew fixture lease" } })?.text).toBe(
		"Renew fixture lease",
	);
	for (const bad of [
		{ ...doc, at: at - 61 },
		{ ...doc, asking: null },
		{ ...doc, asking: { ...doc.asking, what: "root" } },
		{ ...doc, asking: { ...doc.asking, request: "//elsewhere" } },
		{ ...doc, asking: { ...doc.asking, text: "a\nb" } },
	])
		expect(asking(bad)).toBeUndefined();
});

test("cards: the key's request asks for a touch, others wait, and a request that leaves shows its result", async () => {
	const drawn: (readonly ExtensionCornerCard[] | undefined)[] = [];
	const states = new Map<string, unknown>([
		[touch.id, { v: 1, ok: true, request: touch.id, state: "granted" }],
		[windowReview.id, { v: 1, ok: true, request: windowReview.id, state: "refused" }],
	]);
	const q = new OperatorQueue(
		{ setStatus() {}, notify() {}, setCornerCards: (_key, cards) => drawn.push(cards) },
		async id => states.get(id),
	);
	const texts = () => drawn.at(-1)?.map(c => c.text);
	try {
		q.update(snapshot(touch, windowReview), { what: "approval", request: touch.id, text: "rotate_archive" });
		expect(texts()).toEqual(["rotate_archive — touch YubiKey", "POST /items/42 — waiting"]);
		expect(q.showing).toBe(touch.id);
		const before = drawn.length;
		q.update(snapshot(touch, windowReview), { what: "approval", request: touch.id, text: "rotate_archive" });
		expect(drawn.length).toBe(before); // unchanged cards are not redrawn
		q.update(snapshot(windowReview));
		await Bun.sleep(0);
		expect(texts()).toEqual(["rotate_archive — approved", "POST /items/42 — waiting"]);
		expect(drawn.at(-1)?.[0].tone).toBe("success");
		q.update(snapshot());
		await Bun.sleep(0);
		expect(texts()).toEqual(["POST /items/42 — refused", "rotate_archive — approved"]);
		q.update(undefined); // unavailable is never a result
		await Bun.sleep(0);
		expect(texts()).toEqual(["POST /items/42 — refused", "rotate_archive — approved"]);
		expect(q.decided.map(({ operation, word }) => `${operation} ${word}`)).toEqual([
			"POST /items/42 refused",
			"rotate_archive approved",
		]);
	} finally {
		q.stop();
	}
	expect(drawn.at(-1)).toBeUndefined();
});

test("/sas on asks the service to use the desk YubiKey and shows the result; /sas off needs no touch", async () => {
	const calls: unknown[] = [];
	const drawn: (readonly ExtensionCornerCard[] | undefined)[] = [];
	const touched = Promise.withResolvers<unknown>();
	const m = monitor(
		origin,
		{ setStatus() {}, notify() {}, setCornerCards: (_key, cards) => drawn.push(cards) },
		async (_origin, op) => {
			calls.push(op);
			if (op === "reviews") return { ...snapshot(), ok: true, v: 1 };
			if (op === "sas/keys")
				return {
					v: 1,
					ok: true,
					credentials: [
						{ id: "phone-credential-0001", label: "phone", policy: "web-fingerprint-only" },
						{ id: "desk-credential-00001", label: "desk", policy: "desk-touch" },
					],
				};
			if (op === "sas/off") return { v: 1, ok: true };
			return touched.promise;
		},
	);
	const texts = () => drawn.at(-1)?.map(c => c.text);
	try {
		const on = m.sas("on");
		await Bun.sleep(0);
		await Bun.sleep(0);
		expect(texts()).toEqual(["Sas Mode on — touch YubiKey"]);
		await m.sas("on"); // one at a time
		touched.resolve({ v: 1, ok: true });
		await on;
		expect(texts()).toEqual(["Sas Mode on"]);
		await m.sas("off");
		expect(texts()).toEqual(["Sas Mode off", "Sas Mode on"]);
		expect(calls.filter(c => c !== "reviews")).toEqual([
			"sas/keys",
			{ sas: "on", credential: "desk-credential-00001", minutes: undefined },
			"sas/off",
		]);
	} finally {
		m.stop();
	}
});

test("Sas preflight avoids a touch for a mode conflict or a length over the site limit", async () => {
	const until = new Date(2026, 11, 14, 18, 40).getTime();
	let status: Sas = { on: false };
	const calls: unknown[] = [];
	const notices: string[] = [];
	const credential = { id: "desk-credential-00001", policy: "desk-touch" };
	const m = monitor(
		origin,
		{ setStatus() {}, notify: line => notices.push(line) },
		async (_origin, op) => {
			if (op === "reviews") return { ...snapshot(), ok: true, v: 1 };
			calls.push(op);
			return { v: 1, ok: true, default_minutes: 60, max_minutes: 240, credentials: [credential] };
		},
		{ status: async () => status },
	);
	try {
		await m.sas("renew");
		status = { on: true, until };
		await m.sas("on");
		await m.sas("renew", 241);
		expect(notices).toEqual([
			"Sas Mode is off; use /sas on",
			"Sas Mode is already on until 18:40; use /sas renew",
			"Sas Mode can be on for at most 4 h",
		]);
		expect(calls).toEqual(["sas/keys"]);
	} finally {
		m.stop();
	}
});

test("a refused Sas request shows the service's explanation, and sas_off without one says to use /sas on", async () => {
	const drawn: (readonly ExtensionCornerCard[] | undefined)[] = [];
	const refusals: unknown[] = [
		{ v: 1, error: "operator_unavailable", message: "The desk YubiKey is unreachable; try the phone." },
		{ v: 1, error: "sas_off" },
	];
	const m = monitor(
		origin,
		{ setStatus() {}, notify() {}, setCornerCards: (_key, cards) => drawn.push(cards) },
		async (_origin, op) => {
			if (op === "reviews") return { ...snapshot(), ok: true, v: 1 };
			if (op === "sas/keys")
				return { v: 1, ok: true, credentials: [{ id: "desk-credential-00001", policy: "desk-touch" }] };
			return refusals.shift();
		},
	);
	try {
		await m.sas("renew", 90);
		expect(drawn.at(-1)?.[0]).toEqual({ text: "The desk YubiKey is unreachable; try the phone.", tone: "error" });
		await m.sas("renew");
		expect(drawn.at(-1)?.[0]).toEqual({ text: "Sas Mode is off; use /sas on", tone: "error" });
	} finally {
		m.stop();
	}
});

test("MCP output cannot override a trusted tier, invent ownership, or select a ceremony URL", () => {
	const answer = `HTTP 423: github-pr-merge: window required; ${origin}/r/${touch.id}`;
	expect(parkedNote(answer, origin, [touch])).toBeUndefined();
	const actual = `Cloudflare approval required: ${origin}/r/${touch.id}; after approval, retry the same arguments`;
	const note = parkedNote(actual, origin, [touch]);
	expect(note).toContain(`pending touch request`);
	expect(note).toContain("approves or refuses it in Trailcam");
	expect(note).not.toContain("https:");
	expect(note).not.toContain("this call is waiting");
	expect(parkedNote(actual, origin, [])).toBeUndefined();
	expect(parkedNote(actual.replace(origin, "https://evil.example"), origin, [touch])).toBeUndefined();
	expect(parkedNote(actual.replace(touch.id, `${touch.id}/../`), origin, [touch])).toBeUndefined();
});

test("the window shortcut requests a ceremony once, not a grant; the open window needs no second request", async () => {
	const calls: string[] = [];
	const started = Promise.withResolvers<unknown>();
	const m = monitor(origin, { setStatus() {}, notify() {}, setCornerCards() {} }, async (_origin, route) => {
		calls.push(typeof route === "string" ? route : "tier/begin");
		return route === "reviews" ? { ...snapshot(), ok: true, v: 1 } : started.promise;
	});
	try {
		const first = m.requestWindow();
		await m.requestWindow();
		started.resolve({ v: 1, ok: true, request: touch.id });
		await first;
		expect(m.queue.current?.window_until).toBeNull();
		m.queue.update({
			...snapshot(),
			window_until: Math.floor(Date.now() / 1000) + 3600,
		});
		await m.requestWindow();
		expect(calls).toEqual(["reviews", "window/begin"]);
	} finally {
		m.stop();
	}
});

test("the guard sees every member of a Read list and refuses URL-addressed writes", () => {
	expect(guardTargets("Read", { path: "a.ts;/etc/shadow:1-2" }, () => ["/w/a.ts"])).toEqual({
		paths: ["/w/a.ts", "a.ts", "/etc/shadow:1-2"],
	});
	expect(guardTargets("Write", { path: "conflict://*" }, () => ["/w/x"])).toEqual({
		block: "Item 17 cannot check which files a URL-addressed write changes; write the file by path.",
	});
	expect(guardTargets("Edit", { path: "b.ts" }, () => [])).toEqual({
		block: "Item 17 could not identify the write targets.",
	});
	expect(guardTargets("Write", { path: "b.ts" }, () => ["/w/b.ts"])).toEqual({
		paths: ["/w/b.ts"],
	});
	expect(guardTargets("Bash", { command: "ls" }, undefined)).toEqual({
		paths: [],
	});
});

test("the guard lets a Write message an agent:// URL but still refuses other URL-addressed writes", () => {
	expect(guardTargets("Write", { path: "agent://Worker", content: "hi" }, () => [])).toEqual({ paths: [] });
	expect(guardTargets("Edit", { path: "agent://Worker" }, () => [])).toEqual({
		block: "Item 17 cannot check which files a URL-addressed write changes; write the file by path.",
	});
	expect(guardTargets("Write", { path: "local://agent://x" }, () => ["/w/x"])).toEqual({
		block: "Item 17 cannot check which files a URL-addressed write changes; write the file by path.",
	});
});

test("the guard lets an empty Write to proc://<id>/kill cancel a job but refuses every other proc:// write", () => {
	const block = { block: "Item 17 cannot check which files a URL-addressed write changes; write the file by path." };
	expect(guardTargets("Write", { path: "proc://bash-12/kill", content: "" }, () => [])).toEqual({ paths: [] });
	expect(guardTargets("Write", { path: "proc://Worker.Sub/kill", content: "" }, () => [])).toEqual({ paths: [] });
	expect(guardTargets("Write", { path: "proc://bash-12/kill", content: "x" }, () => [])).toEqual(block);
	expect(guardTargets("Write", { path: "proc://bash-12/kill" }, () => [])).toEqual(block);
	expect(guardTargets("Edit", { path: "proc://bash-12/kill" }, () => [])).toEqual(block);
	expect(guardTargets("Write", { path: "proc://bash-12", content: "" }, () => [])).toEqual(block);
	expect(guardTargets("Write", { path: "proc://bash-12/streams", content: "" }, () => [])).toEqual(block);
	expect(guardTargets("Write", { path: "proc://a/b/kill", content: "" }, () => [])).toEqual(block);
	expect(guardTargets("Write", { path: "local://proc://x/kill", content: "" }, () => [])).toEqual(block);
});

const jobReason =
	"This would run outside the Item 17 safety net. Unattended work is an Item 17 job: create it with newjob (agent-job kind).";
const installerReason =
	"This is an installed Item 17 file or live config. Changes go through an installer, not hand edits.";
const tokenReason = "The classic GitHub token is used only through its door command; never read it into a shell.";
const doorFileReason = "This file belongs to the GitHub door and is not changed from a shell command.";

async function item17Hooks(
	config?: Record<string, unknown> | ((cwd: string) => Record<string, unknown>),
	sample?: (socket: string) => Promise<string>,
) {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "item17-hooks-"));
	const siteFile = path.join(cwd, "site.json");
	const listeners = new Map<string, (event: object, ctx: ExtensionContext) => unknown>();
	const sent: unknown[][] = [];
	const tools: string[] = [];
	const pi = {
		on: (name: string, handler: (event: object, ctx: ExtensionContext) => unknown) => listeners.set(name, handler),
		registerCommand() {},
		registerShortcut() {},
		registerTool: (tool: { name: string }) => tools.push(tool.name),
		getAllTools: () => [{ name: "mcp__test__alias", mcpServerName: "test", mcpToolName: "create_schedule" }],
		sendMessage: (...args: unknown[]) => sent.push(args),
	} as unknown as ExtensionAPI;
	const ctx = { cwd, agent: { kind: "main" }, sessionManager: { getSessionId: () => "test-session" } };
	try {
		if (config)
			await Bun.write(
				siteFile,
				JSON.stringify({
					approvalOrigin: origin,
					guard: ["/bin/sh", "-c", "cat >/dev/null"],
					...(typeof config === "function" ? config(cwd) : config),
				}),
			);
		await item17(pi, { siteFile, sample });
	} catch (err) {
		await fs.rm(cwd, { recursive: true, force: true });
		throw err;
	}
	const fire = async (name: string, event: object, kind = "main") =>
		listeners.get(name)?.(event, { ...ctx, agent: { kind } } as unknown as ExtensionContext);
	const tool = (toolName: string, input: object, targets?: string[], kind?: string) =>
		fire("tool_call", { toolName, input, toolCallId: "test-call", getApprovalTargets: () => targets }, kind);
	return {
		fire,
		tool,
		tools,
		sent,
		siteFile,
		bash: (command: string) => tool("bash", { command }),
		async [Symbol.asyncDispose]() {
			await fs.rm(cwd, { recursive: true, force: true });
		},
	};
}

test("Item 17 blocks local schedulers and detached processes without blocking prose or foreground commands", async () => {
	await using hooks = await item17Hooks({});
	const blocked = { block: true, reason: jobReason };
	for (const command of [
		"crontab -e",
		"crontab jobs.txt",
		"echo '* * * * * x' | crontab -",
		"at now + 1 hour",
		"batch",
		"systemd-run --user --on-calendar=daily x",
		"systemd-run --on-unit-inactive 5m x",
		"systemctl --user enable --now x.timer",
		"systemctl enable x.timer",
		"systemctl --user start x.service",
		"systemctl --user reenable x.service",
		"cat > ~/.config/systemd/user/x.service",
		'cat >"$HOME/.config/systemd/user/x.service"',
		"tee /etc/cron.d/x",
		"cp x.timer /etc/systemd/system/",
		"mv x /var/spool/cron/x",
		"install x /etc/cron.hourly/x",
		"ln -s x /etc/systemd/system/x.timer",
		"nohup bash -c 'while true; do x; sleep 60; done' &",
		"while :; do sleep 5; done &",
		"(for ((;;)); do x; sleep 5; done) &",
		"for ((;;)) do sleep 5; done &",
		"nohup watch -n 1 cmd",
		"watch -n1 cmd &",
		"tmux new -d -s x cmd",
		"tmux new-session -d",
		"screen -dm cmd",
		"screen -d -m cmd",
		"disown",
		"setsid cmd",
		"daemonize cmd",
		"start-stop-daemon --start --exec cmd",
		"watchexec -- make",
		"entr cmd",
		"inotifywait -m dir",
		"inotifywait --monitor dir",
		"echo allowed; /usr/bin/crontab -e",
		"cat <<'END'\ncrontab -l\nEND\nat now",
	])
		expect(await hooks.bash(command), command).toEqual(blocked);
	for (const command of [
		"crontab -l",
		"crontab -u example -l",
		"systemctl --user status x.timer",
		'echo "use crontab -e"',
		"grep at file",
		"sleep 5",
		"nohup cmd",
		"watch -n 1 cmd",
		"cat < /etc/crontab",
		"cp /etc/crontab /tmp/copy",
		"tmux list-sessions",
		"tmux new echo -d",
		"screen -d existing-session",
		"inotifywait dir",
		"cat <<-'END'\n\tcrontab -e\n\tEND",
		"sleep 5; echo done &",
		"while true; do echo 'sleep'; done &",
		"kubectl create cronjob x --schedule='0 0 * * *' --image=example",
		"gh workflow run example.yml",
	])
		expect(await hooks.bash(command), command).toBeUndefined();
	expect(await hooks.tool("write", { path: "~/.config/systemd/user/x.timer" })).toEqual(blocked);
	expect(await hooks.tool("edit", { path: "elsewhere" }, ["/etc/cron.d/x"], "subagent")).toEqual(blocked);
	for (const name of ["mcp__test__create_schedule", "mcp__test__alias", "cron_create"])
		expect(await hooks.tool(name, {})).toEqual(blocked);
	expect(await hooks.tool("mcp__schedule__get_status", {})).toBeUndefined();
});

test("Item 17 protects installed paths and live config until a valid Sas Mode reading, without exempting schedulers", async () => {
	let wire = "";
	const config = { installed: ["/etc/site/**", "/srv/pub/*-mode"] };
	await using noSocket = await item17Hooks(config);
	await using hooks = await item17Hooks({ ...config, sasStatus: "/run/example.sock" }, async () => wire);
	const blocked = { block: true, reason: installerReason };
	const write = { path: "/etc/site/a/b.conf" };
	expect(await noSocket.tool("write", write)).toEqual(blocked);
	expect(await hooks.tool("write", write)).toEqual(blocked);
	expect(await hooks.tool("edit", { path: "elsewhere" }, ["/etc/site"])).toEqual(blocked);
	expect(await hooks.tool("write", { path: "~/.trailcam/agent/access.md" })).toEqual(blocked);
	const file = JSON.stringify(hooks.siteFile);
	for (const command of [
		"echo on >/srv/pub/x-mode",
		`sed -i s/a/b/ ${file}`,
		`perl -pi -e 's/a/b/' ${file}`,
		`tee ${file}`,
		`cp x ${file}`,
		`mv ${file} /tmp/item17-old`,
		`install x ${file}`,
		`ln -sf x ${file}`,
		`rsync x ${file}`,
		`rm ${file}`,
		`truncate -s 0 ${file}`,
		`chmod 600 ${file}`,
		`chown root ${file}`,
		`dd if=/dev/zero of=${file}`,
		`cat >${file} <<'END'\nexample\nEND`,
		"cd /etc/site && rm a",
	])
		expect(await hooks.bash(command), command).toEqual(blocked);
	for (const command of [
		"cat /etc/site/a",
		`sed s/a/b/ ${file}`,
		`cp ${file} /tmp/site-copy`,
		"echo on > /srv/pub/sub/x-mode",
	])
		expect(await hooks.bash(command), command).toBeUndefined();
	wire = JSON.stringify({ mode: "active", seconds_left: 20, valid_for_ms: 0 });
	expect(await hooks.tool("write", write)).toEqual(blocked);
	wire = JSON.stringify({ mode: "active", seconds_left: 20, valid_for_ms: 1000 });
	expect(await hooks.tool("write", write, [write.path])).toBeUndefined();
	expect(await hooks.bash("crontab -e")).toEqual({ block: true, reason: jobReason });
});

test("eval's write(), which names no targets, passes only for an ordinary file in a temporary folder", async () => {
	const refused = "Item 17 could not identify the write targets.";
	// The configured guard answers with the file it was asked about.
	const guard =
		"const {tool_input} = JSON.parse(await Bun.stdin.text()); if (tool_input.file_path?.endsWith('.key')) process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:tool_input.file_path}}));";
	await using hooks = await item17Hooks(cwd => ({
		guard: [process.execPath, "-e", guard],
		installed: [path.join(cwd, "installed/**")],
	}));
	const dir = await fs.realpath(path.dirname(hooks.siteFile));
	const write = (file: string) =>
		hooks.fire("tool_call", { toolName: "write", toolCallId: "test-call", input: { path: file, content: "x" } });
	const reason = async (file: string) => ((await write(file)) as { reason?: string } | undefined)?.reason;

	expect(await write(path.join(dir, "new/scratch.txt"))).toBeUndefined();
	await Bun.write(path.join(dir, "a.key"), "x");
	await fs.symlink(path.join(dir, "a.key"), path.join(dir, "key-link"));
	expect(await reason(path.join(dir, "key-link"))).toBe(path.join(dir, "a.key"));
	await Bun.write(path.join(dir, "installed/file"), "x");
	await fs.symlink(path.join(dir, "installed"), path.join(dir, "installed-link"));
	expect(await reason(path.join(dir, "installed-link/file"))).toBe(installerReason);

	await fs.symlink("/etc/passwd", path.join(dir, "outside"));
	await fs.symlink("/nonexistent/new", path.join(dir, "dangling"));
	await fs.link(path.join(dir, "a.key"), path.join(dir, "hard"));
	for (const file of ["outside", "dangling", "hard", "$$SEC1$$"])
		expect(await reason(path.join(dir, file)), file).toBe(refused);
	expect(await reason("/etc/passwd")).toBe(refused);
});

test("GitHub authentication and configured classic token access go through the door", async () => {
	await using defaultSite = await item17Hooks(cwd => ({
		access: { file: path.join(cwd, "access.md"), doors: cwd },
	}));
	for (const [command, sub] of [
		["gh auth token", "token"],
		["gh auth login", "login"],
		["gh auth refresh", "refresh"],
		["gh auth setup-git", "setup-git"],
		["gh auth status --hostname example.test --show-token", "status"],
	]) {
		expect(await defaultSite.bash(command), command).toEqual({
			block: true,
			reason: `gh auth ${sub} is blocked: it would store or print a GitHub token. Add a GitHub door first.`,
		});
	}
	expect(await defaultSite.bash("gh auth status")).toBeUndefined();
	await Bun.write(path.join(path.dirname(defaultSite.siteFile), "github.json"), '{"v":2,"door":"github"}');
	expect(await defaultSite.bash("gh auth token")).toEqual({
		block: true,
		reason: "gh auth token is blocked: it would store or print a GitHub token. Use the GitHub door.",
	});
	await using configured = await item17Hooks({ githubToken: { item: "item-name", protect: ["/etc/example-door"] } });
	for (const command of ['vault read "ITEM-NAME"', "cat < /tmp/item-name", "cat <<< 'item-name'", "echo item-name"])
		expect(await configured.bash(command), command).toEqual({ block: true, reason: tokenReason });
	for (const command of [
		'echo "item-name"',
		"printf '%s' 'item-name'",
		"grep 'item-name' file",
		"rg 'item-name' file",
		'git commit -m "Mention item-name"',
		"cat <<'END'\nvault read item-name\nEND",
		"cat /etc/example-door",
	])
		expect(await configured.bash(command), command).toBeUndefined();
	for (const command of ["tee /etc/example-door", "dd of=/etc/example-door", "cp new /etc/example-door"])
		expect(await configured.bash(command), command).toEqual({ block: true, reason: doorFileReason });
});

test("the agent gets no tool that adds to the access map", async () => {
	await using hooks = await item17Hooks(cwd => ({ access: { file: path.join(cwd, "access.md") } }));
	expect(hooks.tools).not.toContain("access_note");
});

test("only the final main-agent reply gets one scheduler warning, including mentions in code blocks", async () => {
	await using hooks = await item17Hooks({});
	const reply = (text: string) => ({ role: "assistant", stopReason: "stop", content: [{ type: "text", text }] });
	const end = (text: string) => ({ messages: [reply(text)] });
	const cron = end("Add a cron entry that runs it every night");
	await hooks.fire("agent_end", cron, "subagent");
	await hooks.fire("agent_end", { ...cron, willContinue: true });
	await hooks.fire("agent_end", end("Add a cron entry that runs it every night, or use newjob."));
	expect(hooks.sent).toEqual([]);
	await hooks.fire("agent_end", cron);
	await hooks.fire("agent_end", cron);
	await hooks.fire("agent_end", end("Run it daily with:\n```sh\nsystemd-run --on-calendar=daily x\n```"));
	const note = [
		{
			customType: "item17-schedule",
			content: "Implementing this job may be outside of the Item 17 safety net.",
			display: true,
			attribution: "agent",
		},
	];
	expect(hooks.sent).toEqual([note, note]);
});

test("only a valid site explains Item 17 jobs and Sas Mode to the main agent and subagents", async () => {
	const event = { systemPrompt: ["existing instruction"] };
	await using enabled = await item17Hooks({});
	await using missing = await item17Hooks();
	for (const kind of ["main", "subagent"]) {
		expect(await enabled.fire("before_agent_start", event, kind)).toEqual({
			systemPrompt: [
				...event.systemPrompt,
				expect.stringMatching(/newjob[\s\S]*\/sas on \[length\][\s\S]*\/sas renew \[length\]/),
			],
		});
		expect(await missing.fire("before_agent_start", event, kind)).toBeUndefined();
	}
	for (const invalid of [
		{ installed: ["not-absolute"] },
		{ installed: ["/etc/*/file"] },
		{ installed: ["/etc/bad\0path"] },
		{ githubToken: { item: "", protect: [] } },
		{ githubToken: { item: "bad\0item", protect: [] } },
		{ githubToken: { item: "item", protect: ["relative"] } },
	]) {
		await using site = await item17Hooks(invalid);
		expect(await site.fire("before_agent_start", event)).toBeUndefined();
		expect(await site.bash("gh auth status")).toMatchObject({ block: true });
	}
});
