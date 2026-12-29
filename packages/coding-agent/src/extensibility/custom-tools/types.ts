/**
 * Custom tool types.
 *
 * Custom tools are TypeScript modules that define additional tools for the agent.
 * They can provide custom rendering for tool calls and results in the TUI.
 */

import type { type as ArkType } from "@thesiclab/trailcam-omptype";
import type * as TypeBox from "@thesiclab/trailcam-omptype/typebox";
import type * as zod from "@thesiclab/trailcam-omptype/zod";
import type {
	AgentToolContext,
	AgentToolResult,
	AgentToolUpdateCallback,
	ToolApproval,
	ToolApprovalDecision,
	ToolLoadMode,
	ToolTier,
} from "@thesiclab/trailcam-agent-core";
import type { CompactionResult } from "@thesiclab/trailcam-agent-core/compaction";
import type { FetchImpl, Model, Static, TSchema } from "@thesiclab/trailcam-ai";
import type { RenderResultOptions } from "../../tools/details/renderer";
import type { logger as PiLogger } from "@thesiclab/trailcam-utils";
import type { Rule } from "../../capability/rule";
import type { KeybindingsManager } from "../../config/keybindings/keybindings";
import type { ModelRegistry } from "../../config/model-registry";
import type { Settings } from "../../config/settings";
import type { ExecOptions, ExecResult } from "../../exec/exec";
import type * as PiCodingAgent from "../../index";
import type { LocalProtocolOptions } from "../../internal-urls/local-protocol";
import type { ExtensionRender, ExtensionTheme, ExtensionUiHost } from "../extensions/render-types";
import type { ExtensionUIContext } from "../extensions/types";
import type { ReadonlySessionManager } from "../../session/session-manager";
import type { TodoItem } from "../../tools/details/todo";
import type { RetryErrorUpdate } from "../shared-events";

/**
 * UI context for custom tools to request interactive UI from the harness.
 * Each mode (interactive, RPC, print) provides its own implementation.
 */
// fallow-ignore-next-line code-duplication
// Parallel to ExtensionUIContext: custom tools get a deliberately narrower UI
// surface (no terminal-input listener, no composer hooks, no theme management)
// because they run inside the agent loop and must not take over the editor.
export interface CustomToolUIContext {
	/**
	 * Show a selector and return the user's choice.
	 * @param title - Title to display
	 * @param options - Array of string options
	 * @returns Selected option string, or null if cancelled
	 */
	select(title: string, options: string[]): Promise<string | undefined>;

	/** The live search selector, where the host has one; see `searchSelect` in `extensions/search-select`. */
	searchSelect?: ExtensionUIContext["searchSelect"];

	/**
	 * Show a confirmation dialog.
	 * @returns true if confirmed, false if cancelled
	 */
	confirm(title: string, message: string): Promise<boolean>;

	/**
	 * Show a text input dialog.
	 * @returns User input, or undefined if cancelled
	 */
	input(title: string, placeholder?: string): Promise<string | undefined>;

	/**
	 * Show a notification to the user.
	 */
	notify(message: string, type?: "info" | "warning" | "error"): void;

	/**
	 * Set status text in the footer/status bar.
	 * Pass undefined as text to clear the status for this key.
	 * ANSI/VT escape sequences and most control characters are stripped; tabs and newlines become spaces.
	 * Repeated spaces are collapsed and surrounding whitespace is trimmed.
	 * The combined status line is truncated to terminal width.
	 * @param key - Unique key to identify this status (e.g., tool name)
	 * @param text - Status text to display, or undefined to clear
	 */
	setStatus(key: string, text: string | undefined): void;

