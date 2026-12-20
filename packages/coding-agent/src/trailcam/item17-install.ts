import {
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	readSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

const bootstrapRelease = "v0.3.0";
const bootstrapUrl = `https://github.com/thesiclab/item17/releases/download/${bootstrapRelease}/install-item17.sh`;
const blurb =
	"Item 17 keeps keys out of the agent's hands. It limits jobs to the access you grant and requires approval for restricted actions. It runs on Linux with systemd only.\n";

function paths(home: string, env: NodeJS.ProcessEnv) {
	const config = env.XDG_CONFIG_HOME || join(home, ".config");
	const state = env.XDG_STATE_HOME || join(home, ".local/state");
	return {
		client: join(config, "item17/clients/trailcam.json"),
		warning: join(state, "item17/unsecured-keys.json"),
		declined: join(state, "trailcam/item17-declined"),
		cli: join(home, ".local/bin/item17"),
	};
}

function readObject(path: string): Record<string, unknown> | undefined {
	try {
		const value: unknown = JSON.parse(readFileSync(path, "utf8"));
		return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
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
	return (
		process.platform === "linux" &&
		existsSync("/run/systemd/system") &&
		readFileSync("/proc/1/comm", "utf8").trim() === "systemd"
	);
}

function confirm(prompt: string): boolean | undefined {
	const tty = openSync("/dev/tty", "r+");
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

function inherited(argv: string[], env = process.env): number {
	return Bun.spawnSync(argv, { stdin: "inherit", stdout: "inherit", stderr: "inherit", cwd: "/", env }).exitCode;
}

function bootstrap(): number {
	const dir = mkdtempSync(join(tmpdir(), "trailcam-item17-"));
	try {
		const script = join(dir, "install-item17.sh");
		const downloaded = inherited([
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
		]);
		return downloaded === 0 ? inherited(["/bin/bash", script]) : downloaded;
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
	installCli?: typeof bootstrap;
	report?: (message: string) => void;
}

export function runItem17Install({
	automatic,
	home = homedir(),
	env = process.env,
	interactive = process.stdin.isTTY === true && process.stdout.isTTY === true,
	supportsItem17 = supported,
	ask = confirm,
	installCli = bootstrap,
	report = message => process.stderr.write(`${message}\n`),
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
		if (!supportsItem17()) return automatic ? 0 : fail("Requires Linux with systemd running as PID 1.");
		if (!interactive) return fail("Run trailcam item17 install from a terminal.");
		if (process.getuid?.() === 0) return automatic ? 0 : fail("Run as your normal user, not root.");
		let cli = Bun.which("item17", { PATH: env.PATH, cwd: "/" }) ?? Bun.which(local.cli);
		let hostPresent = false;
		if (cli) {
			const status = Bun.spawnSync([cli, "status", "--json"], {
				cwd: "/",
				stdin: "ignore",
				stdout: "pipe",
				stderr: "ignore",
				timeout: 5_000,
				env,
			});
			const state = status.exitCode === 0 ? JSON.parse(status.stdout.toString()) : undefined;
			if (state?.schema !== 1 || typeof state.installed !== "boolean" || !state.components) {
				return fail("Could not read status from item17. Check that the Item 17 CLI is up to date.");
			}
			// The core refuses incomplete installations; never offer to overwrite one.
			hostPresent = state.installed || Object.values(state.components).some(Boolean);
		}
		if (!hostPresent) {
			const accepted = ask(`${blurb}Install Item 17? [y/N] `);
			if (accepted === undefined) return automatic ? 0 : 3;
			if (!accepted) return decline();
		}
		if (!cli) {
			const code = installCli();
			if (code === 3) return decline();
			if (code !== 0) return fail("Bootstrap failed. To retry, run trailcam item17 install.");
			cli = Bun.which(local.cli);
			if (!cli) return fail(`Bootstrap did not install ${local.cli}.`);
		}
		// Core chooses the scope and, on fresh installs only, scans and offers migration.
		const code = inherited([cli, "install", "--client", "trailcam"], env);
		return code === 3 ? decline() : code;
	} catch {
		return fail("Setup could not finish. To retry, run trailcam item17 install.");
	}
}
