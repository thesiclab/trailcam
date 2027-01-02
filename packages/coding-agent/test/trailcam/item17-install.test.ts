import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkItem17Host, item17StartupWarning, runItem17Install } from "../../src/trailcam/item17-install";

let home: string;
let env: NodeJS.ProcessEnv;
let log: string;
let cli: string;
let prompt: string;
let output: string[];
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
	output = [];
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
case "$XDG_CONFIG_HOME" in /*) config="$XDG_CONFIG_HOME";; *) config="$HOME/.config";; esac
/bin/mkdir -p "$config/item17/clients"
echo '{"schema":1,"client":"trailcam"}' > "$config/item17/clients/trailcam.json"
`,
		{ mode: 0o700 },
	);
}

function placeLegacyCli() {
	const bin = join(home, "legacy-bin");
	mkdirSync(bin);
	writeFileSync(
		join(bin, "item17"),
		`#!/bin/sh
[ "$*" = 'status --json' ] || exit 92
echo legacy-status >> "$ITEM17_TEST_LOG"
exit 2
`,
		{ mode: 0o700 },
	);
	env.PATH = bin;
}

function run(accepted: boolean, automatic = true, interactive = true) {
	return runItem17Install({
		automatic,
		interactive,
		home,
		env,
		supportsItem17: () => true,
		report: text => output.push(text),
		ask: text => {
			prompt += text;
			return accepted;
		},
		installCli: () => {
			bootstraps++;
			fakeCore(true);
			appendFileSync(log, "full-install\n");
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
	expect(output).toHaveLength(1);
	expect(output[0]).toContain("keys out of the agent's hands");
	expect(output[0]).toContain("requires approval for restricted actions");
	expect(output[0]).toContain("x86-64 Linux with systemd only");
	// The client is now set up; a second launch does not rerun setup.
	expect(run(false)).toBe(0);
	expect(calls()).toEqual(["status", "client-only"]);
});

/** The fake CLI the way a release installs it: ~/.local/bin/item17 links into the folder of its version. */
function fakeRelease(version: string) {
	fakeCore(true);
	const released = join(home, `.local/lib/item17/v${version}/framework/tools/item17`);
	mkdirSync(dirname(released), { recursive: true });
	renameSync(cli, released);
	symlinkSync(released, cli);
}

test("an installed release older than the pinned one is updated by the pinned installer", () => {
	fakeRelease("0.0.1");
	const result = runItem17Install({
		automatic: false,
		interactive: true,
		home,
		env,
		supportsItem17: () => true,
		report: text => output.push(text),
		ask: () => {
			throw new Error("an installed host is not asked again");
		},
		installCli: () => {
			bootstraps++;
			return 0;
		},
	});
	expect(result).toBe(0);
	expect(bootstraps).toBe(1);
	expect(calls()).toEqual(["status"]);
});

test("the first-launch offer only connects the client of an older release", () => {
	fakeRelease("0.0.1");
	expect(run(false)).toBe(0);
	expect(bootstraps).toBe(0);
	expect(calls()).toEqual(["status", "client-only"]);
});

test("an installed release newer than the pinned one is never replaced", () => {
	fakeRelease("999.0.0");
	expect(run(false, false)).toBe(0);
	expect(bootstraps).toBe(0);
	expect(calls()).toEqual(["status", "client-only"]);
});

test("accepting on a host without a CLI bootstraps and hands off full setup", () => {
	expect(run(true)).toBe(0);
	expect(prompt).toContain("x86-64 Linux with systemd only");
	expect(bootstraps).toBe(1);
	expect(calls()).toEqual(["full-install"]);
});

test("a downloaded bootstrap with the wrong checksum is never executed", () => {
	const bin = join(home, "fake-bin");
	mkdirSync(bin);
	env.PATH = bin;
	writeFileSync(
		join(bin, "curl"),
		`#!/bin/sh
for output do :; done
printf '%s\\n' 'echo executed >> "$ITEM17_TEST_LOG"' > "$output"
`,
		{ mode: 0o700 },
	);
	expect(
		runItem17Install({
			automatic: true,
			interactive: true,
			home,
			env,
			supportsItem17: () => true,
			ask: () => true,
			report: text => output.push(text),
		}),
	).toBe(1);
	expect(output[0]).toContain("Bootstrap checksum mismatch");
	expect(calls()).not.toContain("executed");
});

test("an old item17 on PATH falls back to a compatible user-local CLI", () => {
	placeLegacyCli();
	fakeCore(true);
	expect(run(false)).toBe(0);
	expect(calls()).toEqual(["legacy-status", "status", "client-only"]);
	expect(bootstraps).toBe(0);
});

test("an old item17 on PATH does not prevent offering the bootstrap", () => {
	placeLegacyCli();
	expect(run(true)).toBe(0);
	expect(prompt).toContain("Install Item 17? [y/N]");
	expect(bootstraps).toBe(1);
	expect(calls()).toEqual(["legacy-status", "full-install"]);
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

test("relative XDG directories are ignored for both client detection and warnings", () => {
	env.XDG_CONFIG_HOME = "custom-config";
	env.XDG_STATE_HOME = "custom-state";
	fakeCore(true);
	expect(run(false)).toBe(0);
	const state = join(home, ".local/state/item17/unsecured-keys.json");
	mkdirSync(dirname(state), { recursive: true });
	writeFileSync(state, '{"schema":1,"state":"unsecured","count":1}');
	expect(item17StartupWarning(home, env)).toContain("Keys remain unsecured");
	expect(run(true)).toBe(0);
	expect(calls()).toEqual(["status", "client-only"]);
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

test("the background check reports the host without blocking, and an abort ends a command that hangs", async () => {
	const signal = new AbortController().signal;
	expect(await checkItem17Host(home, env, signal)).toBeUndefined();
	placeLegacyCli();
	expect(await checkItem17Host(home, env, signal)).toBe("unknown");
	fakeCore(true);
	expect(await checkItem17Host(home, env, signal)).toBe("installed");
	expect(calls()).toEqual(["legacy-status", "legacy-status", "status"]);

	writeFileSync(cli, '#!/bin/sh\necho started >> "$ITEM17_TEST_LOG"\nexec /bin/sleep 60\n', { mode: 0o700 });
	const stop = new AbortController();
	const check = checkItem17Host(home, env, stop.signal);
	// This loop only turns while the command runs in the background.
	while (calls().at(-1) !== "started") await Bun.sleep(5);
	stop.abort();
	expect(await check).toBe("unknown");
}, 4_000);
