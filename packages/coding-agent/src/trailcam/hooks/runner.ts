// SPDX-License-Identifier: MIT
// Adapted from Essence adapters/omp, relicensed MIT by its author.
// Copyright (c) 2026 Essence contributors.
import type { AgentMessage } from "@thesiclab/trailcam-agent-core";
import type { AssistantMessage } from "@thesiclab/trailcam-ai";
import type { ExtensionContext, ExtensionFactory } from "../../extensibility/extensions/types";
import { correctionRequest } from "../../session/reply-correction";
import { rejectionOf, type ReplyRejectionDetails, STOP_HOOK_MESSAGE_TYPE } from "../../session/transcript/messages";
import { claudeToolInput, claudeToolName, createTranscriptProjection, visibleText } from "../essence/transcript";
import { runHookCommand } from "./command";

const hookEvents = [
	"SessionStart",
	"UserPromptSubmit",
	"PreToolUse",
	"PostToolUse",
	"Stop",
	"PreCompact",
	"SessionEnd",
] as const;
export type HookEvent = (typeof hookEvents)[number];
type Fields = Record<string, unknown>;

export interface HookCommand {
	label: string;
	command: string;
	matcher?: RegExp;
	/** Asked before each run. */
	enabled?: (cwd: string) => boolean;
	timeoutMs: number;
	/**
	 * The setting that says "block": a hook that fails to start, exits other than 0 or 2, or times out then acts
	 * like exit 2.
	 */
	failClosed?: string;
	/** Added to the JSON the command reads. */
	settings?: Fields;
	/** Told of each run. */
	onRun?: () => void;
}
export type HookCommands = ReadonlyMap<HookEvent, readonly HookCommand[]>;

