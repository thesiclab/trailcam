import * as fs from "node:fs/promises";
import { getRemovedMemoryEngineNoticePath, isEnoent, logger } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import { cfgMemoryBackend } from "./settings";

/** `memory.backend` values of engines Trailcam no longer has, by the name to show. A config may still hold one. */
const REMOVED_ENGINES = new Map([
	["hindsight", "Hindsight"],
	["mnemopi", "Mnemopi"],
	["mnemosyne", "Mnemopi"],
]);

/**
 * The notice for a config that still selects a removed memory engine, which now reads as `off`.
 * Returned once per agent directory: a marker file remembers that the user was told.
 */
export async function takeRemovedMemoryEngineNotice(settings: Settings): Promise<string | undefined> {
	const engine = REMOVED_ENGINES.get(String(settings.rawValue(cfgMemoryBackend)));
	if (!engine) return undefined;
	const marker = getRemovedMemoryEngineNoticePath(settings.getAgentDir());
	try {
		await fs.access(marker);
		return undefined;
	} catch (error) {
		if (!isEnoent(error)) return undefined;
	}
	try {
		await Bun.write(marker, `${new Date().toISOString()}\n`);
	} catch (error) {
		logger.warn("Failed to record the removed memory engine notice", { error: String(error) });
	}
	return `Trailcam no longer has the ${engine} memory engine, so memory is off. Your ${engine} data was left where it is. To use another engine, open /settings and go to Memory.`;
}
