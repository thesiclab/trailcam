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

/** A startup notice, and how to record that a person saw it. */
export interface RemovedMemoryEngineNotice {
	message: string;
	/** Call only once a person could see the message: the notice is not returned again for this engine. */
	markShown(): Promise<void>;
}

/**
 * The notice for a config that still selects a removed memory engine, which now reads as `off`.
 * A marker file in the agent directory lists the engines whose notice was shown.
 */
export async function removedMemoryEngineNotice(settings: Settings): Promise<RemovedMemoryEngineNotice | undefined> {
	const engine = REMOVED_ENGINES.get(String(settings.rawValue(cfgMemoryBackend)));
	if (!engine) return undefined;
	const marker = getRemovedMemoryEngineNoticePath(settings.getAgentDir());
	try {
		if ((await Bun.file(marker).text()).split("\n").includes(engine)) return undefined;
	} catch (error) {
		if (!isEnoent(error)) return undefined;
	}
	return {
		message: `Trailcam no longer has the ${engine} memory engine, so memory is off. Your ${engine} data was left where it is. To use another engine, open /settings and go to Memory.`,
		async markShown() {
			try {
				await fs.appendFile(marker, `${engine}\n`);
			} catch (error) {
				logger.warn("Failed to record the removed memory engine notice", { error: String(error) });
			}
		},
	};
}