interface HookOutput {
	/** The hook that answered. */
	label?: string;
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

/** A pattern of plain names matches whole names; any other is a regular expression. */
export function hookMatcher(source: string, flags?: string): RegExp {
	return new RegExp(/^[\w-]+(?:\|[\w-]+)*$/.test(source) ? `^(?:${source})$` : source, flags);
}

/** The time a command gets, within what the event's handler may take. */
export function hookTimeoutMs(event: HookEvent, seconds: unknown): number {
	const limit = event === "SessionEnd" ? 1_800 : 29_000;
	return typeof seconds === "number" && seconds > 0 ? Math.min(limit, seconds * 1_000) : limit;
}

function parseHooks(groups: Fields): Map<HookEvent, HookCommand[]> {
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
					matcher = hookMatcher(source);
				} catch {
					continue;
				}
			}
			for (const [commandIndex, item] of entries.entries()) {
				const hook = record(item);
				if (hook.type !== "command" || typeof hook.command !== "string" || !hook.command.trim()) continue;
				if (hook.async || hook.asyncRewake || hook.once || hook.if || (hook.shell && hook.shell !== "bash"))
					continue;
				commands.push({
					label: `hook-${groupIndex + 1}.${commandIndex + 1}`,
					command: hook.command,
					matcher,
					timeoutMs: hookTimeoutMs(event, hook.timeout),
					failClosed: hook.onFailure === "block" ? "onFailure" : undefined,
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

/** Run the command hooks of a Claude Code settings file: the Essence adapter's. */
export function createClaudeHookExtension(groups: Fields, hookEnv: NodeJS.ProcessEnv): ExtensionFactory | undefined {
	const hooks = parseHooks(groups);
	if (!hooks.size) return;
	return commandHookExtension(() => hooks, hookEnv, { afterErrors: true });
}

/**
 * The one runner of command hooks: it feeds each event to the commands `load` returns for it, as JSON on standard
 * input, and applies what they answer.
 */
export function commandHookExtension(
	load: () => HookCommands | Promise<HookCommands>,
	hookEnv: NodeJS.ProcessEnv,
	options: {
		/** Run PostToolUse hooks after a failed tool call too. */
		afterErrors?: boolean;
		/** Serve only tool calls, or only the session's own events. Both when omitted. */
		only?: "tools" | "session";
	} = {},
): ExtensionFactory {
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
			match?: string,
			signal?: AbortSignal,
		) {
			const commands = (await load())
				.get(event)
				?.filter(
					hook =>
						(match === undefined || !hook.matcher || hook.matcher.test(match)) &&
						(!hook.enabled || hook.enabled(ctx.cwd)),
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
				for (const hook of commands) {
					const input = `${JSON.stringify({ ...common, ...fields, settings: hook.settings })}\n`;
					hook.onRun?.();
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
							pi.logger.info("Command hook", {
								name: hook.label,
								event,
								exitCode: code,
								durationMs: Math.round(performance.now() - start),
							});
							if (hook.failClosed && !signal?.aborted && code !== 0 && code !== 2)
								return {
									label: hook.label,
									block: `${event} ${hook.label} ${code === 124 ? "timed out" : "failed"}; blocking because ${hook.failClosed} is "block"`,
								};
							return { label: hook.label, ...decodeOutput(event, code, stdout, stderr) };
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

		if (options.only !== "session") {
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
							? await ctx.ui
									.approve({ full: ask, compact: ask }, { toolCallId: event.toolCallId })
									.catch(() => "deny")
							: "deny";
					if (answer !== "once") return { block: true, reason: ask };
				}
				const additionalContext = joinOutput(output, "context");
				if (additionalContext) return { additionalContext };
			});

			pi.on("tool_result", async (event, ctx) => {
				if (!options.afterErrors && event.isError) return;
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
		}
		if (options.only === "tools") return;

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

		/** Runs the Stop hooks on a finished reply, once; returns what sends it back. */
		async function stop(
			messages: readonly AgentMessage[],
			last: AssistantMessage | undefined,
			ctx: ExtensionContext,
			signal?: AbortSignal,
		) {
			const current = session(ctx);
			const text = visibleText(last?.content)
				.map(part => part.text)
				.join("\n");
			// The end of the run follows session_stop with the same reply, and so does a pause for background work.
			const reply = last && JSON.stringify([last.timestamp, text]);
			if (reply && reply === current.stopped) return;
			current.stopped = reply;
			const boundary = messages.findLast(
				message =>
					message.role === "user" ||
					(message.role === "custom" &&
						(message.customType === STOP_HOOK_MESSAGE_TYPE || rejectionOf(message) !== undefined)),
			);
			const active = current.correcting || boundary?.role === "custom";
			const output = await dispatch(
				"Stop",
				ctx,
				{ stop_hook_active: active, last_assistant_message: text },
				undefined,
				signal,
			);
			const blocks = output.filter(({ block }) => block);
			if (blocks.length && !active && !current.correcting) {
				current.correcting = true;
				return { reason: joinOutput(blocks, "block"), caughtBy: blocks.map(({ label }) => label).join(", ") };
			}
			if (boundary?.role === "custom") current.correcting = false;
		}

		// Here the reason joins those of Trailcam's own checks, in one correction.
		pi.on("session_stop", async (event, ctx) => {
			const last = event.last_assistant_message;
			if (last?.role !== "assistant") return;
			const sent = await stop(event.messages, last, ctx, event.signal);
			if (sent) return { continue: true, additionalContext: sent.reason, caughtBy: sent.caughtBy };
		});
		pi.on("agent_end", async (event, ctx) => {
			// The reply is finished when the run ends, and also when it pauses for background jobs or
			// child agents; an agent-owned continuation (retry, reminder, hook turn) has not finished it.
			if (event.willContinue && !event.awaitingAsyncWork) return;
			const last = event.messages.findLast(message => message.role === "assistant");
			const sent = await stop(event.messages, last, ctx);
			if (!sent) return;
			pi.sendMessage(
				{
					customType: STOP_HOOK_MESSAGE_TYPE,
					content: last ? correctionRequest(sent.reason, false) : sent.reason,
					display: !last,
					details:
						last && ({ rejectedReply: last.timestamp, caughtBy: sent.caughtBy } satisfies ReplyRejectionDetails),
				},
				{ deliverAs: "followUp", triggerTurn: true },
			);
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
