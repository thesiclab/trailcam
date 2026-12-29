import { isAbsolute } from "node:path";
import { isRecord } from "@thesiclab/trailcam-utils";
import { register } from "../../config/registry";
import type { Settings } from "../../config/settings";
import { trustedDirectory } from "../essence/trusted-path";

export const cfgProjectManagerEnabled = register({ id: "projectManager.enabled", type: "boolean", default: false });
export const cfgProjectManagerWorkBoard = register({ id: "projectManager.workBoard", type: "boolean", default: false });

/** A project, config overlay, model tool, and feeder cannot opt a profile in. */
export function projectManagerProfile(settings: Pick<Settings, "getAgentDir" | "getPersistedGlobalSettings">) {
	const config = settings.getPersistedGlobalSettings()?.projectManager;
	if (!isRecord(config) || config.enabled !== true) return undefined;
	const dir = settings.getAgentDir();
	if (!isAbsolute(dir) || !trustedDirectory(dir)) return undefined;
	return { dir, workBoard: config.workBoard === true };
}
