import * as fs from "node:fs";
import * as path from "node:path";
import { isRecord } from "@thesiclab/trailcam-utils";
import { expandTilde } from "@thesiclab/trailcam-utils/path";
import type { ExtensionAPI } from "../../extensibility/extensions/types";
import { AgentRegistry, type AgentRegistryApi } from "../../registry/agent-registry";
import { sanitizeAgentId } from "../../task/name-generator";
import { shippedHookOn } from "./shipped";
import { recordFired } from "./state";

const name = "spawn-guard";

/** Markdown files a task names that exist: the briefs an agent works from. */
function briefs(text: string, cwd: string): string[] {
	return [...text.matchAll(/(?<![\w.~/-])(?:~|\.{0,2})?\/?(?:[\w.-]+\/)*[\w.-]+\.md(?![\w/-])/g)].flatMap(([p]) => {
		const file = path.resolve(cwd, expandTilde(p));
		return fs.statSync(file, { throwIfNoEntry: false })?.isFile() ? [file] : [];
	});
}

/**
 * Blocks a `task` call that starts an agent on the name or brief file of one this agent started that is still
 * running, or that names one twice.
 */
export function spawnGuard(pi: ExtensionAPI, agentDir: string, agents?: Pick<AgentRegistryApi, "list">): void {
	/** The brief files each agent started here works from. */
	const working = new Map<string, Set<string>>();
	pi.on("tool_result", (event, ctx) => {
		if (event.toolName !== "task" || !isRecord(event.details) || !Array.isArray(event.details.progress)) return;
		for (const started of event.details.progress) {
			if (isRecord(started) && typeof started.id === "string" && typeof started.assignment === "string")
				working.set(started.id, new Set(briefs(started.assignment, ctx.cwd)));
		}
	});
	pi.on("tool_call", (event, ctx) => {
		if (event.toolName !== "task" || !shippedHookOn(agentDir, name)) return;
		const input = event.input as Record<string, unknown>;
		const context = typeof input.context === "string" ? input.context : "";
		const keys = (Array.isArray(input.tasks) ? input.tasks : [input]).flatMap(item => {
			if (!isRecord(item)) return [];
			const id = typeof item.name === "string" ? sanitizeAgentId(item.name)?.toLowerCase() : undefined;
			return [...new Set([...(id ? [id] : []), ...briefs(`${context}\n${JSON.stringify(item)}`, ctx.cwd)])];
		});
		const twice = keys.find((key, index) => keys.indexOf(key) !== index);
		let problem = twice && `${twice} (named by two new agents in one call)`;
		if (!problem) {
			const parent = ctx.agent.id;
			const running = (agents ?? AgentRegistry.global())
				.list()
				.filter(ref => ref.status === "running" && ref.kind === "sub" && (ref.parentId ?? parent) === parent);
			for (const key of keys) {
				// A second agent named Builder gets the ID Builder-2.
				const holder = running.find(
					({ id }) => id.split(".").pop()!.toLowerCase().replace(/-\d+$/, "") === key || working.get(id)?.has(key),
				);
				if (holder) {
					problem = `${key} (agent ${holder.id} is still running)`;
					break;
				}
			}
		}
		if (!problem) return;
		recordFired(agentDir, name);
		return {
			block: true,
			reason: `An agent is already working on this: ${problem}. Do not start another. Check on the running agent, or wait for it to finish.`,
		};
	});
}
