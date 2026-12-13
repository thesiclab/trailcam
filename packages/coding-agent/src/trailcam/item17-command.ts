import * as fs from "node:fs";
import launcher from "./item17-launch.py" with { type: "text" };
import release from "./item17-release.json";

const usage =
	"Usage: trailcam item17 prepare|install|sweep|uninstall\n  prepare    Verify release files without sudo.\n  install    Review and install the empty system credential pipe, then the secret sweep (now or later).\n  sweep      Find the keys your agent can read and decide, group by group: door, delete, redact, allowlist, skip.\n  uninstall  Review and remove this native installation.\n";

const doorUsage =
	"Usage: trailcam door add FILE | door remove NAME | door doctor\n       trailcam seal NAME --for HOST --test /READ/PATH [--header NAME]\n  door add     Build a door from its file: mint (seal the key) -> gate (tier rows) -> agentgateway (route, TEST).\n  door remove  Take a door away in reverse: route, tier rows, sealed key.\n  door doctor  Report any door missing a step.\n  seal         Seal a key for HOST as a generic door (reads free, writes need the window).\nseal protects keys; secrets add only hides them from transcripts.\n";

function runLauncher(args: string[]): number {
	try {
		return Bun.spawnSync(
			["/usr/bin/python3", "-ISB", "-c", `RELEASE = ${JSON.stringify(release)}\n${launcher}`, ...args],
			{
				cwd: "/",
				stdin: "inherit",
				stdout: "inherit",
				stderr: "inherit",
			},
		).exitCode;
	} catch (error) {
		console.error(
			"Cannot start the Item 17 installer (requires /usr/bin/python3):",
			error instanceof Error ? error.message : String(error),
		);
		return 1;
	}
}

/** `trailcam door ...` and `trailcam seal ...`: the installed Item 17 door pipeline, through sudo. */
export function runDoorCommand(args: string[]): number {
	const [command, action] = args;
	if (args.length === 2 && (action === "--help" || action === "-h")) {
		process.stdout.write(doorUsage);
		return 0;
	}
	if ((command !== "door" && command !== "seal") || args.length < 2) {
		process.stderr.write(doorUsage);
		return 2;
	}
	if (process.platform !== "linux" || process.arch !== "x64") {
		process.stderr.write("Item 17 requires Linux x64 with systemd.\n");
		return 1;
	}
	return runLauncher(args);
}

export function runItem17Command(args: string[]): number {
	const [action] = args;
	if (args.length === 1 && (action === "--help" || action === "-h")) {
		process.stdout.write(usage);
		return 0;
	}
	if (args.length !== 1 || !action || !["prepare", "install", "sweep", "uninstall"].includes(action)) {
		process.stderr.write(usage);
		return 2;
	}
	if (process.platform !== "linux" || process.arch !== "x64") {
		process.stderr.write("Item 17 requires Linux x64 with systemd. Your Trailcam installation is unchanged.\n");
		return 1;
	}
	return runLauncher([action]);
}

/** Until the installed Item 17's secret sweep has run once, every interactive start says so. */
export function item17SweepReminder(etc = "/etc/trailcam"): string | undefined {
	if (fs.existsSync(`${etc}/site.toml`) && !fs.existsSync(`${etc}/key-sweep.swept`)) {
		return "Item 17's secret sweep has not run yet: it finds the keys your agent can read. Run: trailcam item17 sweep";
	}
}
