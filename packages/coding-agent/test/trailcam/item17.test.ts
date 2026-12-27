import * as zod from "@oh-my-pi/omptype/zod";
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
	const doc = { v: 1, at, yubikey: "qwoyn", asking: { what: "approval", request: touch.id, text: "rotate_archive" } };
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
	const pi = {
		on: (name: string, handler: (event: object, ctx: ExtensionContext) => unknown) => listeners.set(name, handler),
		registerCommand() {},
		registerShortcut() {},
		registerTool() {},
		zod,
		getAllTools: () => [{ name: "mcp__test__alias", mcpServerName: "test", mcpToolName: "create_schedule" }],
		sendMessage() {},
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
		siteFile,
		bash: (command: string) => tool("bash", { command }),
		async [Symbol.asyncDispose]() {
			await fs.rm(cwd, { recursive: true, force: true });
		},
	};
}

test("Item 17 lets background starts, cron, timers and scheduler tools through", async () => {
	await using hooks = await item17Hooks({});
	for (const command of [
		"nohup ./server &",
		"setsid python3 -m http.server &",
		"./server & disown",
		"daemonize cmd",
		"start-stop-daemon --start --exec cmd",
		"tmux new -d -s x 'cd /tmp/x && ./server'",
		"screen -dmS x cmd",
		"systemd-run --user --unit=x ./server",
		"systemctl --user enable --now x.service",
		"setsid qemu-system-x86_64 -m 2G < /dev/null > vm.log 2>&1 &",
		"watchexec -- make",
		"ls | entr -r ./server",
		"watch -n 1 cmd &",
		"inotifywait -m dir | while read f; do make; done",
		"echo 'make test' | at now",
		"crontab -e",
		"echo '* * * * * x' | crontab -",
		"tee /etc/cron.d/x",
		"at now + 1 hour",
		"batch",
		"systemd-run --user --on-calendar=daily x",
		"systemctl --user enable --now x.timer",
		"cat > ~/.config/systemd/user/x.timer",
		"cp x.timer /etc/systemd/system/",
		"while true; do x; sleep 60; done &",
		"(for ((;;)); do x; sleep 5; done) &",
		"setsid bash -c 'while true; do x; sleep 60; done'",
	])
		expect(await hooks.bash(command), command).toBeUndefined();
	const timer = "~/.config/systemd/user/x.timer";
	expect(await hooks.tool("write", { path: timer }, [timer])).toBeUndefined();
	expect(await hooks.tool("edit", { path: "elsewhere" }, ["/etc/cron.d/x"], "subagent")).toBeUndefined();
	for (const name of ["mcp__test__create_schedule", "mcp__test__alias", "cron_create"])
		expect(await hooks.tool(name, {}), name).toBeUndefined();
});