	/**
	 * Show a custom view with keyboard focus: pi-tui nodes (one root node, which takes focus) or a
	 * rows object (`{ render(width), handleInput?(data) }`).
	 * The factory receives the UI host, theme, keybindings, and a done() callback to close the view.
	 * Matches the interactive controller call shape (same arity as ExtensionUIContext.custom).
	 * Can be async for fire-and-forget work (don't await the work, just start it).
	 *
	 * @param factory - Function that creates the component. Call done() when finished.
	 * @returns Promise that resolves with the value passed to done()
	 *
	 * @example
	 * // Sync factory
	 * const result = await pi.ui.custom((ui, theme, keybindings, done) => (
	 *   <col onKey={key => (key.id === "escape" ? (done(undefined), true) : false)}>
	 *     <text spans={[{ t: "Press Esc to close", s: "muted" }]} />
	 *   </col>
	 * ));
	 *
	 * // Async factory with fire-and-forget work
	 * const result = await pi.ui.custom(async (ui, theme, keybindings, done) => {
	 *   doWork().then(done); // Don't await - fire and forget
	 *   return { render: width => [theme.fg("muted", "Working...")] };
	 * });
	 */
	custom<T>(
		factory: (
			ui: ExtensionUiHost,
			theme: ExtensionTheme,
			keybindings: KeybindingsManager,
			done: (result: T) => void,
		) => ExtensionRender | Promise<ExtensionRender>,
	): Promise<T>;

	/**
	 * Set the text in the core input editor.
	 * Use this to pre-fill the input box with generated content (e.g., prompt templates, extracted questions).
	 * @param text - Text to set in the editor
	 */
	setEditorText(text: string): void;

	/**
	 * Get the current text from the core input editor.
	 * @returns Current editor text
	 */
	getEditorText(): string;

	/**
	 * Show a multi-line editor for text editing.
	 * Supports Ctrl+G to open external editor ($VISUAL or $EDITOR).
	 * @param title - Title describing what is being edited
	 * @param prefill - Optional initial text
	 * @param options - Optional dialog controls such as an abort signal
	 * @param editorOptions - Optional editor behavior; `promptStyle` makes Enter submit and Shift+Enter insert a newline
	 * @returns Edited text, or undefined if cancelled (Escape)
	 */
	editor(
		title: string,
		prefill?: string,
		options?: { signal?: AbortSignal },
		editorOptions?: { promptStyle?: boolean },
	): Promise<string | undefined>;

	/**
	 * Get the current theme for styling custom components.
	 */
	readonly theme: ExtensionTheme;
}

// Re-export for backward compatibility
export type { ExecOptions, ExecResult } from "../../exec/exec";
/** Re-export for custom tools to use in execute signature */
export type { AgentToolResult, AgentToolUpdateCallback, ToolApproval, ToolApprovalDecision, ToolTier };
/** Display state handed to `renderCall`/`renderResult`. */
export type { RenderResultOptions };

/** Pending action entry consumed by the hidden resolve tool */
export interface CustomToolPendingAction {
	/** Human-readable preview label shown in resolve flow */
	label: string;
	/** Apply callback invoked when resolve(action="apply") is called */
	apply(reason: string): Promise<AgentToolResult<unknown>>;
	/** Optional reject callback invoked when resolve(action="discard") is called */
	reject?(reason: string): Promise<AgentToolResult<unknown> | undefined>;
	/** Optional details metadata stored with the pending action */
	details?: unknown;
	/** Optional source tool name shown by resolve renderer (defaults to "custom_tool") */
	sourceToolName?: string;
}

/** API passed to custom tool factory (stable across session changes) */
export interface CustomToolAPI {
	/** Current working directory */
	cwd: string;
	/** Execute a command */
	exec(command: string, args: string[], options?: ExecOptions): Promise<ExecResult>;
	/** UI methods for user interaction (select, confirm, input, notify, custom) */
	ui: CustomToolUIContext;
	/** Whether UI is available (false in print/RPC mode) */
	hasUI: boolean;
	/** File logger for error/warning/debug messages */
	logger: typeof PiLogger;
	/** Injected typebox shim (legacy/compat — arktype-authored tools are preferred). */
	typebox: typeof TypeBox;
	/** Injected arktype module for arktype-authored custom tools. */
	arktype: typeof ArkType;
	/** Injected Zod-compatible omptype builder for custom tools. */
	zod: typeof zod;
	/** Injected pi-coding-agent exports */
	pi: typeof PiCodingAgent;
	/** Push a preview action that can later be resolved with the hidden resolve tool */
	pushPendingAction(action: CustomToolPendingAction): void;
}

/**
 * Context passed to tool execute and onSession callbacks.
 * Provides access to session state and model information.
 */
