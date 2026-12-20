import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { item17StartupWarning, runItem17Install } from "../../src/trailcam/item17-install";

let home: string;
let env: NodeJS.ProcessEnv;
let log: string;
let cli: string;
let prompt: string;
let bootstraps: number;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "trailcam-item17-test-"));
	log = join(home, "calls");
	writeFileSync(log, "");
	cli = join(home, ".local/bin/item17");
	env = {
		HOME: home,
		PATH: join(home, "empty-path"),
		XDG_CONFIG_HOME: join(home, "custom-config"),
		XDG_STATE_HOME: join(home, "custom-state"),
		ITEM17_TEST_LOG: log,
	};
	prompt = "";
	bootstraps = 0;
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

function fakeCore(installed: boolean) {
	mkdirSync(dirname(cli), { recursive: true });
	writeFileSync(
		cli,
		`#!/bin/sh
set -eu
if [ "$*" = 'status --json' ]; then
  echo status >> "$ITEM17_TEST_LOG"
  echo '{"schema":1,"installed":${installed},"components":{"mint":${installed}},"unsecured_keys":{"schema":1,"state":"not_scanned","count":null}}'
  exit 0
fi
[ "$*" = 'install --client trailcam' ] || exit 92
${installed ? "echo client-only" : "echo full-install"} >> "$ITEM17_TEST_LOG"
/bin/mkdir -p "$XDG_CONFIG_HOME/item17/clients"
echo '{"schema":1,"client":"trailcam"}' > "$XDG_CONFIG_HOME/item17/clients/trailcam.json"
`,
		{ mode: 0o700 },
	);
}

function run(accepted: boolean, automatic = true, interactive = true) {
	return runItem17Install({
		automatic,
		interactive,
		home,
		env,
		supportsItem17: () => true,
		ask: text => {
			prompt += text;
			return accepted;
		},
		installCli: () => {
			bootstraps++;
			fakeCore(false);
			return 0;
		},
	});
}

function calls() {
	return readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
}

test("a preinstalled host only sets up the client", () => {
	fakeCore(true);
	expect(run(false)).toBe(0);
	expect(calls()).toEqual(["status", "client-only"]);
	expect(bootstraps).toBe(0);
	expect(prompt).toBe("");
	// The client is now set up; a second launch does not rerun setup.
	expect(run(false)).toBe(0);
	expect(calls()).toEqual(["status", "client-only"]);
});

test("accepting on a host without a CLI bootstraps and hands off full setup", () => {
	expect(run(true)).toBe(0);
	expect(prompt).toContain("Linux with systemd only");
	expect(bootstraps).toBe(1);
	expect(calls()).toEqual(["full-install"]);
});

test("declining does not install or nag, but the explicit command can still install later", () => {
	fakeCore(false);
	expect(run(false)).toBe(0);
	expect(calls()).toEqual(["status"]);
	expect(bootstraps).toBe(0);
	expect(item17StartupWarning(home, env)).toBeUndefined();
	prompt = "";
	expect(run(true)).toBe(0);
	expect(prompt).toBe("");
	expect(calls()).toEqual(["status"]);
	expect(run(true, false)).toBe(0);
	expect(calls()).toEqual(["status", "status", "full-install"]);
});

test("a noninteractive install does not prompt or set a decline", () => {
	expect(run(true, true, false)).toBe(0);
	expect(prompt).toBe("");
	expect(bootstraps).toBe(0);
	expect(run(true)).toBe(0);
	expect(bootstraps).toBe(1);
});

test("startup warns only for a connected client until Item 17 reports clear", () => {
	const state = join(env.XDG_STATE_HOME!, "item17/unsecured-keys.json");
	mkdirSync(dirname(state), { recursive: true });
	writeFileSync(state, '{"schema":1,"state":"unsecured","count":1}');
	expect(item17StartupWarning(home, env)).toBeUndefined();
	fakeCore(true);
	expect(run(false)).toBe(0);
	for (let start = 0; start < 2; start++) {
		expect(item17StartupWarning(home, env)).toContain("Keys remain unsecured. Run item17 secure");
	}
	writeFileSync(state, '{"schema":1,"state":"clear","count":0}');
	expect(item17StartupWarning(home, env)).toBeUndefined();
	rmSync(state);
	expect(item17StartupWarning(home, env)).toContain("Keys have not been checked");
});
