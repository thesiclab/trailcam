import * as os from "node:os";
import type * as LaunchArgs from "../cli/args";

const agentConfigPath = "/etc/trailcam/agent.json";
const agentLibexec = "/usr/local/libexec/trailcam";
const terminalStdio = { stdin: "inherit", stdout: "inherit", stderr: "inherit" } as const;
const nonSessionFlags: Record<string, true> = {
	"--license": true,
	"--smoke-test": true,
	"--mode": true,
	"--rpc": true,
	"--acp": true,
	"--acp-terminal-auth": true,
};

interface AgentLaunchContext {
	uid: number;
	username: string;
	stdinTty: boolean;
	stdoutTty: boolean;
	asMe?: string;
}

const humanCommands: Record<string, true> = { item17: true, door: true, seal: true, move: true };

function isInteractiveLaunch(argv: readonly string[]): boolean {
	// Commands that run as the human: `item17`, `door` and `seal` are dispatched by trailcam-entry.ts first,
	// and `move` remains a positional launch token until its subcommand lands.
	if (argv[0] !== "launch" || Object.hasOwn(humanCommands, argv[1] ?? "")) return false;
	const args = argv.slice(1);
	for (const arg of args) {
		if (arg === "--") break;
		const eq = arg.indexOf("=");
		if (Object.hasOwn(nonSessionFlags, eq === -1 ? arg : arg.slice(0, eq))) return false;
	}
	// The launch parser snapshots environment defaults, so load it after profile bootstrap.
	const { parseArgs }: typeof LaunchArgs = require("../cli/args");
	try {
		const parsed = parseArgs(args);
		return !parsed.print && !parsed.mode && !parsed.help && !parsed.version && !parsed.export;
	} catch {
		return false; // Let the regular command report the usage error.
	}
}

/** Decide whether a resolved CLI route should be replaced by the agent's terminal session. */
export function shouldLaunchAgent(config: unknown, argv: readonly string[], context: AgentLaunchContext): boolean {
	return (
		!!config &&
		typeof config === "object" &&
		"v" in config &&
		config.v === 1 &&
		"human" in config &&
		config.human === context.username &&
		context.uid > 0 &&
		context.stdinTty &&
		context.stdoutTty &&
		context.asMe !== "1" &&
		isInteractiveLaunch(argv)
	);
}

export async function launchAgentIfConfigured(argv: readonly string[]): Promise<number | undefined> {
	if (
		process.platform !== "linux" ||
		process.getuid?.() === 0 ||
		process.env.TRAILCAM_AS_ME === "1" ||
		process.stdin.isTTY !== true ||
		process.stdout.isTTY !== true ||
		argv[0] !== "launch"
	) {
		return;
	}
	let config: unknown;
	let user: os.UserInfo<string>;
	try {
		config = await Bun.file(agentConfigPath).json();
		user = os.userInfo({ encoding: "utf8" });
	} catch {
		return; // No usable agent configuration or local login.
	}
	if (!shouldLaunchAgent(config, argv, { ...user, stdinTty: true, stdoutTty: true })) return;
	try {
		const child = Bun.spawn(
			["/usr/bin/sudo", "-u", "agent", `${agentLibexec}/agent-session`, process.cwd()],
			terminalStdio,
		);
		const status = await child.exited;
		return status ?? 1;
	} catch (error) {
		process.stderr.write(`Could not start your agent: ${error instanceof Error ? error.message : String(error)}\n`);
		return 1;
	}
}

export function hasAgentProgram(): Promise<boolean> {
	return Bun.file(agentConfigPath).exists();
}

/** The helper prints the installed version; turn a failed install into a CLI error. */
export async function updateAgentProgram(version: string): Promise<void> {
	try {
		const child = Bun.spawn(["/usr/bin/sudo", "-u", "trailcam", `${agentLibexec}/update`, version], terminalStdio);
		const status = await child.exited;
		if (status !== 0) throw new Error(child.signalCode ?? `exit status ${status}`);
	} catch (error) {
		throw new Error(
			`Your agent's Trailcam was not updated: ${error instanceof Error ? error.message : String(error)}`,
			{
				cause: error,
			},
		);
	}
}
