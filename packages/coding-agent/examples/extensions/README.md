# Extension Examples

Example extensions for pi-coding-agent.

## Usage

```bash
# Load an extension with --extension flag
pi --extension examples/extensions/safety-hook

# Or copy to extensions directory for auto-discovery
cp -r safety-hook ~/.trailcam/agent/extensions/
```

## Examples

### Lifecycle & Safety

| Extension      | Description                                                  |
| -------------- | ------------------------------------------------------------ |
| `safety-hook/` | Blocks bash calls that run `rm -rf` on an absolute path      |

### Custom Tools

| Extension     | Description                                                                   |
| ------------- | ----------------------------------------------------------------------------- |
| `todo.ts`     | Todo list tool + `/todos` command with custom rendering and state persistence |
| `hello.ts`    | Minimal custom tool example                                                   |
| `question.ts` | Demonstrates `ctx.ui.select()` for asking the user questions                  |
| `subagent/`   | Delegate tasks to specialized subagents with isolated context windows         |

### Commands & UI

| Extension           | Description                                                                    |
| ------------------- | ------------------------------------------------------------------------------ |
| `plan-mode.ts`      | Claude Code-style plan mode for read-only exploration with `/plan` command     |
| `tools.tsx`         | Interactive `/tools` command to enable/disable tools with session persistence  |
| `thinking-note.tsx` | Adds a display-only pi-tui note below assistant thinking blocks                |
| `snake.ts`          | Snake game with custom UI, keyboard handling, and session persistence          |

### System Prompt

| Extension              | Description                                              |
| ---------------------- | -------------------------------------------------------- |
| `pirate.ts`            | Appends to the system prompt when pirate mode is enabled |

### Providers & Credentials

| Extension                 | Description                                                                                                    |
| ------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `cliproxy-credentials.ts` | Lends a CLIProxyAPI server's Claude/Codex logins to the `anthropic`/`openai-codex` pools; never refreshes them |

### External Dependencies

| Extension         | Description                                                               |
| ----------------- | ------------------------------------------------------------------------- |
| `chalk-logger.ts` | Uses chalk from parent node_modules (demonstrates jiti module resolution) |
| `with-deps/`      | Extension with its own package.json and dependencies                      |

## Writing Extensions

See [docs/extensions.md](../../docs/extensions.md) for full documentation.

```typescript
import type { ExtensionAPI } from "@thesiclab/trailcam-coding-agent";

export default function (pi: ExtensionAPI) {
	const z = pi.zod;

	// Subscribe to lifecycle events
	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName === "bash" && event.input.command?.includes("rm -rf")) {
			const ok = await ctx.ui.confirm("Dangerous!", "Allow rm -rf?");
			if (!ok) return { block: true, reason: "Blocked by user" };
		}
	});

	// Register custom tools
	pi.registerTool({
		name: "greet",
		label: "Greeting",
		description: "Generate a greeting",
		parameters: z.object({
			name: z.string().describe("Name to greet"),
		}),
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			return {
				content: [{ type: "text", text: `Hello, ${params.name}!` }],
				details: {},
			};
		},
	});

	// Register commands
	pi.registerCommand("hello", {
		description: "Say hello",
		handler: async (args, ctx) => {
			ctx.ui.notify("Hello!", "info");
		},
	});
}
```

## Key Patterns

**Use `z.enum` for discriminated string tool args:**

```typescript
const z = pi.zod;

parameters: z.object({
	action: z.enum(["list", "add"]),
});
```

**State persistence via details:**

```typescript
// Store state in tool result details for proper branching support
return {
	content: [{ type: "text", text: "Done" }],
	details: { todos: [...todos], nextId }, // Persisted in session
};

// Reconstruct on session events
pi.on("session_start", async (_event, ctx) => {
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type === "message" && entry.message.toolName === "my_tool") {
			const details = entry.message.details;
			// Reconstruct state from details
		}
	}
});
```
