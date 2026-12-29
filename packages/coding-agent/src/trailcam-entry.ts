import { protectedBunOptions } from "@oh-my-pi/pi-utils/bun-options";
import { runItem17Command } from "./trailcam/item17-command";
import { enableTrailcam } from "./trailcam/policy";
import { runTrustCommand } from "./trailcam/trust-command";

// The npm bin's shebang protects the first launch. Protect ordinary Bun
// subprocess re-entry too, as the source launcher does.
if (process.env.PI_BUNDLED === "true" && Bun.isMainThread) {
	process.env.BUN_OPTIONS = protectedBunOptions(process.env.BUN_OPTIONS);
}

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
