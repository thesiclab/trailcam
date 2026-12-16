import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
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
		3_600_000,
		() => now,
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
	expect(s.notices).toEqual([`Access map changed (${s.site.file}): Sas Mode is ON (until 13:40).`]);
	expect(s.read()).toContain("- Sas Mode is ON (until 13:40).");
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

test("a public renewal updates the map's expiry and advice without repeating its notice", async () => {
	using temp = TempDir.createSync("item17-access-");
	const s = setup(temp);
	const lengths = { min: 5, default: 60, max: 240 };
	s.state.sas = { on: true, until: now + 3_590_000, lengths };
	try {
		await s.map.refresh();
		s.notices.length = 0;
		s.state.sas = { on: true, until: now + 3_610_000, lengths };
		await s.map.check();
		await s.map.check();
		expect(s.notices).toEqual([`Access map changed (${s.site.file}): Sas Mode is ON (until 13:40).`]);
		expect(s.read()).toContain("- Sas Mode is ON (until 13:40); use /sas renew to extend.");
	} finally {
		s.map.stop();
	}
});

test("a failed door call adds a learned line, and a changed door drops it", async () => {
	using temp = TempDir.createSync("item17-access-");
	const s = setup(temp);
	await s.map.refresh();

	const pointer = s.map.failed(
		"bash",
		{ command: "mabus-udm PUT /proxy/network/api/s/default/rest/setting < args.json" },
		"router: the udm-route login needs a username and a password\n",
	);
	const router = s.read().split("[door:router]")[1].split("\n## ")[0];
	expect(router).toContain(
		"- learned 2026-12-12: `mabus-udm PUT /proxy/network/api/s/default/rest/setting < args.json` failed: router: the udm-route login needs a username and a password",
	);
	// The refusal names its row: the error text says udm-route, which is not a row; the door's lines are shown.
	expect(pointer).toStartWith(`Access map, ${s.site.file} line `);
	expect(pointer).toContain("`router-admin-raw` Change any router setting (udm-route login)");

	// The agent's own finding goes under a thing it names; an unknown thing is refused with the list.
	expect(s.map.learn("vault:udm-route", "pp-get --exec passes one value, so this login needs a door")).toBeUndefined();
	expect(s.read()).toContain("- learned 2026-12-12: pp-get --exec passes one value, so this login needs a door");
	expect(s.map.learn("door:nope", "x")).toStartWith("No door:nope in the access map. Things: sas, door:cloudflare,");

	// The router's write row changes tier: the router's learned line is dropped and the notice says so.
	const tiers = JSON.parse(fs.readFileSync(s.site.tiers, "utf8"));
	tiers.rows.find((r: { id: string }) => r.id === "router-admin-raw").tier = "free";
	fs.writeFileSync(s.site.tiers, JSON.stringify(tiers));
	s.notices.length = 0;
	await s.map.check();
	expect(s.notices).toHaveLength(1);
	expect(s.notices[0]).toContain("row router-admin-raw is free (was window)");
	expect(s.notices[0]).toContain(
		"learned line dropped (door:router changed): `mabus-udm PUT /proxy/network/api/s/default/rest/setting < args.json` failed",
	);
	expect(s.read()).not.toContain("learned 2026-12-12: `mabus-udm");
	// The shared door tool names the door after it: a call through it is learned under that door, not the first one.
	s.map.failed("bash", { command: "item17-door open-webui POST /api/v1/models/create" }, "HTTP 423\n");
	expect(s.read().split("[door:open-webui]")[1].split("\n## ")[0]).toContain(
		"- learned 2026-12-12: `item17-door open-webui POST /api/v1/models/create` failed: HTTP 423",
	);
	// A learned line about an unchanged thing stays.
	expect(s.read()).toContain("pp-get --exec passes one value");
	s.map.stop();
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
		3_600_000,
		() => now,
	);
	await map.refresh();
	map.stop();
	const text = fs.readFileSync(site.file, "utf8");
	expect(text).toContain("- Sas Mode: unknown (no status).");
	expect(text).toContain(
		`- Not read: the tier list (${site.tiers}) is missing or unreadable, so this map leaves it out.`,
	);
	expect(text).toContain("- What Sas Mode allows and blocks: unknown (the session hook does not describe its rules).");
	expect(notices[0]).toContain("Sas Mode unknown; the approval window is closed; no doors; 0 vault items");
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
		3_600_000,
		() => now,
	);
	await map.refresh();
	expect(notices[0]).toContain("Now: Sas Mode unknown;");
	await map.check();
	map.stop();
	expect(notices[1]).toBe(`Access map changed (${s.site.file}): Sas Mode is OFF.`);
	expect(fs.readFileSync(s.site.file, "utf8")).toContain("- Sas Mode is OFF.");
});
