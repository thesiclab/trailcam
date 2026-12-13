import * as path from "node:path";
import { getBundledModelSlice } from "@oh-my-pi/pi-catalog/models";
import { isRecord } from "@oh-my-pi/pi-utils";
import { normalizeClaudeCodeToolName } from "../../tools/builtin-names";
import { type Decision, digest, type HookSource, type Scope } from "./store";

export const events: Record<string, string> = {
	SessionStart: "session_start/switch/compact",
	UserPromptSubmit: "input",
	PreToolUse: "tool_call",
	PostToolUse: "tool_result (success)",
	Stop: "agent_end",
	PreCompact: "session_before_compact",
	SessionEnd: "session_shutdown",
};
const commonTools = new Set(["Bash", "Read", "Edit", "Write", "Glob", "Grep", "WebSearch", "AskUserQuestion", "Agent"]);
const envName = /^[A-Za-z_][A-Za-z0-9_]*$/;
const envRef = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
export type Note = (detail: string) => void;
export function modelSelector(value: unknown): string | undefined {
	if (value === "sonnet" || value === "opus" || value === "haiku") return value;
	if (typeof value === "string" && getBundledModelSlice("anthropic").some(m => m.id === value))
		return `anthropic/${value}`;
}
function permissions(s: Scope, raw: unknown, note: Note, home: string, cwd: string): void {
	if (!isRecord(raw)) {
		note("SKIP invalid permissions");
		return;
	}
	for (const [action, rules] of Object.entries(raw)) {
		if (!Array.isArray(rules) || !["allow", "ask", "deny"].includes(action)) {
			note(`SKIP permissions.${action}: no equivalent`);
			continue;
		}
		const decision: Decision = action === "ask" ? "prompt" : action === "allow" ? "allow" : "deny";
		for (const [i, rule] of rules.entries()) {
			const label = `permissions.${action}[${i}]`;
			const match = typeof rule === "string" && /^([A-Za-z]+)(?:\((.*)\))?$/.exec(rule);
			if (!match || !commonTools.has(match[1])) {
				note(`SKIP ${label}: unknown tool or rule`);
				continue;
			}
			const tool = normalizeClaudeCodeToolName(match[1]);
			// Trailcam read also reads URLs/archives. A Claude Read grant must not grant that surface.
			if (decision === "allow" && !["Bash", "Glob", "Grep", "WebSearch", "AskUserQuestion"].includes(match[1])) {
				note(`SKIP ${label}: ${match[1]} grant would be broader in Trailcam`);
				continue;
			}
			if (match[2] !== undefined && !(match[1] === "Bash" && match[2] === "*")) {
				if (decision !== "allow" && !s.withhold.includes(tool)) s.withhold.push(tool);
				const literal = /^(~\/|\/\/|\.\/|\/)([\w./-]+?)(?:\/\*\*)?$/.exec(match[2]);
				if (
					action === "ask" &&
					literal &&
					!literal[2].split("/").includes("..") &&
					["Read", "Edit", "Write"].includes(match[1])
				) {
					const resolved =
						literal[1] === "~/"
							? path.resolve(home, literal[2])
							: literal[1] === "//"
								? path.resolve(path.parse(cwd).root, literal[2])
								: literal[2];
					if (!s.restricted.includes(resolved)) s.restricted.push(resolved);
					note(`${label} → tools.restrictedFolders ${resolved} (asks for every direct file operation)`);
				} else
					note(
						`SKIP ${label}: scoped ${match[1]} ${action}; a path prompt is not a deny or a command filter${decision === "allow" ? "" : "; suppress any imported blanket allow for this tool"}`,
					);
				continue;
			}
			if (s.approval[tool] !== "deny" && (decision !== "allow" || !s.approval[tool])) s.approval[tool] = decision;
			note(`${label} → tools.approval.${tool}: ${decision} (deny > prompt > allow)`);
		}
	}
}
export function hookToken(matcher: unknown, hook: unknown): string {
	return digest(JSON.stringify([matcher ?? "", hook]));
}
export function mapSettings(
	s: Scope,
	data: Record<string, unknown>,
	file: string,
	note: Note,
	home: string,
	cwd: string,
): void {
	const source: HookSource = { file, hooks: [], env: [] };
	for (const [key, value] of Object.entries(data)) {
		switch (key) {
			case "$schema":
				note("INFO schema metadata only");
				break;
			case "autoMemoryEnabled":
			case "autoMemoryDirectory":
				note(`${key} → memory index selection`);
				break;
			case "permissions":
				permissions(s, value, note, home, cwd);
				break;
			case "model": {
				const selector = modelSelector(value);
				if (selector) s.model = selector;
				else delete s.model;
				note(
					s.model
						? `model → modelRoles.default: ${s.model}`
						: "SKIP model: dynamic or unknown model; select it in /model",
				);
				break;
			}
			case "disableAllHooks":
				if (typeof value === "boolean") {
					s.disableHooks = value;
					note(`disableAllHooks → ${value}`);
				} else note("SKIP invalid disableAllHooks");
				break;
			case "statusLine":
				note("SKIP statusLine: Claude command input is not Trailcam's status-line API");
				break;
			case "env": {
				if (!isRecord(value)) {
					note("SKIP invalid env");
					break;
				}
				for (const [name, val] of Object.entries(value)) {
					if (!envName.test(name) || typeof val !== "string") {
						note("SKIP invalid environment entry");
						continue;
					}
					if (name.endsWith("_DIR") && path.isAbsolute(val)) {
						source.env.push([name, name, digest(val)]);
						note(
							`env.${name} → approved hook child directory from original settings (launch override wins; value not copied)`,
						);
						continue;
					}
					const from = envRef.exec(val)?.[1] ?? name;
					source.env.push([name, from]);
					note(
						`env.${name} → inherited launch variable ${from} for approved hooks; export it or use a keychain launcher. No literal or process-wide override`,
					);
				}
				break;
			}
			case "hooks": {
				if (!isRecord(value)) {
					note("SKIP invalid hooks");
					break;
				}
				for (const [event, groups] of Object.entries(value)) {
					if (!Object.hasOwn(events, event) || !Array.isArray(groups)) {
						note(`SKIP hooks.${event}: unsupported event or invalid groups`);
						continue;
					}
					for (const [group, g] of groups.entries()) {
						if (
							!isRecord(g) ||
							!Array.isArray(g.hooks) ||
							Object.keys(g).some(k => k !== "matcher" && k !== "hooks")
						) {
							note(`SKIP hooks.${event}[${group}]: invalid/unsupported group`);
							continue;
						}
						const pattern = g.matcher ?? "";
						try {
							if (
								typeof pattern !== "string" ||
								(["Stop", "UserPromptSubmit"].includes(event) && pattern && pattern !== "*")
							)
								throw new Error();
							if (pattern && pattern !== "*") new RegExp(pattern);
						} catch {
							note(`SKIP hooks.${event}[${group}]: unsupported matcher`);
							continue;
						}
						for (const [index, h] of g.hooks.entries()) {
							const label = `hooks.${event}[${group}].hooks[${index}]`;
							if (
								!isRecord(h) ||
								h.type !== "command" ||
								typeof h.command !== "string" ||
								!h.command.trim() ||
								Object.keys(h).some(
									k => !["type", "command", "timeout", "shell", "statusMessage", "onFailure"].includes(k),
								) ||
								(h.onFailure !== undefined && h.onFailure !== "continue" && h.onFailure !== "block") ||
								(h.shell && h.shell !== "bash") ||
								(h.timeout !== undefined && (typeof h.timeout !== "number" || h.timeout <= 0))
							) {
								note(`SKIP ${label}: only synchronous shell commands without handler conditions/options`);
								continue;
							}
							source.hooks.push({
								event,
								group,
								index,
								hash: hookToken(pattern, h),
							});
							note(
								`${label} → ${events[event]}, matcher ${JSON.stringify(pattern || "*")}${h.onFailure === "block" ? "; fails closed" : ""}; requires separate trust for ${file}`,
							);
							if (h.statusMessage !== undefined) note(`SKIP ${label}.statusMessage: no hook progress display`);
						}
					}
				}
				break;
			}
			default:
				note(`SKIP ${key}: no supported setting mapping`);
		}
	}
	if (source.env.length || source.hooks.length) s.hooks.push(source);
}
export function serverReason(value: unknown): string | undefined {
	if (
		!isRecord(value) ||
		Object.keys(value).some(k => !["type", "command", "args", "env", "url", "headers"].includes(k))
	)
		return "unsupported MCP options";
	if (!value.type || value.type === "stdio") {
		if (
			typeof value.command !== "string" ||
			!value.command ||
			value.url ||
			value.headers ||
			(value.args !== undefined && (!Array.isArray(value.args) || value.args.some(a => typeof a !== "string")))
		)
			return "invalid stdio server";
	} else if (
		!["http", "sse"].includes(String(value.type)) ||
		typeof value.url !== "string" ||
		!value.url ||
		value.command ||
		value.args ||
		value.env
	)
		return "unsupported MCP transport";
	for (const field of ["env", "headers"]) {
		const entries = value[field];
		if (entries === undefined) continue;
		if (
			!isRecord(entries) ||
			Object.values(entries).some(
				v => typeof v !== "string" || !/^(?:Bearer )?\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(v),
			)
		)
			return `use environment references in ${field}; literals are not imported`;
	}
}
export function serversAt(doc: Record<string, unknown>, cwd: string, local: boolean): Record<string, unknown> {
	const owner = local && isRecord(doc.projects) ? doc.projects[cwd] : local ? undefined : doc;
	return isRecord(owner) && isRecord(owner.mcpServers) ? owner.mcpServers : {};
}
