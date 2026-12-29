/**
 * Adds Trailcam's own `BUN_OPTIONS` to the value the user launched with. `trailcam-entry.ts` imports this
 * first: later imports load dotenv files into `process.env`.
 *
 * The npm bin's shebang protects the first launch. This protects ordinary Bun subprocess re-entry too, as
 * the source launcher does.
 */
import { protectedBunOptions } from "@thesiclab/trailcam-utils/bun-options";
import { readOsEnv } from "@thesiclab/trailcam-utils/unset-env";

/**
 * The value from the OS environment: Bun may have loaded dotenv files into `process.env` already. Where the
 * OS environment cannot be read (Windows, an unknown libc), `process.env` counts only when Bun was started
 * without dotenv files; otherwise the value is taken as not set.
 */
function launchValue(): string | undefined {
	const value = readOsEnv("BUN_OPTIONS");
	if (value !== undefined) return value ?? undefined;
	return process.execArgv.includes("--no-env-file") ? process.env.BUN_OPTIONS : undefined;
}

if (process.env.PI_BUNDLED === "true" && Bun.isMainThread) {
	process.env.BUN_OPTIONS = protectedBunOptions(launchValue());
}
