import { expect, test, vi } from "bun:test";
import { CliUsageError, Command, formatCliText, run, setCliTextFormatter } from "../../utils/src/cli";
import { brandCliText } from "../src/trailcam/branding";

const brand = (text: string) => brandCliText(text, "trailcam");

test.each([
	["omp\n", "trailcam\n"],
	["Oh My Pi", "Trailcam CLI"],
	[
		"Run omp as an ACP (Agent Client Protocol) server over stdio",
		"Run trailcam as an ACP (Agent Client Protocol) server over stdio",
	],
	[
		"  Use `omp --profile <name> --alias <command>` to create a shell shortcut for a profile",
		"  Use `trailcam --profile <name> --alias <command>` to create a shell shortcut for a profile",
	],
	[
		"  omp agents unpack           - Export bundled subagents to ~/.omp/agent/agents (default)",
		"  trailcam agents unpack           - Export bundled subagents to ~/.omp/agent/agents (default)",
	],
	[
		"  omp agents unpack --project - Export bundled subagents to ./.omp/agents",
		"  trailcam agents unpack --project - Export bundled subagents to ./.omp/agents",
	],
	[
		"# Copy credentials to another machine over SSH\n  omp auth export | ssh host omp auth import -",
		"# Copy credentials to another machine over SSH\n  trailcam auth export | ssh host trailcam auth import -",
	],
	["omp skill version minor && omp skill list", "trailcam skill version minor && trailcam skill list"],
	[
		"Missing credential file. Usage: omp auth import <file|->",
		"Missing credential file. Usage: trailcam auth import <file|->",
	],
	[
		"Usage: omp install <path | npm-spec | name@marketplace> [...]",
		"Usage: trailcam install <path | npm-spec | name@marketplace> [...]",
	],
	["Usage: omp ssh remove <name> [--scope project|user]", "Usage: trailcam ssh remove <name> [--scope project|user]"],
	["Usage: omp skill <action> [...]", "Usage: trailcam skill <action> [...]"],
	[
		'`omp list` is not a top-level command. Use `omp plugin list` to list installed plugins, or run `omp launch list` if you meant to send "list" as a prompt.',
		'`trailcam list` is not a top-level command. Use `trailcam plugin list` to list installed plugins, or run `trailcam launch list` if you meant to send "list" as a prompt.',
	],
	["omp setup requires an interactive TTY.", "trailcam setup requires an interactive TTY."],
	["\x1b[1momp\x1b[0m", "\x1b[1mtrailcam\x1b[0m"],
])("brands authored text %s", (input, expected) => {
	expect(brand(input)).toBe(expected);
});

test.each([
	"OMP_PROFILE PI_PROFILE PI_CODING_AGENT_DIR OMP_APP_NAME",
	".omp ~/.omp/agent ./.omp/agents /opt/omp C:\\bin\\omp.exe ./omp omp/config.yml .omp-work",
	"@oh-my-pi/pi-coding-agent @scope/omp omp@1.2.3 omp-work --name=omp",
	"https://omp.sh/ https://github.com/can1357/oh-my-pi https://example.test/?x=y&omp omp://docs live.omp.sh",
	'Unexpected argument "omp"; cannot open "/opt/omp projects/session".',
])("preserves compatibility text %s", text => {
	expect(brand(text)).toBe(text);
});

test("CLI help and usage are branded without rewriting command data", async () => {
	class Example extends Command {
		static description = "Manage the omp auth-broker (credential vault)";
		static examples = ["omp example ~/.omp/agent"];
		async run() {
			if (this.argv[0] === "invalid") throw new CliUsageError("Usage: omp example <value>");
			process.stdout.write('{"output":"omp example"}\n');
		}
	}

	const savedFormatter = formatCliText;
	const savedExitCode = process.exitCode;
	const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
	const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
	setCliTextFormatter(brand);
	const commands = [{ name: "example", load: async () => Example }];
	const invoke = (...argv: string[]) => run({ bin: "trailcam", version: "1.0.0", argv, commands });
	try {
		await invoke("--help");
		expect(String(stdout.mock.lastCall?.[0])).toContain("Manage the trailcam auth-broker");
		await invoke("example", "--help");
		expect(String(stdout.mock.lastCall?.[0])).toContain("trailcam example ~/.omp/agent");
		await invoke("example", "invalid");
		expect(stderr.mock.calls.map(([line]) => String(line)).join("")).toContain("Usage: trailcam example <value>");
		expect(process.exitCode).toBe(1);
		await invoke("example");
		expect(stdout.mock.lastCall?.[0]).toBe('{"output":"omp example"}\n');
	} finally {
		stdout.mockRestore();
		stderr.mockRestore();
		setCliTextFormatter(savedFormatter);
		process.exitCode = savedExitCode ?? 0;
	}
});

test("renames the OMP product word but keeps OMP_ env names", () => {
	expect(brand("Import a Claude Code session into OMP")).toBe("Import a Claude Code session into Trailcam");
	expect(brand("set OMP_NATIVE_CARGO_PROFILE=ci")).toBe("set OMP_NATIVE_CARGO_PROFILE=ci");
});
