import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@thesiclab/trailcam-utils";
import { accessMap, askRules, hookRules } from "../../../../extensions/item17/access";
import type { Sas } from "../../../../extensions/item17/sas";

const fixtures = path.join(import.meta.dir, "fixtures/access");
const rules = hookRules(fs.readFileSync(path.join(fixtures, "hook-rules.json"), "utf8"));
// 2026-12-12 12:40 local time; the window and Sas Mode are set per test.
const now = new Date(2026, 11, 12, 12, 40, 0).getTime();
const sec = (ms: number) => Math.floor(ms / 1000);

/** A site over the fixtures with its own window, lock up and tier list copies, and a recorder for the notices. */
function setup(temp: TempDir) {
	const dir = temp.path();
	fs.copyFileSync(path.join(fixtures, "tiers.json"), path.join(dir, "tiers.json"));
	const site = {
		file: path.join(dir, "agent", "access.md"),
		tiers: path.join(dir, "tiers.json"),
		window: path.join(dir, "window.json"),
		lockup: path.join(dir, "lockup.json"),
		doors: path.join(fixtures, "doors"),
		keep: path.join(fixtures, "keep.json"),
		doorTool: "/usr/local/lib/trailcam-fw/tools/item17-door",
	};
	const state: { sas: Sas } = { sas: { on: false } };
	const notices: string[] = [];
	const map = accessMap(
		site,
		async () => rules,
		async () => state.sas,
		line => notices.push(line),
		{ pollMs: 3_600_000, clock: () => now, sasRenewShortcut: "ctrl+alt+y" },
	);
	const read = () => fs.readFileSync(site.file, "utf8");
	const line = (needle: string) =>
		read()
			.split("\n")
			.find(l => l.includes(needle)) ?? "";
	return { site, state, notices, map, read, line };
}

test("out of Sas Mode with the window closed: the map answers deploy, router and agent questions", async () => {
	using temp = TempDir.createSync("item17-access-");
	const s = setup(temp);
	await s.map.refresh();
	s.map.stop();

	expect(s.notices).toHaveLength(1);
	expect(s.notices[0]).toStartWith(`Access map: ${s.site.file}. Now: Sas Mode is OFF; the approval window is closed;`);
	expect(s.notices[0]).toContain("doors: cloudflare, mailroom, open-webui, router; 3 vault items");

	// Can you deploy the site? Not now: the window is closed.
	expect(s.line("`wrangler-deploy`")).toContain("Window, needs the approval window (closed)");
	// Can you read the router? Yes, through the router door, as udm-route; changing a setting needs the window.
	expect(s.line("`router-reads`")).toContain("Free, works now");
	expect(s.line("`router-admin-raw`")).toContain("needs the approval window (closed)");
	expect(s.read()).toContain("- Use: `mabus-udm GET /proxy/network/api/s/default/stat/health` (a read;");
	expect(s.read()).toContain(
		"- Access: admin, acts as udm-route (the probe of `GET /proxy/network/api/s/default/stat/health` at install, 2026-12-12).",
	);
	// Can you start an agent? Yes, now and in Sas Mode; scheduled tasks are what Sas Mode blocks.
	expect(s.line("`spawn-agent`")).toContain("Free, works now");
	expect(s.read()).toContain("- Still works in Sas Mode: starting agents (Agent, Task)");
	expect(s.read()).toContain(
		"- Does not work in Sas Mode: scheduled tasks (CronCreate). Why: a scheduled task would outlive the hour",
	);

	// Today's door facts, from the probes recorded at install and the door files.
	// An MCP door has no command: the session reaches it through its MCP tools; its access is as declared.
	const cf = s.read().split("[door:cloudflare]")[1].split("\n## ")[0];
	expect(cf).toContain(
		"- Access: read and write, acts as Dan's Cloudflare token, as declared, not probed (checked by the session on 2026-12-12).",
	);
	expect(cf).toContain(
		"- Use: no command of its own: the session reaches it through its MCP tools (gateway route cloudflare).",
	);
	expect(cf).toContain("- Also called by: jobs.");
	// A framework door file has no client: it is called through the shared door tool; its rows are objects.
	const ow = s.read().split("[door:open-webui]")[1].split("\n## ")[0];
	expect(ow).toContain("- Access: admin, acts as mabusthesic@proton.me");
	expect(ow).toContain("- Use: `/usr/local/lib/trailcam-fw/tools/item17-door open-webui GET /api/models`");
	expect(ow).toContain("- `open-webui-read` Read Open WebUI (admin API): Free, works now.");
	expect(ow).toContain(
		"- `open-webui-write` Change Open WebUI on zaphod (admin API): Window, needs the approval window",
	);
	// A door the session may not call: the map says who can.
	const mail = s.read().split("[door:mailroom]")[1].split("\n## ")[0];
	expect(mail).toContain("- Use: the session cannot call it; only jobs can (gateway route google-api).");
	// The UniFi write login is two values; the Open WebUI key is door-only.
	const udm = s.read().split("## Vault item udm-route [vault:udm-route]")[1];
	expect(udm).toContain("- Fields: username, password (2 values).");
	const owui = s.read().split("## Vault item open-webui-mabus [vault:open-webui-mabus]")[1];
	expect(owui).toContain("- Does not work: the session cannot read it; only its door uses it.");
	expect(s.line("`sas-on`")).toContain("Touch (fixed), needs a touch each time");
});

