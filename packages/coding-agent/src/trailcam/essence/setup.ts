import * as path from "node:path";
import type { ExtensionFactory } from "../../extensibility/extensions/types";
import { canonicalPath, launchHome } from "../trust-store";
import { createEssenceExtension } from "./index";
import { nativeEssenceExtension } from "./native";

/** Explicit legacy installations keep their original trust policy; no legacy fallback or installer. */
export function activateEssence(
	cwd: string,
	env: NodeJS.ProcessEnv,
	interactive: boolean,
	persistent: boolean,
): ExtensionFactory | undefined {
	if (env.TRAILCAM_NO_ESSENCE === "1") return;
	const legacySelected = persistent && (env.ESSENCE_DIR || env.ESSENCE_HOOKS_FILE);
	const extension = legacySelected
		? createEssenceExtension(cwd, env, launchHome)
		: nativeEssenceExtension(cwd, interactive, persistent);
	if (!extension) return;
	const legacy = canonicalPath(path.join(launchHome, ".trailcam/agent/extensions/essence-hooks.ts"));
	return legacy ? Object.assign(extension, { fallbackFor: legacy }) : extension;
}
