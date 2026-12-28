/**
 * Imported first: points Trailcam's config folder at a throwaway one before another module reads it,
 * so the mockup never opens the real `~/.trailcam`. The folder goes away on exit.
 *
 * `PI_CONFIG_DIR` is relative to the home folder. Changing `HOME` here would do nothing: Bun reads
 * the home folder once, when the process starts.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const folder = fs.mkdtempSync(path.join(os.tmpdir(), "treeline-"));
process.env.PI_CONFIG_DIR = path.relative(os.homedir(), folder);
for (const name of [
	"PI_CODING_AGENT_DIR",
	"PI_PROFILE",
	"OMP_PROFILE",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
	"XDG_CACHE_HOME",
])
	delete process.env[name];
process.on("exit", () => fs.rmSync(folder, { recursive: true, force: true }));
