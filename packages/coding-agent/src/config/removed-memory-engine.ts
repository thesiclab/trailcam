import * as fs from "node:fs/promises";
import { getRemovedMemoryEngineNoticePath, isEnoent, logger } from "@thesiclab/trailcam-utils";
import type { Settings } from "./settings";

/** `memory.backend` values of engines Trailcam no longer has, by the name to show. A config may still hold one. */
const REMOVED_ENGINES = new Map([
	["hindsight", "Hindsight"],
	["local", "local"],
	["mnemopi", "Mnemopi"],
	["mnemosyne", "Mnemopi"],
	["sharpshooter", "Sharpshooter"],
]);

/** A startup notice, and how to record that a person saw it. */
export interface RemovedMemoryEngineNotice {
	message: string;
	/** Call only once a person could see the message: the notice is not returned again for these engines. */
	markShown(): Promise<void>;
}

/** Names of the removed engines that `settings` still selects or has settings for. */
function configuredEngines(settings: Settings): Set<string> {
	const names = new Set<string>();
	const selected = REMOVED_ENGINES.get(String(settings.unregisteredValue("memory.backend")));
	if (selected) names.add(selected);
	// `memories.*` belonged to the local engine.
	if (settings.unregisteredValue("memories") != null) names.add("local");
	if (settings.unregisteredValue("sharpshooter") != null) names.add("Sharpshooter");
	return names;
}

/**
 * The notice for a config that still names a removed memory engine or its settings, which now do nothing.
 * A marker file in the agent directory lists the engines whose notice was shown.
 */
export async function removedMemoryEngineNotice(settings: Settings): Promise<RemovedMemoryEngineNotice | undefined> {
	const engines = configuredEngines(settings);
	if (engines.size === 0) return undefined;
	const marker = getRemovedMemoryEngineNoticePath(settings.getAgentDir());
	try {
		for (const shown of (await Bun.file(marker).text()).split("\n")) engines.delete(shown);
	} catch (error) {
		if (!isEnoent(error)) return undefined;
	}
	if (engines.size === 0) return undefined;
	const names = [...engines];
	return {
		message: `Trailcam no longer has the ${names.join(" and ")} memory engine${names.length > 1 ? "s" : ""}. The saved data was left where it is. Trailcam's memory is Essence: type /essence.`,
		async markShown() {
			try {
				await fs.appendFile(marker, `${names.join("\n")}\n`);
			} catch (error) {
				logger.warn("Failed to record the removed memory engine notice", { error: String(error) });
			}
		},
	};
}
