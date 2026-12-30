import type { AgentTool, AgentToolContext, AgentToolResult } from "@thesiclab/trailcam-agent-core";
import { type } from "@thesiclab/trailcam-omptype";
import type { ToolSession } from "./registry";
import { throwIfAborted, ToolError } from "./tool-errors";

const schema = type({});

export class NewChatTool implements AgentTool<typeof schema> {
	readonly name = "new_chat";
	readonly label = "New chat";
	readonly description = "Request a fresh, empty top-level live chat in this workspace. Keep this conversation open.";
	readonly parameters = schema;
	readonly intent = "omit";
	readonly strict = true;
	readonly loadMode = "essential";
	readonly approval = "exec"; // The workspace starts another local CLI process.

	private constructor(private readonly session: ToolSession) {}

	static createIf(session: ToolSession): NewChatTool | null {
		return session.requestNewChat && session.tuiTranscript && !session.advisor && !session.taskDepth
			? new NewChatTool(session)
			: null;
	}

	async execute(
		_id: string,
		_params: typeof schema.infer,
		signal?: AbortSignal,
		_onUpdate?: unknown,
		context?: AgentToolContext,
	): Promise<AgentToolResult> {
		throwIfAborted(signal);
		if (!context?.primarySessionToolCall || this.session.isDisposed?.() || !this.session.requestNewChat?.()) {
			throw new ToolError("Cannot request a new live chat here. The current chat was not replaced.");
		}
		return { content: [{ type: "text", text: "New live chat requested." }] };
	}
}
