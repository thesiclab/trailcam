import { isRecord } from "@oh-my-pi/pi-utils";
import { executablePolicy } from "../../extensibility/executable-policy";
import type { ExtensionFactory } from "../../extensibility/extensions/types";
import { createClaudeHookExtension } from "../hooks/runner";
import { hookScripts, ownersForLaunch } from "../essence/learning-owners";
import { hookToken } from "./mappings";
import { activeScopes, digest, sourceJson } from "./store";

export async function importedHooks(
	cwd: string,
	agentDir: string,
	launch: NodeJS.ProcessEnv,
	warn: (s: string) => void,
): Promise<ExtensionFactory[]> {
	const scopes = await activeScopes(cwd, agentDir);
	const result: ExtensionFactory[] = [];
	if (!executablePolicy || scopes.some(([, s]) => s.disableHooks)) return result;
	const env = { ...launch };
	const owners = ownersForLaunch(launch);
	for (const [level, s] of scopes) {
		const events: Record<string, unknown[]> = {};
		const enabled = new WeakMap<object, () => boolean>();
		for (const src of s.hooks) {
			if (!executablePolicy.allows(src.file, cwd, level === "project")) continue;
			const d = await sourceJson(src.file);
			if (!d || d.disableAllHooks === true) continue;
			for (const [name, from, directoryHash] of src.env) {
				const inherited = launch[from];
				if (typeof inherited === "string") env[name] = inherited;
				else if (directoryHash) {
					const value = isRecord(d.env) && d.env[name];
					if (typeof value === "string" && digest(value) === directoryHash) env[name] = value;
					else warn(`Changed directory binding ${name} in ${src.file}; re-sync the import.`);
				}
			}
			for (const ref of src.hooks) {
				const groups = isRecord(d.hooks) && d.hooks[ref.event];
				const g = Array.isArray(groups) ? groups[ref.group] : undefined;
				const h = isRecord(g) && Array.isArray(g.hooks) ? g.hooks[ref.index] : undefined;
				if (!isRecord(g) || !isRecord(h) || hookToken(g.matcher, h) !== ref.hash) {
					warn(`Changed ${ref.event} hook in ${src.file}; re-sync the import.`);
					continue;
				}
				const token = owners.declare(
					ref.event,
					JSON.stringify([src.file, ref.event, ref.group, ref.index, ref.hash]),
					`${src.file} • ${String(h.command)}`,
					hookScripts(String(h.command)),
				);
				if (token) enabled.set(h, () => owners.compatibility(token));
				(events[ref.event] ??= []).push({ matcher: g.matcher, hooks: [h] });
			}
		}
		const factory = createClaudeHookExtension(
			events,
			{ ...env },
			{ project: level === "project" ? cwd : undefined, enabled },
		);
		if (factory) result.push(factory);
	}
	return result;
}
