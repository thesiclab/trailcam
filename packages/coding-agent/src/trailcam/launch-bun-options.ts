/**
 * Adds Trailcam's own `BUN_OPTIONS` to the value the user launched with. `trailcam-entry.ts` imports this
 * first: later imports load dotenv files into `process.env`.
 *
 * The npm bin's shebang protects the first launch. This protects ordinary Bun subprocess re-entry too, as
 * the source launcher does.
 */
import { protectedBunOptions } from "@oh-my-pi/pi-utils/bun-options";

if (process.env.PI_BUNDLED === "true" && Bun.isMainThread) {
	process.env.BUN_OPTIONS = protectedBunOptions(process.env.BUN_OPTIONS);
}
