import {
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	readSync,
	realpathSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { readLines } from "@thesiclab/trailcam-utils";

const pinnedVersion = "0.4.0";
const bootstrapUrl = `https://github.com/thesiclab/item17/releases/download/v${pinnedVersion}/install-item17.sh`;
const bootstrapSha256 = "488bc06903f6aeff66da9dc6af3df1e19430ef31a9a8210759d17127222a0093";
const blurb =
	"Item 17 keeps keys out of the agent's hands. It limits jobs to the access you grant and requires approval for restricted actions. It runs on x86-64 Linux with systemd only.";

function paths(home: string, env: NodeJS.ProcessEnv) {
	const config = env.XDG_CONFIG_HOME ?? "";
	const state = env.XDG_STATE_HOME ?? "";
	const configHome = isAbsolute(config) ? config : join(home, ".config");
	const stateHome = isAbsolute(state) ? state : join(home, ".local/state");
	return {
		client: join(configHome, "item17/clients/trailcam.json"),
		warning: join(stateHome, "item17/unsecured-keys.json"),
		declined: join(stateHome, "trailcam/item17-declined"),
		cli: join(home, ".local/bin/item17"),
	};
}

function readObject(path: string): Record<string, unknown> | undefined {
	try {
		const value: unknown = JSON.parse(readFileSync(path, "utf8"));
		return value && typeof value === "object" && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

function connected(path: string): boolean {
	const client = readObject(path);
	return client?.schema === 1 && client.client === "trailcam";
}

export function item17StartupWarning(home = homedir(), env = process.env): string | undefined {
	const { client, warning } = paths(home, env);
	if (!connected(client)) return;
	const state = readObject(warning);
	if (state?.schema === 1) {
		if (state.state === "clear" && state.count === 0) return;
		if (
			state.state === "unsecured" &&
			typeof state.count === "number" &&
			Number.isSafeInteger(state.count) &&
			state.count > 0
		) {
			return "Item 17: Keys remain unsecured. Run item17 secure to review and move them.";
		}
	}
	return "Item 17: Keys have not been checked. Run item17 scan or item17 secure.";
}

function supported(): boolean {
	// The pinned bootstrap installs only on x86-64.
	return (
		process.platform === "linux" &&
		process.arch === "x64" &&
		existsSync("/run/systemd/system") &&
		readFileSync("/proc/1/comm", "utf8").trim() === "systemd"
	);
}

function confirm(prompt: string): boolean | undefined {
	let tty: number;
	try {
		tty = openSync("/dev/tty", "r+");
	} catch {
		// No controlling terminal (a PTY without a session): treat as no answer.
		return undefined;
	}
	try {
		writeSync(tty, prompt);
		const byte = Buffer.alloc(1);
		let answer = "";
		while (readSync(tty, byte, 0, 1, null) === 1) {
			if (byte[0] === 10) return /^y(?:es)?$/i.test(answer.trim());
			answer += String.fromCharCode(byte[0]);
		}
		return undefined;
	} finally {
		closeSync(tty);
	}
}

export type HostState = "installed" | "incomplete" | "absent";

const statusOptions = {
	cwd: "/",
	stdin: "ignore",
	stdout: "pipe",
	stderr: "ignore",
	timeout: 5_000,
	killSignal: "SIGKILL",
} as const;

function hostState(json: string): HostState | undefined {
	const state = JSON.parse(json);
	if (state?.schema !== 1 || typeof state.installed !== "boolean" || !state.components) return undefined;
	if (state.installed) return "installed";
	return Object.values(state.components).some(Boolean) ? "incomplete" : "absent";
}

function readHostState(cli: string, env: NodeJS.ProcessEnv): HostState | undefined {
	try {
		const status = Bun.spawnSync([cli, "status", "--json"], { ...statusOptions, env });
		return status.exitCode === 0 ? hostState(status.stdout.toString()) : undefined;
	} catch {
		// Older commands may not support status --json at all.
		return undefined;
	}
}

function hostCommands(home: string, env: NodeJS.ProcessEnv): string[] {
	const found = [Bun.which("item17", { PATH: env.PATH ?? "", cwd: "/" }), Bun.which(paths(home, env).cli)];
	return [...new Set(found)].filter(cli => cli !== null);
}

/** Whether `cli` comes from a numbered release before the pinned one. The pinned installer then replaces it. */
function outdated(cli: string): boolean {
	const version = /\/item17\/v(\d+\.\d+\.\d+)\/framework\/tools\/item17$/.exec(realpathSync(cli))?.[1];
	return version !== undefined && Bun.semver.order(version, pinnedVersion) < 0;
}

/** The first `item17` that answers, on PATH or in ~/.local/bin, and the state of the host services it reports. */
export function findItem17Host(home: string, env: NodeJS.ProcessEnv): { cli: string; state: HostState } | undefined {
	for (const cli of hostCommands(home, env)) {
		const state = readHostState(cli, env);
		if (state) return { cli, state };
	}
	return undefined;
}

/** {@link findItem17Host} without blocking. An abort ends the command that runs. */
async function findItem17HostAsync(
	home: string,
	env: NodeJS.ProcessEnv,
	signal: AbortSignal,
): Promise<{ cli: string; state: HostState } | undefined> {
	for (const cli of hostCommands(home, env)) {
		if (signal.aborted) break;
		try {
			const status = Bun.spawn([cli, "status", "--json"], { ...statusOptions, env, signal });
			const json = status.stdout.text();
			// Something the command started can hold its output open, so read that only after a good exit.
			const state = (await status.exited) === 0 ? hostState(await json) : undefined;
			if (state) return { cli, state };
		} catch {
			// As above: an older or broken command gives no state.
		}
	}
	return undefined;
}

/** The state of the host services: "unknown" when no `item17` there is answers, nothing when there is none. */
export async function checkItem17Host(
	home: string,
	env: NodeJS.ProcessEnv,
	signal: AbortSignal,
): Promise<HostState | "unknown" | undefined> {
	const host = await findItem17HostAsync(home, env, signal);
	return host?.state ?? (hostCommands(home, env).length ? "unknown" : undefined);
}

function inherited(argv: string[], env = process.env): number {
	return Bun.spawnSync(argv, { stdin: "inherit", stdout: "inherit", stderr: "inherit", cwd: "/", env }).exitCode;
}

const download = (script: string): string[] => [
	"curl",
	"--disable",
	"--proto",
	"=https",
	"--proto-redir",
	"=https",
	"--max-time",
	"60",
	"-fsSL",
	bootstrapUrl,
	"-o",
	script,
];

const verified = (script: string): boolean =>
	new Bun.CryptoHasher("sha256").update(readFileSync(script)).digest("hex") === bootstrapSha256;

/**
 * Run setup for the panel in the chat: `item17 install --no-browser`, from the installed CLI or the pinned download.
 * `onLine` gets each line it prints; the result is its exit status. Its password prompt uses the terminal itself.
 */
export async function runItem17Steps(
	onLine: (line: string) => void,
	signal: AbortSignal,
	home = homedir(),
	env = process.env,
): Promise<number> {
	if (!supported()) throw new Error("Item 17 requires x86-64 Linux with systemd running as PID 1.");
	if (process.getuid?.() === 0) throw new Error("Run Trailcam as your normal user, not root, to set up Item 17.");
	const args = ["--client", "trailcam", "--no-browser"];
	const run = async (argv: string[]): Promise<number> => {
		const setup = Bun.spawn(argv, { cwd: "/", env, signal, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
		const decoder = new TextDecoder();
		for await (const line of readLines(setup.stdout)) onLine(decoder.decode(line).trimEnd());
		return setup.exited;
	};
	const host = await findItem17HostAsync(home, env, signal);
	if (host && !outdated(host.cli)) return run([host.cli, "install", ...args]);
	const dir = mkdtempSync(join(tmpdir(), "trailcam-item17-"));
	try {
		const script = join(dir, "install-item17.sh");
		const quiet = { cwd: "/", env, signal, stdin: "ignore", stdout: "ignore", stderr: "ignore" } as const;
		if ((await Bun.spawn(download(script), quiet).exited) !== 0)
			throw new Error("Could not download the Item 17 installer. Check your connection and try again.");
		if (!verified(script)) throw new Error("Bootstrap checksum mismatch; the download was not run.");
		return await run(["/bin/bash", script, ...args]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function bootstrap(env: NodeJS.ProcessEnv, report: (message: string) => void): number {
	const dir = mkdtempSync(join(tmpdir(), "trailcam-item17-"));
	try {
		const script = join(dir, "install-item17.sh");
		const downloaded = inherited(download(script), env);
		if (downloaded !== 0) return downloaded;
		if (!verified(script)) {
			report("Item 17: Bootstrap checksum mismatch; the download was not run.");
			return 1;
		}
		return inherited(["/bin/bash", script, "--client", "trailcam"], env);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

interface InstallOptions {
	automatic: boolean;
	home?: string;
	env?: NodeJS.ProcessEnv;
	interactive?: boolean;
	supportsItem17?: () => boolean;
	ask?: typeof confirm;
	installCli?: () => number;
	report?: (message: string) => void;
}

export function runItem17Install({
	automatic,
	home = homedir(),
	env = process.env,
	interactive = process.stdin.isTTY === true && process.stdout.isTTY === true,
	supportsItem17 = supported,
	ask = confirm,
	report = message => process.stderr.write(`${message}\n`),
	installCli = () => bootstrap(env, report),
}: InstallOptions): number {
	const local = paths(home, env);
	if (automatic && (!interactive || existsSync(local.declined) || connected(local.client))) return 0;
	const fail = (text: string) => {
		report(`Item 17: ${text}`);
		return 1;
	};
	const decline = () => {
		mkdirSync(dirname(local.declined), { recursive: true });
		writeFileSync(local.declined, "", { mode: 0o600 });
		return automatic ? 0 : 3;
	};
	try {
		if (!supportsItem17()) return automatic ? 0 : fail("Requires x86-64 Linux with systemd running as PID 1.");
		if (!interactive) return fail("Run trailcam item17 install from a terminal.");
		if (process.getuid?.() === 0) return automatic ? 0 : fail("Run as your normal user, not root.");
		const host = findItem17Host(home, env);
		// The core refuses incomplete installations; never offer to overwrite one.
		if (host && host.state !== "absent") {
			report(blurb);
		} else {
			const accepted = ask(`${blurb}\nInstall Item 17? [y/N] `);
			if (accepted === undefined) return automatic ? 0 : 3;
			if (!accepted) return decline();
		}
		// The first-launch offer only connects the client; an update needs the explicit command.
		const installed = host && (automatic || !outdated(host.cli));
		// Bootstrap runs setup itself before keeping the CLI. Do not run setup a second time.
		const code = installed ? inherited([host.cli, "install", "--client", "trailcam"], env) : installCli();
		if (code === 3) return decline();
		return code;
	} catch {
		return fail("Setup could not finish. To retry, run trailcam item17 install.");
	}
}
