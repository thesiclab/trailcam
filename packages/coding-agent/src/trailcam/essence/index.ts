// SPDX-License-Identifier: MIT
// Adapted from Essence adapters/omp, relicensed MIT by its author.
// Copyright (c) 2026 Essence contributors.
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionContext, ExtensionFactory } from "../../extensibility/extensions/types";
import { type ReplyRejectionDetails, STOP_HOOK_MESSAGE_TYPE } from "../../session/transcript/messages";
import { canonicalPath, isProjectPath, launchHome } from "../trust-store";
import { runHookCommand } from "./command";
import { claudeToolInput, claudeToolName, createTranscriptProjection, visibleText } from "./transcript";

const hookEvents = [
	"SessionStart",
	"UserPromptSubmit",
	"PreToolUse",
	"PostToolUse",
	"Stop",
	"PreCompact",
	"SessionEnd",
] as const;
type HookEvent = (typeof hookEvents)[number];
type Fields = Record<string, unknown>;

interface HookCommand {
	label: string;
	command: string;
	matcher?: RegExp;
	enabled?: () => boolean;
	timeoutMs: number;
	/** Claude Code `onFailure: "block"`: a hook that fails to start, exits other than 0 or 2, or times out acts like exit 2. */
	failClosed: boolean;
}

interface HookOutput {
	block?: string;
	ask?: string;
	context?: string;
	toolOutput?: string;
}

function record(value: unknown): Fields {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Fields) : {};
}

function nonblank(value: unknown): string | undefined {
	return typeof value === "string" ? value.trim() || undefined : undefined;
}

function parseHooks(groups: Fields, enabled?: WeakMap<object, () => boolean>): Map<HookEvent, HookCommand[]> {
	const hooks = new Map<HookEvent, HookCommand[]>();
	for (const event of hookEvents) {
		const list = groups[event];
		if (!Array.isArray(list)) continue;
		const commands: HookCommand[] = [];
		for (const [groupIndex, item] of list.entries()) {
			const { matcher: pattern, hooks: entries } = record(item);
			if (!Array.isArray(entries)) continue;
			const source = nonblank(pattern);
			let matcher: RegExp | undefined;
			if (source && source !== "*") {
				try {
					matcher = new RegExp(/^[\w-]+(?:\|[\w-]+)*$/.test(source) ? `^(?:${source})$` : source);
				} catch {
					continue;
				}
			}
			for (const [commandIndex, item] of entries.entries()) {
				const hook = record(item);
				if (hook.type !== "command" || typeof hook.command !== "string" || !hook.command.trim()) continue;
				if (hook.async || hook.asyncRewake || hook.once || hook.if || (hook.shell && hook.shell !== "bash"))
					continue;
				const timeout = event === "SessionEnd" ? 1_800 : 29_000;
				const seconds = hook.timeout;
				commands.push({
					label: `hook-${groupIndex + 1}.${commandIndex + 1}`,
					command: hook.command,
					matcher,
					enabled: enabled?.get(hook),
					timeoutMs: typeof seconds === "number" && seconds > 0 ? Math.min(timeout, seconds * 1_000) : timeout,
					failClosed: hook.onFailure === "block",
				});
			}
		}
		if (commands.length) hooks.set(event, commands);
	}
	return hooks;
}

function decodeOutput(event: HookEvent, code: number | null, stdout: string, stderr: string): HookOutput {
	if (code === 2) return { block: stderr || `${event} hook exited with code 2.` };
	if (code !== 0 || !stdout) return {};
	let output: Fields;
	try {
		output = record(JSON.parse(stdout));
	} catch {
		return event === "SessionStart" || event === "UserPromptSubmit" ? { context: stdout } : {};
	}
	const specific = record(output.hookSpecificOutput);
	const permission = event === "PreToolUse" ? (specific.permissionDecision ?? output.permissionDecision) : undefined;
	const reason =
		nonblank(specific.permissionDecisionReason) ??
		nonblank(output.permissionDecisionReason) ??
		nonblank(output.reason);
	if (output.decision === "block" || permission === "deny") return { block: reason ?? `${event} hook blocked.` };
	// Model-visible output is separate from additionalContext.
	const replacement = event === "PostToolUse" ? specific.updatedToolOutput : undefined;
	return {
		ask: permission === "ask" ? (reason ?? "PreToolUse hook requires approval.") : undefined,
		context: nonblank(specific.additionalContext) ?? nonblank(output.additionalContext),
		toolOutput: typeof replacement === "string" ? replacement : JSON.stringify(replacement),
	};
}

