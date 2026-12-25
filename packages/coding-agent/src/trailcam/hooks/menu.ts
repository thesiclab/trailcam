import { isRecord } from "@oh-my-pi/pi-utils";
import { formatAge } from "@oh-my-pi/pi-utils/format";
import { errorMessage } from "@oh-my-pi/pi-utils/type-guards";
import type { ExtensionAPI, ExtensionUIContext } from "../../extensibility/extensions/types";
import { displayPath } from "../trust-store";
import { editUserHooks, hooksFilePath, readSwitch, type UserHooksFile } from "./file";
import { shippedHook, shippedHooks } from "./shipped";
import { currentHooks, lastFired } from "./state";

interface Item {
	name: string;
	on: boolean;
	about: string[];
	settings: Record<string, unknown>;
	set(file: UserHooksFile, value: "on" | "off"): void;
}

const line = (text: string) => text.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim();

function listHooks(agentDir: string): { shipped: Item[]; own: Item[] } {
	return {
		shipped: shippedHooks.map(({ name, description }) => ({
			name,
			about: [description],
			...shippedHook(agentDir, name),
			set(file, value) {
				const current = file.trailcam[name];
				if (isRecord(current)) current.switch = value;
				else file.trailcam[name] = value;
			},
		})),
		own: currentHooks(agentDir).file.hooks.map(hook => ({
			name: hook.name,
			on: readSwitch(hook.switch) !== false,
			about: [
				...(hook.when ? [`When: ${hook.when}${hook.match ? `, matching ${hook.match}` : ""}`] : []),
				hook.run ? `Runs: ${hook.run}` : `File: ${hook.file}`,
				...(hook.timeout ? [`Timeout: ${hook.timeout} s`] : []),
				...(hook["if-it-fails"] ? [`If it fails: ${hook["if-it-fails"]}`] : []),
			],
			settings: hook.settings ?? {},
			set(file, value) {
				const saved = file.hooks.find(({ name }) => name === hook.name);
				if (!saved) throw new Error(`${hook.name} is no longer in hooks.yml`);
				saved.switch = value;
			},
		})),
	};
}

function fired(agentDir: string, name: string): string {
	const at = lastFired(agentDir, name);
	return at === undefined ? "never fired" : `last fired ${formatAge((Date.now() - at) / 1000) || "just now"}`;
}

async function menu(ui: ExtensionUIContext, agentDir: string): Promise<void> {
	const { shipped, own } = listHooks(agentDir);
	const items = [...shipped, ...own];
	const labels = items.map(
		(item, i) =>
			`${i + 1}. ${item.on ? "On" : "Off"} · ${line(item.name)}${i < shipped.length ? "" : " (yours)"} · ${fired(agentDir, item.name)}`,
	);
	const { problem } = currentHooks(agentDir);
	// Only the person at this terminal may switch a guard off.
	const local = { hostOnly: true };
	const choice = await ui.select(
		["Hooks", ...(problem ? [line(problem)] : []), `Settings and your own hooks: ${hooksFilePath(agentDir)}`].join(
			"\n",
		),
		[...labels, "Back"],
		local,
	);
	const item = items[labels.indexOf(choice ?? "")];
	if (!item) return;
	const toggle = item.on ? "Turn off" : "Turn on";
	const settings = Object.entries(item.settings);
	const decision = await ui.select(
		[
			`${line(item.name)}: ${item.on ? "on" : "off"}, ${fired(agentDir, item.name)}`,
			...item.about.map(line),
			...(settings.length
				? ["Settings:", ...settings.map(([key, value]) => `  ${line(key)}: ${line(JSON.stringify(value))}`)]
				: ["Settings: none"]),
		].join("\n"),
		[toggle, "Back"],
		local,
	);
	if (decision !== toggle) return;
	await editUserHooks(agentDir, file => item.set(file, item.on ? "off" : "on"));
	ui.notify(`${line(item.name)} is ${item.on ? "off" : "on"}.`, "info");
	if (own.length) {
		ui.notify(
			`hooks.yml changed, so your own hooks wait for approval: trailcam trust ${displayPath(hooksFilePath(agentDir))}`,
			"warning",
		);
	}
}

export function registerHooksMenu(pi: ExtensionAPI, agentDir: string): void {
	pi.registerCommand("hooks", {
		description: "List every hook, switch it on or off, and see when it last fired",
		icon: "trailcam",
		handler: async (_args, ctx) => {
			if (!ctx.hasUI || ctx.agent.kind !== "main") return;
			try {
				await menu(ctx.ui, agentDir);
			} catch (error) {
				ctx.ui.notify(`Hooks: ${errorMessage(error)}`, "error");
			}
		},
	});
}
