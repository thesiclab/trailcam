import { isRecord } from "@thesiclab/trailcam-utils";
import { YAML } from "bun";
import { readSwitch } from "./file";
import { currentHooks } from "./state";
import source from "./trailcam-hooks.yml" with { type: "text" };

interface ShippedHook {
	name: string;
	description: string;
	starts: "on" | "off";
	settings: Record<string, unknown>;
}

/** The hooks that ship with Trailcam, from trailcam-hooks.yml. */
export const shippedHooks: readonly ShippedHook[] = (YAML.parse(source) as { hooks: ShippedHook[] }).hooks;

/** A shipped hook's switch and settings: what the user set, else what it ships with. */
export function shippedHook(agentDir: string, name: string): { on: boolean; settings: Record<string, unknown> } {
	const hook = shippedHooks.find(shipped => shipped.name === name);
	if (!hook) throw new Error(`${name} is not in trailcam-hooks.yml`);
	const value = currentHooks(agentDir).file.trailcam[name];
	const { switch: own, ...settings } = isRecord(value) ? value : { switch: value };
	return { on: readSwitch(own) ?? hook.starts === "on", settings: { ...hook.settings, ...settings } };
}

export function shippedHookOn(agentDir: string, name: string): boolean {
	return shippedHook(agentDir, name).on;
}
