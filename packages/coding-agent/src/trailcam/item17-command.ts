import { resolve } from "node:path";
import { runItem17Install } from "./item17-install";
import launcher from "./item17-launch.py" with { type: "text" };
import release from "./item17-release.json";

const usage =
	"Usage: trailcam item17 install|uninstall\n" +
	"       trailcam item17 door add <file|template>\n" +
	"       trailcam item17 door remove <door>\n" +
	"       trailcam item17 job add <manifest>\n" +
	"       trailcam item17 wallet setup\n" +
	"       trailcam item17 connector setup https://<approval page> <name> [<page IPv4>]\n" +
	"       trailcam item17 connector check|remove\n";

export function runItem17Command(args: string[]): number {
	const [action, operation, value] = args;
	if (args.length === 1 && (action === "--help" || action === "-h")) {
		process.stdout.write(usage);
		return 0;
	}
	if (args.length === 1 && (action === "install" || action === "offer")) {
		return runItem17Install({ automatic: action === "offer" });
	}
	let command: string[];
	if (args.length === 1 && action === "uninstall") {
		command = [action];
	} else if (args.length === 2 && action === "wallet" && operation === "setup") {
		command = ["wallet-setup"];
	} else if (args.length === 3 && value && !value.startsWith("-") && action === "door" && operation === "remove") {
		command = ["door-remove", value];
	} else if (args.length === 3 && value && action === "door" && operation === "add") {
		command = ["door-add", resolve(value)];
	} else if (args.length === 3 && value && action === "job" && operation === "add") {
		command = ["job-add", resolve(value)];
	} else if (
		action === "connector" &&
		(operation === "setup"
			? args.length === 4 || args.length === 5
			: args.length === 2 && (operation === "check" || operation === "remove"))
	) {
		command = args;
	} else {
		process.stderr.write(usage);
		return 2;
	}
	// The connector is a Python program for the operator's own computer, which need not be x64.
	if (action === "connector" && process.platform !== "linux") {
		process.stderr.write("The YubiKey connector requires Linux with systemd. Nothing was changed.\n");
		return 1;
	}
	if (action !== "connector" && (process.platform !== "linux" || process.arch !== "x64")) {
		process.stderr.write("Item 17 requires Linux x64 with systemd. Your Trailcam installation is unchanged.\n");
		return 1;
	}
	try {
		return Bun.spawnSync(
			["/usr/bin/python3", "-ISB", "-c", `RELEASE = ${JSON.stringify(release)}\n${launcher}`, ...command],
			{
				cwd: "/",
				stdin: "inherit",
				stdout: "inherit",
				stderr: "inherit",
			},
		).exitCode;
	} catch (error) {
		console.error(
			"Cannot start the Item 17 administration command (requires /usr/bin/python3):",
			error instanceof Error ? error.message : String(error),
		);
		return 1;
	}
}
