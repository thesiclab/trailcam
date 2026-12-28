/**
 * A runnable mockup of the new Trailcam screen (#729), design A: Trailside.
 * Everything in it is made up: no model, no network, no sessions, no settings.
 */
import * as os from "node:os";
import * as path from "node:path";

if (!process.stdin.isTTY || !process.stdout.isTTY) {
	console.error("This mockup needs a terminal.");
	process.exit(1);
}
// Never touch the real Trailcam folder: point at one that does not exist, and keep no log.
process.env.PI_CONFIG_DIR = path.relative(os.homedir(), path.join(os.tmpdir(), `trailside-${process.pid}`));
const { setTransports } = await import("@oh-my-pi/pi-utils/logger");
setTransports({ console: false, file: false });
const { setTerminalOutputRedirectTarget } = await import("@oh-my-pi/pi-utils/terminal-output-guard");
setTerminalOutputRedirectTarget(os.devNull);

const { run } = await import("./screen");
await run();
process.exit(0);