function joinOutput(outputs: HookOutput[], key: "block" | "ask" | "context"): string {
	return outputs.flatMap(output => output[key] ?? []).join("\n\n");
}

function localPath(cwd: string, home: string, file: string): string {
	return file.startsWith("~/") ? path.resolve(home, file.slice(2)) : path.resolve(cwd, file);
}

function readConfig(file: string, implicit: boolean): Fields | undefined {
	const { O_RDONLY, O_NONBLOCK, O_NOFOLLOW } = fs.constants;
	if (implicit) {
		const parent = fs.lstatSync(path.dirname(file));
		if (
			!parent.isDirectory() ||
			(process.platform !== "win32" && (parent.uid !== process.getuid?.() || (parent.mode & 0o022) !== 0))
		) {
			return;
		}
	}
	const fd = fs.openSync(file, O_RDONLY | O_NONBLOCK | (implicit ? (O_NOFOLLOW ?? 0) : 0));
	try {
		const stat = fs.fstatSync(fd);
		if (!stat.isFile()) return;
		if (
			implicit &&
			(stat.nlink !== 1 ||
				(process.platform !== "win32" && (stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0)))
		) {
			return;
		}
		return record(JSON.parse(fs.readFileSync(fd, "utf8")));
	} finally {
		fs.closeSync(fd);
	}
}

/** The launcher supplies an environment stripped of project dotenv values. */
export function createEssenceExtension(
	cwd: string,
	env: NodeJS.ProcessEnv,
	home = launchHome,
): ExtensionFactory | undefined {
	if (env.TRAILCAM_NO_ESSENCE === "1") return;
	const trailcamHome = path.join(home, ".trailcam");
	let config: Fields | undefined;
	try {
		if (env.ESSENCE_HOOKS_FILE) {
			config = readConfig(localPath(cwd, home, env.ESSENCE_HOOKS_FILE), false);
		} else {
			const file = path.join(trailcamHome, "essence-hooks.json");
			const canonical = canonicalPath(file);
			if (canonical && !isProjectPath(file, canonical, cwd)) config = readConfig(file, true);
		}
	} catch {
		// Missing or unusable installations don't register any handlers.
		return;
	}
	if (!config || config.disableAllHooks === true) return;
	const defaults: Record<string, string> = {};
	const defaultDir = path.join(trailcamHome, "essence");
	const configuredDir = env.ESSENCE_DIR || nonblank(record(config.env).ESSENCE_DIR);
	const essenceDir = configuredDir ? localPath(cwd, home, configuredDir) : defaultDir;
	try {
		const implicit = !env.ESSENCE_DIR && essenceDir === defaultDir;
		const data = implicit ? fs.lstatSync(essenceDir) : fs.statSync(essenceDir);
		if (!data.isDirectory()) return;
		if (implicit && process.platform !== "win32" && (data.uid !== process.getuid?.() || (data.mode & 0o022) !== 0))
			return;
	} catch {
		return;
	}
	for (const [key, value] of Object.entries(record(config.env))) {
		if (key.startsWith("ESSENCE_") && typeof value === "string") defaults[key] = value;
	}
	const hookEnv = { ...defaults, ...env, HOME: home, ESSENCE_DIR: essenceDir };
	return createClaudeHookExtension(record(config.hooks), hookEnv);
}

