import type { AgentTool, AgentToolResult, ToolApprovalDecision } from "@thesiclab/trailcam-agent-core";
import { type } from "@thesiclab/trailcam-omptype";
import { shouldHidePrivateTurnHistory } from "../session/collab-private-turn";
import { changeSource, closedSources, closureLimit } from "../session/source-closure";
import type { SessionManager } from "../session/session-manager";
import { workingMemory } from "../session/working-memory";
import type { ToolSession } from "./registry";
import { ToolError, throwIfAborted } from "./tool-errors";

const schema = type({ action: "'list' | 'close' | 'open'", "id?": "string" });
type Journal = NonNullable<ToolSession["sessionManager"]> & Pick<SessionManager, "getSessionId">;
function owned(session: ToolSession): Journal | undefined {
	const manager = session.sessionManager;
	const owner = session.getSessionId?.();
	if (!manager?.getSessionId || !owner || manager.getSessionId() !== owner || session.isDisposed?.()) return;
	// A shared/public turn must not discover private source descriptors from the owner's prior turn.
	const journal = manager as Journal;
	return shouldHidePrivateTurnHistory(journal) ? undefined : journal;
}

export class WorkingMemoryTool implements AgentTool<typeof schema> {
	readonly name = "working_memory";
	readonly label = "Working memory";
	readonly parameters = schema;
	readonly description =
		"List sources from this chat's last request and its pending closures. Close or reopen an optional source by id for future requests. A deliberate new read can reopen your own closure; only the person can reopen theirs.";
	readonly summary = "Inspect, close or reopen this chat's optional sources";
	readonly strict = false;
	readonly loadMode = "discoverable" as const;
	readonly approval = (args: unknown): ToolApprovalDecision =>
		args !== null && typeof args === "object" && "action" in args && args.action === "list" ? "read" : "write";

	constructor(private readonly session: ToolSession) {}

	static createIf(session: ToolSession): WorkingMemoryTool | null {
		return session.sessionManager?.getSessionId && session.getSessionId ? new WorkingMemoryTool(session) : null;
	}

	async execute(_id: string, params: typeof schema.infer, signal?: AbortSignal): Promise<AgentToolResult> {
		throwIfAborted(signal);
		const manager = owned(this.session);
		if (!manager) throw new ToolError("Working memory is unavailable in this chat.");
		if (params.action === "list") {
			const receipt = workingMemory(manager).last();
			const closed = closedSources(manager);
			const lines = [receipt ? `Last sent${receipt.partial ? " (partial view)" : ""}:` : "No request recorded yet."];
			for (const source of receipt?.sources ?? [])
				lines.push(
					`${source.id} — ${source.label} (${source.group}, ${source.form}${source.closable ? "" : ", protected"})`,
				);
			lines.push("Closed for future requests:");
			for (const [id, { source, actor }] of closed) lines.push(`${id} — ${source.label}; closed by ${actor}`);
			if (!closed.size) lines.push("None.");
			lines.push(closureLimit);
			return { content: [{ type: "text", text: lines.join("\n") }], details: {} };
		}
		if (!params.id) throw new ToolError("Use an id from working_memory list.");
		const result = changeSource(manager, params.id, params.action, "agent");
		if (!result.ok) throw new ToolError(result.message);
		return { content: [{ type: "text", text: result.message }], details: {} };
	}
}