export interface CustomToolContext {
	/** Session manager (read-only) */
	sessionManager: ReadonlySessionManager;
	/** Model registry - use for API key resolution and model retrieval */
	modelRegistry: ModelRegistry;
	/** Current model (may be undefined if no model is selected yet) */
	model: Model | undefined;
	/** Whether the agent is idle (not streaming) */
	isIdle(): boolean;
	/** Whether there are queued messages waiting to be processed */
	hasQueuedMessages(): boolean;
	/** Abort the current agent operation (fire-and-forget, does not wait) */
	abort(): void;
	/** Settings instance for the current session. Prefer over the global singleton. */
	settings?: Settings;
	/** Fetch implementation for outbound HTTP; defaults to global fetch when omitted. */
	fetch?: FetchImpl;
	/** Calling session's `local://` root mapping for tools that bridge out of the OMP process. */
	localProtocolOptions?: LocalProtocolOptions;
	/** Whether to auto-approve all destructive tool operations (--auto-approve CLI flag) */
	autoApprove?: boolean;
	/** The calling tool call's UI, when it can reach the user (MCP elicitations ask through it). */
	ui?: AgentToolContext["ui"];
	/** Whether {@link ui} can reach the user for this call. */
	hasUI?: boolean;
	/** The calling tool call, for its steering signal. */
	toolCall?: AgentToolContext["toolCall"];
}

/** Session event passed to onSession callback */
export type CustomToolSessionEvent =
	| {
			/** Reason for the session event */
			reason: "start" | "switch" | "branch" | "tree" | "shutdown";
			/** Previous session file path, or undefined for "start" and "shutdown" */
			previousSessionFile: string | undefined;
	  }
	| {
			reason: "auto_compaction_start";
			trigger: "threshold" | "overflow" | "idle" | "incomplete";
			action: "context-full" | "remote" | "handoff" | "shake" | "smolscan" | "snapcompact";
	  }
	| {
			reason: "auto_compaction_end";
			action: "context-full" | "remote" | "handoff" | "shake" | "smolscan" | "snapcompact";
			result: CompactionResult | undefined;
			aborted: boolean;
			willRetry: boolean;
			errorMessage?: string;
	  }
	| {
			reason: "auto_retry_start";
			attempt: number;
			maxAttempts: number;
			delayMs: number;
			errorMessage: string;
			errorId?: number;
	  }
	| {
			reason: "auto_retry_end";
			success: boolean;
			attempt: number;
			finalError?: string;
			retryErrors?: RetryErrorUpdate[];
	  }
	| {
			reason: "ttsr_triggered";
			rules: Rule[];
	  }
	| {
			reason: "todo_reminder";
			todos: TodoItem[];
			attempt: number;
			maxAttempts: number;
	  };

export type CustomToolResult<TDetails = any> = AgentToolResult<TDetails>;

/**
 * Custom tool definition.
 *
 * Custom tools are standalone - they don't extend AgentTool directly.
 * When loaded, they are wrapped in an AgentTool for the agent to use.
 *
 * The execute callback receives a ToolContext with access to session state,
 * model registry, and current model.
 *
 * @example
 * ```typescript
 * const factory: CustomToolFactory = (pi) => ({
 *   name: "my_tool",
 *   label: "My Tool",
 *   description: "Does something useful",
 *   parameters: Type.Object({ input: Type.String() }),
 *
 *   async execute(toolCallId, params, onUpdate, ctx, signal) {
 *     // Access session state via ctx.sessionManager
 *     // Access model registry via ctx.modelRegistry
 *     // Current model via ctx.model
 *     return { content: [{ type: "text", text: "Done" }] };
 *   },
 *
 *   onSession(event, ctx) {
 *     if (event.reason === "shutdown") {
 *       // Cleanup
 *     }
 *     // Reconstruct state from ctx.sessionManager.getEntries()
 *   }
 * });
 * ```
 */