test("Sas Mode on, then the window open: the notice and the file change", async () => {
	using temp = TempDir.createSync("item17-access-");
	const s = setup(temp);
	await s.map.refresh();
	s.notices.length = 0;

	s.state.sas = { on: true, until: now + 3_600_000 };
	await s.map.check();
	expect(s.notices).toEqual([
		expect.stringContaining(
			`Access map changed (${s.site.file}): Sas Mode is ON (until 13:40). For the operator's authorized request`,
		),
	]);
	expect(s.read()).toContain("- Sas Mode is ON (until 13:40); renew with /sas renew (or ctrl+alt+y).");
	expect(s.read()).toContain("- Does not work now (Sas Mode is on): scheduled tasks (CronCreate)");
	expect(s.read()).toContain("- Adds now: root commands: item17-sas-root -- 'command', in the foreground");
	expect(s.line("`spawn-agent`")).toContain("works now");

	s.notices.length = 0;
	fs.writeFileSync(s.site.window, JSON.stringify({ opened: sec(now) - 60, not_after: sec(now) + 3600 }));
	await s.map.check();
	expect(s.notices).toEqual([`Access map changed (${s.site.file}): the approval window is open until 13:40.`]);
	expect(s.line("`wrangler-deploy`")).toContain("Window, works now (the window is open until 13:40)");

	// A lock up after the window opened closes it.
	s.notices.length = 0;
	fs.writeFileSync(s.site.lockup, JSON.stringify({ at: sec(now) - 10 }));
	s.state.sas = { on: false };
	await s.map.check();
	expect(s.notices).toEqual([`Access map changed (${s.site.file}): Sas Mode is OFF; the approval window is closed.`]);
	expect(s.line("`wrangler-deploy`")).toContain("needs the approval window (closed)");
	s.map.stop();
});

test("a failed door call shows the door's lines and adds nothing to the map", async () => {
	using temp = TempDir.createSync("item17-access-");
	const s = setup(temp);
	await s.map.refresh();
	const before = s.read();

	const pointer = s.map.failed(
		"bash",
		{ command: "mabus-udm PUT /proxy/network/api/s/default/rest/setting < args.json" },
		"router: the udm-route login needs a username and a password\n",
	);
	// The error text says udm-route, which is not a row, so the door's lines are shown.
	expect(pointer).toStartWith(`Access map, ${s.site.file} line `);
	expect(pointer).toContain("`router-admin-raw` Change any router setting (udm-route login)");
	// The shared door tool names the door after it: the pointer is to that door, not the first one.
	expect(
		s.map.failed("bash", { command: "item17-door open-webui POST /api/v1/models/create" }, "HTTP 423\n"),
	).toContain("[door:open-webui]");

	expect(s.read()).toBe(before);
	await s.map.refresh();
	s.map.stop();
	expect(s.read()).toBe(before);
});

test("lines stored by an older version are not shown, and their file is left alone", async () => {
	using temp = TempDir.createSync("item17-access-");
	const s = setup(temp);
	const stored = path.join(path.dirname(s.site.file), "access-learned.json");
	// The basis an older version checks before it draws a line under Sas Mode.
	const basis = createHash("sha256").update(JSON.stringify(rules)).digest("hex").slice(0, 16);
	const text = JSON.stringify({
		v: 1,
		lines: [{ thing: "sas", line: "an old finding", date: "2026-12-01", basis }],
	});
	fs.mkdirSync(path.dirname(stored), { recursive: true });
	fs.writeFileSync(stored, text);
	await s.map.refresh();
	s.map.stop();
	expect(s.read()).toContain("[sas]");
	expect(s.read()).not.toContain("an old finding");
	expect(fs.readFileSync(stored, "utf8")).toBe(text);
});

test("a row that changes tier is told and redrawn", async () => {
	using temp = TempDir.createSync("item17-access-");
	const s = setup(temp);
	await s.map.refresh();
	s.notices.length = 0;
	const tiers = JSON.parse(fs.readFileSync(s.site.tiers, "utf8"));
	tiers.rows.find((r: { id: string }) => r.id === "router-admin-raw").tier = "free";
	fs.writeFileSync(s.site.tiers, JSON.stringify(tiers));
	await s.map.check();
	s.map.stop();
	expect(s.notices).toEqual([`Access map changed (${s.site.file}): row router-admin-raw is free (was window).`]);
	expect(s.line("`router-admin-raw`")).toContain("Free, works now");
});