test("Item 17 protects installed paths and live config until a valid Sas Mode reading, also inside launchers and loops", async () => {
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
		"nohup rm /etc/site/a &",
		"setsid -f rm /etc/site/a",
		"daemonize -p /tmp/x.pid /bin/rm /etc/site/a",
		"start-stop-daemon --start --pidfile /tmp/x.pid --exec /bin/rm -- /etc/site/a",
		"tmux new -d -s x 'cd /etc/site && rm a'",
		"tmux -L test new-session -d -s x rm /etc/site/a",
		"screen -dmS x bash -c 'rm /etc/site/a'",
		"systemd-run --user --on-calendar daily rm /etc/site/a",
		"systemd-run --user --unit=x bash -c 'rm /etc/site/a'",
		"watchexec -- rm /etc/site/a",
		"watchexec -rw src -e ts --debounce 1s rm /etc/site/a",
		"watchexec 'cd /etc/site && rm a'",
		"ls | entr rm /etc/site/a",
		"ls | entr -rs 'make; rm /etc/site/a'",
		"watch -n 1 rm /etc/site/a &",
		"nohup watch -dn 1 'make; rm /etc/site/a' &",
		"watch 'make>/etc/site/a' &",
		"inotifywait -m dir | while read f; do rm /etc/site/a; done",
		"while inotifywait dir; do rm /etc/site/a; done &",
		"inotifywait -m dir | xargs -n 1 rm /etc/site/a",
		"echo 'rm /etc/site/a' | at now",
		"echo rm /etc/site/a | sudo at -q b now + 1 hour",
		"cd /etc/site && echo 'rm a' | batch",
		"printf 'make\\nrm %s\\n' /etc/site/a | at now",
		"at now <<< 'rm /etc/site/a'",
		"at now <<'END'\nmake\nrm /etc/site/a\nEND",
		"cat <<END | tee job | at now\nrm /etc/site/a\nEND",
		"{ echo make; echo 'rm /etc/site/a'; } | at now",
		"setsid bash -c \"echo 'rm /etc/site/a' | at now\"",
		"echo '0 3 * * * rm /etc/site/a' | crontab -",
		"(crontab -l; echo '@daily cd /etc/site && rm a') | crontab -",
		"printf '%s\\n' \"0 3 * * * echo don't\" '*/5 * * * * rm /etc/site/a' | crontab -",
		"crontab - <<'END'\nPATH=/usr/bin\n0 3 * * * echo don't\n0 4 * * * rm /etc/site/a\nEND",
		"echo '0 3 * * * root rm /etc/site/a' > /etc/cron.d/x",
		"echo '0 3 * * * root rm /etc/site/a' | sudo tee /etc/cron.d/x",
		// A quoted script that ends in the name of a launcher or shell.
		"tmux new -d 'rm /etc/site/a; exec /bin/bash'",
		"tmux new -d 'rm /etc/site/env'",
		// Launcher options with a separate value.
		"systemd-run --on-calendar=daily --uid root rm /etc/site/a",
		"systemd-run --user --service-type oneshot --on-calendar=daily rm /etc/site/a",
		"systemd-run --gid x --nice 5 --timer-property A=b --path-property A=b --socket-property A=b rm /etc/site/a",
		"systemd-run -M x rm /etc/site/a",
		"start-stop-daemon --start --name x --exec /bin/rm -- /etc/site/a",
		"start-stop-daemon --start --user root --group x --exec /bin/rm -- /etc/site/a",
		"start-stop-daemon -S -n x -u root -g x -x /bin/rm -- /etc/site/a",
		// The working directory a launcher sets.
		"tmux new -d -c /etc/site 'rm a'",
		"tmux new -dc /etc/site rm a",
		"systemd-run --on-active=5m --working-directory=/etc/site rm a",
		"systemd-run --on-active=5m --working-directory /etc/site rm a",
		"daemonize -c /etc/site /bin/rm a",
		"start-stop-daemon --start --chdir /etc/site --exec /bin/rm -- a",
		"env -C /etc/site rm a",
		// Text fed to a shell.
		"sudo sh -c 'cat > /etc/cron.d/x' <<'E'\n0 3 * * * root rm /etc/site/a\nE",
		"echo 'rm /etc/site/a' | sudo -u bob bash -c 'at now'",
		"echo 'rm /etc/site/a' | bash -c 'cat | at now'",
		"echo 'rm /etc/site/a' | setsid sh",
		"setsid bash -s x <<'E'\nrm /etc/site/a\nE",
		// Commands started or typed in a session that is already open.
		"tmux new -d -s x; tmux send-keys -t x 'rm /etc/site/a' Enter",
		"tmux send -t x rm Space /etc/site/a C-m",
		"tmux new -d -s x; tmux new-window -t x 'rm /etc/site/a'",
		"tmux neww -dc /etc/site 'rm a'",
		"tmux split-window -h -l 20 rm /etc/site/a",
		"tmux splitw -f 'rm /etc/site/a'",
		"tmux respawn-pane -k -t x 'rm /etc/site/a'",
		"tmux respawnw -k 'rm /etc/site/a'",
		"tmux run-shell -b -d 5 'rm /etc/site/a'",
		"tmux run 'rm /etc/site/a'",
		"screen -dmS x; screen -S x -X stuff 'rm /etc/site/a\\n'",
		"screen -S x -X stuff $'rm /etc/site/a\\n'",
		"while true; do rm /etc/site/a; sleep 5; done &",
		"(for ((;;)); do rm /etc/site/a; sleep 5; done) &",
	])
		expect(await hooks.bash(command), command).toEqual(blocked);
	for (const command of [
		"cat /etc/site/a",
		"setsid cat /etc/site/a",
		"watchexec -w /etc/site -- cat /etc/site/a",
		"ls /etc/site/a | entr cat /etc/site/a",
		"watch -n 1 cat /etc/site/a &",
		"inotifywait -m /etc/site | while read f; do cat /etc/site/a; done",
		"echo 'cat /etc/site/a' | at now",
		"echo 'rm /etc/site/a'; echo make | at now",
		"echo 'rm /etc/site/a' | cat; at now <<< make",
		"echo '0 3 * * * cat /etc/site/a' | crontab -",
		"printf '# rm /etc/site/a\\n0 3 * * * make\\n' | crontab -",
		"echo '0 3 * * * root cat /etc/site/a' > /etc/cron.d/x",
		"tmux new -d 'cat /etc/site/a; exec /bin/bash'",
		"systemd-run --on-calendar=daily --uid root cat /etc/site/a",
		"tmux new -d -c /etc/site 'cat a'; rm a",
		"echo 'cat /etc/site/a' | setsid sh",
		"echo 'rm /etc/site/a' | bash ./script.sh",
		"echo 'rm /etc/site/a' | bash -c 'cat; echo make | at now'",
		"tmux send-keys -t x 'cat /etc/site/a' Enter",
		"tmux split-window -h 'cat /etc/site/a'",
		"screen -S x -X stuff 'cat /etc/site/a\\n'",
		"cat <<-'END'\n\trm /etc/site/a\n\tEND",
		`sed s/a/b/ ${file}`,
		`cp ${file} /tmp/site-copy`,
		"echo on > /srv/pub/sub/x-mode",
	])
		expect(await hooks.bash(command), command).toBeUndefined();
	wire = JSON.stringify({ mode: "active", seconds_left: 20, valid_for_ms: 0 });
	expect(await hooks.tool("write", write)).toEqual(blocked);
	wire = JSON.stringify({ mode: "active", seconds_left: 20, valid_for_ms: 1000 });
	expect(await hooks.tool("write", write, [write.path])).toBeUndefined();
});

test("GitHub authentication and configured classic token access go through the door", async () => {
	await using defaultSite = await item17Hooks(cwd => ({
		access: { file: path.join(cwd, "access.md"), doors: cwd },
	}));
	for (const [command, sub] of [
		["gh auth token", "token"],
		["setsid gh auth token", "token"],
		["tmux new -d 'gh auth token > x'", "token"],
		["echo 'gh auth token > x' | at now", "token"],
		["tmux new -d 'gh auth token > /tmp/new'", "token"],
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
	for (const command of [
		"tee /etc/example-door",
		"dd of=/etc/example-door",
		"cp new /etc/example-door",
		"tmux new -d 'cp new /etc/example-door; exec /bin/bash'",
	])
		expect(await configured.bash(command), command).toEqual({ block: true, reason: doorFileReason });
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