/** Drive the same Claude-shaped lifecycle for bundled and explicitly imported hooks. */
export function createClaudeHookExtension(
	groups: Fields,
	hookEnv: NodeJS.ProcessEnv,
	imported?: { project?: string; enabled?: WeakMap<object, () => boolean> },
): ExtensionFactory | undefined {
	const hooks = parseHooks(groups, imported?.enabled);
	if (!hooks.size) return;

	return pi => {
		const projectTranscript = createTranscriptProjection();
		let state:
			| {
					id: string;
					correcting: boolean;
					automatic: boolean;
					refreshed: boolean;
					manual?: AbortSignal;
					/** The reply the last Stop dispatch checked. */
					stopped?: string;
			  }
			| undefined;
		function session(ctx: ExtensionContext) {
			const id = ctx.sessionManager.getSessionId();
			if (state?.id !== id) state = { id, correcting: false, automatic: false, refreshed: false };
			return state;
		}

		async function dispatch(
			event: HookEvent,
			ctx: ExtensionContext,
			data: Fields | Fields[],
			matcher?: string,
			signal?: AbortSignal,
		) {
			if (imported?.project && path.resolve(ctx.cwd) !== imported.project) return [];
			const commands = hooks
				.get(event)
				?.filter(
					hook =>
						(!hook.enabled || hook.enabled()) &&
						(matcher === undefined || !hook.matcher || hook.matcher.test(matcher)),
				);
			if (!commands?.length) return [];
			const common = {
				session_id: ctx.sessionManager.getSessionId(),
				cwd: ctx.cwd,
				hook_event_name: event,
				transcript_path: projectTranscript(ctx.sessionManager),
			};
			const env = { ...hookEnv, CLAUDE_PROJECT_DIR: ctx.cwd };
			const results: Promise<HookOutput>[] = [];
			for (const fields of Array.isArray(data) ? data : [data]) {
				const input = `${JSON.stringify({ ...common, ...fields })}\n`;
				for (const hook of commands) {
					results.push(
						(async () => {
							const start = performance.now();
							const { code, stdout, stderr } = await runHookCommand(
								hook.command,
								input,
								ctx.cwd,
								env,
								hook.timeoutMs,
								signal,
							);
							pi.logger.info("Essence hook", {
								name: hook.label,
								event,
								exitCode: code,
								durationMs: Math.round(performance.now() - start),
							});
							if (hook.failClosed && !signal?.aborted && code !== 0 && code !== 2)
								return {
									block: `${event} ${hook.label} ${code === 124 ? "timed out" : "failed"}; blocking because onFailure is "block"`,
								};
							return decodeOutput(event, code, stdout, stderr);
						})(),
					);
				}
			}
			return Promise.all(results);
		}

		function sendContext(customType: string, output: HookOutput[]) {
			const context = joinOutput(output, "context");
			if (context) {
				pi.sendMessage({ customType, content: context, display: false }, { deliverAs: "nextTurn" });
			}
		}

		async function injectIdentity(ctx: ExtensionContext, source: "startup" | "resume" | "compact") {
			sendContext(
				"essence-hooks:start",
				await dispatch("SessionStart", ctx, { source, model: ctx.model?.id }, source),
			);
		}

		pi.on("session_start", (_event, ctx) => {
			const resumed = ctx.sessionManager.getBranch().some(entry => entry.type === "message");
			return injectIdentity(ctx, resumed ? "resume" : "startup");
		});
		pi.on("session_switch", (event, ctx) => injectIdentity(ctx, event.reason === "new" ? "startup" : "resume"));

		pi.on("input", async (event, ctx) => {
			if (event.source === "extension") return;
			const output = await dispatch("UserPromptSubmit", ctx, { prompt: event.text });
			const reason = joinOutput(output, "block");
			if (reason) {
				ctx.ui.notify(reason, "error");
				return { handled: true };
			}
			session(ctx).correcting = false;
			sendContext("essence-hooks:prompt", output);
		});

		pi.on("tool_call", async (event, ctx) => {
			const toolName = claudeToolName(event.toolName);
			const output = await dispatch(
				"PreToolUse",
				ctx,
				{
					tool_name: toolName,
					tool_input: claudeToolInput(event.toolName, event.input),
					tool_use_id: event.toolCallId,
				},
				toolName,
			);
			const block = joinOutput(output, "block");
			if (block) return { block: true, reason: block };
			const ask = joinOutput(output, "ask");
			if (ask) {
				const answer =
					ctx.hasUI && ctx.ui.approve
						? await ctx.ui.approve({ full: ask, compact: ask }).catch(() => "deny")
						: "deny";
				if (answer !== "once") return { block: true, reason: ask };
			}
			const additionalContext = joinOutput(output, "context");
			if (additionalContext) return { additionalContext };
		});

		pi.on("tool_result", async (event, ctx) => {
			if (imported && event.isError) return;
			const toolName = claudeToolName(event.toolName);
			const input = claudeToolInput(event.toolName, event.input);
			const payload = {
				tool_name: toolName,
				tool_use_id: event.toolCallId,
				tool_input: input,
				tool_response: { content: event.content, details: event.details, isError: event.isError },
			};
			// Hashline edits can touch several files; Claude-shaped hooks read each file_path individually.
			const paths =
				event.toolName === "edit" && typeof input.path !== "string" && Array.isArray(input.paths)
					? new Set(input.paths.filter((item): item is string => typeof item === "string"))
					: undefined;
			const data = paths?.size
				? Array.from(paths, file => ({ ...payload, tool_input: { ...input, file_path: file } }))
				: payload;
			const output = await dispatch("PostToolUse", ctx, data, toolName);
			const reason = joinOutput(output, "block");
			if (reason) {
				pi.sendMessage(
					{ customType: "essence-hooks:post-tool", content: reason, display: true },
					{ deliverAs: "followUp" },
				);
			}
			const additionalContext = joinOutput(output, "context");
			// Hooks run concurrently; the last replacement in configuration order wins.
			const replacement = output.findLast(result => result.toolOutput !== undefined)?.toolOutput;
			if (replacement !== undefined) {
				return { content: [{ type: "text" as const, text: replacement }], additionalContext };
			}
			if (additionalContext) return { additionalContext };
		});

		pi.on("agent_end", async (event, ctx) => {
			// The reply is finished when the run ends, and also when it pauses for background jobs or
			// child agents; an agent-owned continuation (retry, reminder, hook turn) has not finished it.
			if (event.willContinue && !event.awaitingAsyncWork) return;
			const current = session(ctx);
			const last = event.messages.findLast(message => message.role === "assistant");
			const text = visibleText(last?.content)
				.map(part => part.text)
				.join("\n");
			// A run that paused for background work ends with the same reply when that work never wakes it.
			const reply = last && JSON.stringify([last.timestamp, text]);
			if (reply && reply === current.stopped) return;
			current.stopped = reply;
			const boundary = event.messages.findLast(
				message =>
					message.role === "user" || (message.role === "custom" && message.customType === STOP_HOOK_MESSAGE_TYPE),
			);
			const active = current.correcting || boundary?.role === "custom";
			const output = await dispatch("Stop", ctx, { stop_hook_active: active, last_assistant_message: text });
			const reason = joinOutput(output, "block");
			if (reason && !active && !current.correcting) {
				current.correcting = true;
				pi.sendMessage(
					{
						customType: STOP_HOOK_MESSAGE_TYPE,
						content: reason,
						display: true,
						details: last && ({ rejectedReply: last.timestamp } satisfies ReplyRejectionDetails),
					},
					{ deliverAs: "followUp", triggerTurn: true },
				);
			} else if (boundary?.role === "custom") {
				current.correcting = false;
			}
		});

		async function preCompact(
			ctx: ExtensionContext,
			trigger: "manual" | "auto",
			instructions = "",
			signal?: AbortSignal,
		) {
			const reason = joinOutput(
				await dispatch("PreCompact", ctx, { trigger, custom_instructions: instructions }, trigger, signal),
				"block",
			);
			if (reason) ctx.ui.notify(reason, "warning");
		}

		pi.on("session_before_compact", (event, ctx) => {
			const current = session(ctx);
			if (current.automatic) return;
			current.manual = event.signal;
			return preCompact(ctx, "manual", event.customInstructions, event.signal);
		});
		pi.on("auto_compaction_start", (_event, ctx) => {
			const current = session(ctx);
			current.automatic = true;
			current.refreshed = false;
			current.manual = undefined;
			return preCompact(ctx, "auto");
		});
		pi.on("session_compact", async (_event, ctx) => {
			const current = session(ctx);
			if (!current.automatic && (!current.manual || current.manual.aborted)) await preCompact(ctx, "manual");
			current.manual = undefined;
			current.refreshed = true;
			await injectIdentity(ctx, "compact");
		});
		pi.on("auto_compaction_end", (event, ctx) => {
			const current = session(ctx);
			current.automatic = false;
			if (event.result && !event.aborted && !current.refreshed) return injectIdentity(ctx, "compact");
		});
		pi.on("session_shutdown", async (_event, ctx) => {
			const reason = joinOutput(await dispatch("SessionEnd", ctx, { reason: "other" }, "other"), "block");
			if (reason) ctx.ui.notify(reason, "warning");
		});
	};
}
