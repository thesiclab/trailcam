import * as path from "node:path";
import { getBundledModelSlice } from "@thesiclab/trailcam-catalog/models";
import { isRecord } from "@thesiclab/trailcam-utils";
import { normalizeClaudeCodeToolName } from "../../tools/builtin-names";
import { credentialPrefix } from "../guards";
import type { HookWhen, UserHook } from "../hooks/file";
import { type Decision, digest } from "./store";

const events: Record<string, HookWhen> = {
	SessionStart: "session-start",
	UserPromptSubmit: "message",
	PreToolUse: "before-tool",
	PostToolUse: "after-tool",
	Stop: "reply",
	PreCompact: "before-compact",
	SessionEnd: "session-end",
};
/** A Claude Code hook that Trailcam can run, before its scripts are looked at. */
export interface ClaudeHook {
	/** Where it is in Claude Code's settings. */
	label: string;
	command: string;
	/** The hooks.yml fields that don't depend on the command. */
	fields: Pick<UserHook, "when" | "match" | "timeout" | "if-it-fails">;
	original: { event: string; matcher: string; hook: Record<string, unknown> };
}
/** What Claude Code's user settings hold for Trailcam. */
export interface MappedSettings {
	model?: string;
	approval: Record<string, Decision>;
	withhold: string[];
	restricted: string[];
	hooks: ClaudeHook[];
	/** Shell statements that give a hook the variables Claude Code set for it. */
	exports: string[];
	/** The same variables as they can stand in a command: name → folder, or `${NAME}` of the launch environment. */
	variables: Map<string, string>;
}
const commonTools = new Set(["Bash", "Read", "Edit", "Write", "Glob", "Grep", "WebSearch", "AskUserQuestion", "Agent"]);
const envName = /^[A-Za-z_][A-Za-z0-9_]*$/;
const envRef = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
/** What a note is about, so that the upgrade can tell a loss from what 2.x left out too, and see when it is fixed. */
export interface About {
	file?: string;
	/** The digest of the file, or of the entry in it. */
	hash?: string;
	/** Of a hook: Claude Code's event. */
	event?: string;
	/** Whether 2.x used it: never, or what its record of the import says. Unset when it did. */
	in2x?: "never" | "recorded";
}
export type Note = (detail: string, about?: About) => void;
export function modelSelector(value: unknown): string | undefined {
	if (value === "sonnet" || value === "opus" || value === "haiku") return value;
	if (typeof value === "string" && getBundledModelSlice("anthropic").some(m => m.id === value))
		return `anthropic/${value}`;
}
function permissions(s: MappedSettings, raw: unknown, note: Note, home: string, cwd: string): void {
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
						`SKIP ${label}: scoped ${match[1]} ${action}; a path prompt is not a deny or a command filter${decision === "allow" ? "" : "; no imported blanket allow for this tool"}`,
					);
				continue;
			}
			if (s.approval[tool] !== "deny" && (decision !== "allow" || !s.approval[tool])) s.approval[tool] = decision;
			note(`${label} → tools.approval.${tool}: ${decision} (deny > prompt > allow)`);
		}
	}
}
/** `value` between double quotes, also inside `${NAME:-value}`. */
const quoted = (value: string) => value.replace(/["$`\\}]/g, "\\$&");

function environment(
	s: MappedSettings,
	value: unknown,
	note: Note,
	tell: Note,
	inClaude: (file: string) => boolean,
): void {
	if (!isRecord(value)) {
		note("SKIP invalid env");
		return;
	}
	for (const [name, val] of Object.entries(value)) {
		if (!envName.test(name) || typeof val !== "string") {
			note("SKIP invalid environment entry");
			continue;
		}
		const from = envRef.exec(val)?.[1];
		if (from) {
			s.exports.push(`export ${name}="\${${from}-}"`);
			s.variables.set(name, `\${${from}}`);
			note(`env.${name} → set from ${from} in each imported hook`);
		} else if (name.endsWith("_DIR") && path.isAbsolute(val)) {
			if (/^[\w@%+:,./-]+$/.test(val)) s.variables.set(name, val);
			if (inClaude(val)) {
				tell(
					`SKIP env.${name}: it points into Claude Code's folder. A hook script that reads it must be given another folder`,
					{ hash: digest(JSON.stringify([name, val])) },
				);
				continue;
			}
			s.exports.push(`export ${name}="\${${name}:-${quoted(val)}}"`);
			note(`env.${name} → set in each imported hook, unless Trailcam starts with it`);
		} else note(`SKIP env.${name}: values are not copied; export it before starting Trailcam if a hook needs it`);
	}
}
function hooks(s: MappedSettings, value: unknown, note: Note, tell: Note): void {
	if (!isRecord(value)) {
		note("SKIP invalid hooks");
		return;
	}
	for (const [event, groups] of Object.entries(value)) {
		if (!Object.hasOwn(events, event)) {
			tell(`hooks.${event} stays with Claude Code: Trailcam has no hooks for this event`, { in2x: "never" });
			continue;
		}
		if (!Array.isArray(groups)) {
			note(`SKIP hooks.${event}: invalid groups`);
			continue;
		}
		for (const [index, g] of groups.entries()) {
			if (!isRecord(g) || !Array.isArray(g.hooks) || Object.keys(g).some(k => k !== "matcher" && k !== "hooks")) {
				note(`SKIP hooks.${event}[${index}]: invalid/unsupported group`);
				continue;
			}
			const pattern = g.matcher ?? "";
			let match: string | undefined;
			try {
				if (typeof pattern !== "string") throw new Error();
				if (pattern.trim() && pattern !== "*") {
					if (event === "Stop" || event === "UserPromptSubmit") throw new Error();
					new RegExp(pattern);
					match = pattern;
				}
			} catch {
				note(`SKIP hooks.${event}[${index}]: unsupported matcher`);
				continue;
			}
			for (const [at, h] of g.hooks.entries()) {
				const label = `hooks.${event}[${index}].hooks[${at}]`;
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
					tell(`SKIP ${label}: only synchronous shell commands without handler conditions/options`, {
						in2x: "never",
					});
					continue;
				}
				s.hooks.push({
					label,
					command: h.command,
					fields: {
						when: events[event],
						...(match ? { match } : {}),
						...(h.timeout === undefined ? {} : { timeout: h.timeout }),
						...(h.onFailure === undefined ? {} : { "if-it-fails": h.onFailure }),
					},
					original: { event, matcher: pattern, hook: h },
				});
				if (h.statusMessage !== undefined) note(`SKIP ${label}.statusMessage: no hook progress display`);
			}
		}
	}
}
/** `tell` is for what the user should also see after the import. */
export function mapSettings(
	data: Record<string, unknown>,
	note: Note,
	tell: Note,
	where: { home: string; cwd: string; inClaude: (file: string) => boolean },
): MappedSettings {
	const s: MappedSettings = {
		approval: {},
		withhold: [],
		restricted: [],
		hooks: [],
		exports: [],
		variables: new Map(),
	};
	for (const [key, value] of Object.entries(data)) {
		switch (key) {
			case "$schema":
			case "autoMemoryEnabled":
			case "autoMemoryDirectory":
				break;
			case "permissions":
				permissions(s, value, note, where.home, where.cwd);
				break;
			case "model":
				s.model = modelSelector(value);
				if (!s.model) note("SKIP model: dynamic or unknown model; select it in /model");
				break;
			case "disableAllHooks":
				if (value === true) note("SKIP hooks: they are switched off in Claude Code (disableAllHooks)");
				break;
			case "statusLine":
				note("SKIP statusLine: Claude command input is not Trailcam's status-line API");
				break;
			case "env":
				environment(s, value, note, tell, where.inClaude);
				break;
			case "hooks":
				if (data.disableAllHooks !== true) hooks(s, value, note, tell);
				break;
			default:
				note(`SKIP ${key}: no supported setting mapping`);
		}
	}
	for (const tool of s.withhold) if (s.approval[tool] === "allow") delete s.approval[tool];
	return s;
}
/** A key given as a command option or in an address, instead of as `${NAME}`. */
const literalKey =
	/(?:(?<![\w-])--?|[?&])[\w-]*(?:key|token|secret|password)(?:=|\s+)(?!\$\{|-)[^\s&]+|:\/\/[^/\s@]*:(?!\$\{)[^/\s@]+@/i;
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
	const text = [value.command, ...(Array.isArray(value.args) ? value.args : []), value.url].join(" ");
	if (credentialPrefix(text) !== undefined || literalKey.test(text))
		return "it holds a literal key; use an environment reference";
}
/** The `mcpServers` of a Claude Code file, or of one project in it. */
export const serversOf = (owner: unknown): Record<string, unknown> =>
	isRecord(owner) && isRecord(owner.mcpServers) ? owner.mcpServers : {};
