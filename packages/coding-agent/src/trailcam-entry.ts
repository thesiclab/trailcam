// First: it may start this process over.
import "./cli/direct-start";
// Before the rest: it reads the environment as launched.
import "./trailcam/launch-bun-options";
import { runItem17Command } from "./trailcam/item17-command";
import { enableTrailcam } from "./trailcam/policy";
import { runTrustCommand } from "./trailcam/trust-command";

if (Bun.isMainThread && process.argv[2] === "trust") {
	void runTrustCommand(process.argv.slice(3)).then(code => {
		process.exitCode = code;
	});
} else if (Bun.isMainThread && process.argv[2] === "item17") {
	process.exitCode = runItem17Command(process.argv.slice(3));
} else {
	enableTrailcam();
	// Keep the host entry synchronous for worker inbox setup, and do not load
	// the upstream CLI graph for local allowlist administration.
	require("./cli");
}
