import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getXdgAppName } from "@thesiclab/trailcam-utils/dirs";

export async function initXdg(): Promise<void> {
	if (process.platform !== "linux" && process.platform !== "darwin") {
		console.error("XDG directory setup is only supported on Linux and macOS.");
		process.exit(1);
	}

	const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local/share");
	const stateHome = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local/state");
	const cacheHome = process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache");

	const app = getXdgAppName();
	const dirs = [path.join(dataHome, app), path.join(stateHome, app), path.join(cacheHome, app)];

	for (const dir of dirs) {
		await fs.mkdir(dir, { recursive: true });
		console.log(`Created ${dir.replace(os.homedir(), "~")}`);
	}

	console.log("\nXDG directories initialized.");
	console.log("Ensure XDG_DATA_HOME, XDG_STATE_HOME, and XDG_CACHE_HOME");
	console.log(`are set in your shell profile for ${app} to use them.`);
}