test("a refusal points at its row's line in access.md", async () => {
	using temp = TempDir.createSync("item17-access-");
	const s = setup(temp);
	await s.map.refresh();
	s.map.stop();
	const reason =
		"wrangler-deploy needs the approval window (closed). Ask the operator to open it (Ctrl+Alt+W or /window in Trailcam). Then make the call again.";
	const pointer = s.map.pointer(reason) ?? "";
	const n = Number(/ line (\d+): /.exec(pointer)?.[1]);
	expect(s.read().split("\n")[n - 1]).toStartWith("- `wrangler-deploy` Deploy a Cloudflare Worker (wrangler): Window");
	expect(pointer).toEndWith(
		"needs the approval window (closed): ask the operator to open it (Ctrl+Alt+W or /window), then call again.",
	);
	expect(s.map.pointer("Sas Mode: scheduled tasks are not allowed in this session.")).toContain("Sas Mode [sas]");
	// A refusal that names no row gets no pointer; a row id inside another word is not a match.
	expect(s.map.pointer("permission denied")).toBeUndefined();
	expect(s.map.pointer("xcf-reads-y")).toBeUndefined();
});

test("a hook that does not describe its rules, and missing sources, are said plainly", async () => {
	using temp = TempDir.createSync("item17-access-");
	const dir = temp.path();
	// An older hook answers --rules like any other call: a deny on empty input.
	const hook = path.join(dir, "old-hook");
	fs.writeFileSync(hook, '#!/bin/sh\necho \'{"hookSpecificOutput":{"permissionDecision":"deny"}}\'\n', {
		mode: 0o755,
	});
	expect(await askRules([hook])).toBeUndefined();
	const good = path.join(dir, "hook");
	fs.writeFileSync(good, `#!/bin/sh\n[ "$1" = --rules ] && cat '${path.join(fixtures, "hook-rules.json")}'\n`, {
		mode: 0o755,
	});
	expect(await askRules([good])).toEqual(rules);

	const notices: string[] = [];
	const site = { file: path.join(dir, "access.md"), tiers: path.join(dir, "missing.json") };
	const map = accessMap(
		site,
		() => askRules([hook]),
		async () => undefined,
		l => notices.push(l),
		{ pollMs: 3_600_000, clock: () => now },
	);
	await map.refresh();
	map.stop();
	const text = fs.readFileSync(site.file, "utf8");
	expect(text).toContain("- Sas Mode: unknown (no status).");
	expect(text).toContain(
		`- Not read: the tier list (${site.tiers}) is missing or unreadable, so this map leaves it out.`,
	);
	expect(text).toContain("- What Sas Mode allows and blocks: unknown (the session hook does not describe its rules).");
	expect(notices[0]).toContain(
		"Sas Mode unknown; whether the approval window is open is unknown; doors unknown; vault items unknown",
	);
});

test("Sas Mode read for the first time after an unknown start is told, even when off", async () => {
	using temp = TempDir.createSync("item17-access-");
	const s = setup(temp);
	const replies: (Sas | undefined)[] = [undefined, { on: false }];
	const notices: string[] = [];
	const map = accessMap(
		s.site,
		async () => rules,
		async () => replies.shift(),
		l => notices.push(l),
		{ pollMs: 3_600_000, clock: () => now },
	);
	await map.refresh();
	expect(notices[0]).toContain("Now: Sas Mode unknown;");
	await map.check();
	map.stop();
	expect(notices[1]).toBe(`Access map changed (${s.site.file}): Sas Mode is OFF.`);
	expect(fs.readFileSync(s.site.file, "utf8")).toContain("- Sas Mode is OFF.");
});

test("a window or door file that cannot be read is unknown, never closed or removed", async () => {
	using temp = TempDir.createSync("item17-access-");
	const s = setup(temp);
	const doors = path.join(temp.path(), "doors");
	const door = path.join(doors, "example.json");
	const good = JSON.stringify({ v: 2, door: "example", service: "Example", rows: [] });
	fs.mkdirSync(doors);
	fs.writeFileSync(door, good);
	const site = { ...s.site, doors };
	const notices: string[] = [];
	const map = accessMap(
		site,
		async () => rules,
		async () => s.state.sas,
		l => notices.push(l),
		{ pollMs: 3_600_000, clock: () => now },
	);
	await map.refresh();
	// No window file yet: it was never opened.
	expect(notices[0]).toContain("the approval window is closed; doors: example;");
	fs.writeFileSync(door, "{");
	fs.writeFileSync(site.window, "{");
	await map.check();
	expect(notices[1]).toContain("whether the approval window is open is unknown");
	expect(notices[1]).toContain(`not read: the door file ${door}, the approval window (${site.window})`);
	expect(notices[1]).not.toMatch(/door example removed|window is closed/);
	expect(s.line("`wrangler-deploy`")).toContain("whether it is open now is unknown");
	fs.writeFileSync(door, good);
	fs.rmSync(site.window);
	await map.check();
	map.stop();
	expect(notices[2]).toContain("door example can be read");
});