export interface CustomTool<TParams extends TSchema = TSchema, TDetails = any> {
	/** Tool name (used in LLM tool calls) */
	name: string;
	/** Human-readable label for UI */
	label: string;
	/** If true, tool is strictly typed and validated against the parameters schema before execution */
	strict?: boolean;
	/** Description for LLM */
	description: string;
	/** Parameter schema (arktype, TypeBox, or legacy formats). */
	parameters: TParams;
	/** If true, tool is excluded unless explicitly listed in --tools or agent's tools field */
	hidden?: boolean;
	/** How this tool is presented when enabled. See {@link ToolLoadMode}. Custom tools default to `"discoverable"`; set `"essential"` to stay top-level. */
	loadMode?: ToolLoadMode;
	/** If true, tool may stage deferred changes that require explicit resolve/discard. */
	deferrable?: boolean;
	/** Whether this tool can read `skill://` instruction content. Survives the custom-tool → definition bridge. */
	readsSkillUris?: boolean;
	/** MCP server name for discovery/search metadata when this tool fronts an MCP server. */
	mcpServerName?: string;
	/** Original MCP tool name for discovery/search metadata. */
	mcpToolName?: string;
	/** MCP read-only annotation, independent of the approval tier. */
	mcpReadOnlyHint?: boolean;
	/** Previous public name when a rename changed minting (e.g. digits kept in
	 *  MCP names). Approval resolution honors `deny`/`prompt` keyed on it. */
	legacyName?: string;

	/** Capability tier declaration used by approval gates. Omitted means "exec". */
	approval?: ToolApproval;

	/** Exact targets an approval mode may remember for this call (`always-ask-cached`), one key per
	 *  target, derived from the call's args. Omit it and approvals are never remembered per target. */
	approvalCacheTargets?: (args: unknown) => readonly string[] | undefined;

	/** Lines appended after the standard approval prompt header. */
	formatApprovalDetails?: (args: unknown) => string | string[] | undefined;
	/**
	 * Execute the tool.
	 * @param toolCallId - Unique ID for this tool call
	 * @param params - Parsed parameters matching the schema
	 * @param onUpdate - Callback for streaming partial results (for UI, not LLM)
	 * @param ctx - Context with session manager, model registry, and current model
	 * @param signal - Optional abort signal for cancellation
	 */
	execute(
		toolCallId: string,
		params: Static<TParams>,
		onUpdate: AgentToolUpdateCallback<TDetails, TParams> | undefined,
		ctx: CustomToolContext,
		signal?: AbortSignal,
	): Promise<AgentToolResult<TDetails, TParams>>;

	/** Called on session lifecycle events - use to reconstruct state or cleanup resources */
	onSession?: (event: CustomToolSessionEvent, ctx: CustomToolContext) => void | Promise<void>;
	/**
	 * Custom rendering for tool call display: pi-tui nodes (drawn in the terminal and in Tern) or a
	 * rows object `{ render(width): string[] }` (drawn in the terminal; Tern shows the generic card).
	 */
	renderCall?: (
		args: Static<TParams>,
		options: RenderResultOptions,
		theme: ExtensionTheme,
	) => ExtensionRender | undefined;

	/** Custom rendering for tool result display; same contract as {@link renderCall}. */
	renderResult?: (
		result: CustomToolResult<TDetails>,
		options: RenderResultOptions,
		theme: ExtensionTheme,
		args?: Static<TParams>,
	) => ExtensionRender | undefined;
}

/** Factory function that creates a custom tool or array of tools */
export type CustomToolFactory = (
	pi: CustomToolAPI,
) => CustomTool<any, any> | CustomTool<any, any>[] | Promise<CustomTool<any, any> | CustomTool<any, any>[]>;

/** Loaded custom tool with metadata and wrapped AgentTool */
export interface LoadedCustomTool<TParams extends TSchema = TSchema, TDetails = any> {
	/** Original path (as specified) */
	path: string;
	/** Resolved absolute path */
	resolvedPath: string;
	/** The original custom tool instance */
	tool: CustomTool<TParams, TDetails>;
	/** Source metadata (provider and level) */
	source?: { provider: string; providerName: string; level: "user" | "project" };
}

/** Error with source metadata */
export interface ToolLoadError {
	path: string;
	error: string;
	source?: { provider: string; providerName: string; level: "user" | "project" };
}

/** Result from loading custom tools */
export interface CustomToolsLoadResult {
	tools: LoadedCustomTool[];
	errors: ToolLoadError[];
	/** Update the UI context for all loaded tools. Call when mode initializes. */
	setUIContext(uiContext: CustomToolUIContext, hasUI: boolean): void;
}
