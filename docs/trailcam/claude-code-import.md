# Bring your Claude Code setup to Trailcam

The import copies your Claude Code setup into your own Trailcam files. It keeps no link back: afterwards nothing is read from Claude Code's folder, and that folder is never changed.

```sh
trailcam import claude-code --dry-run  # show the plan and write nothing
trailcam import claude-code            # show the same plan, then answer y to apply
trailcam import claude-code --re-sync  # copy what changed since (the same as importing again)
trailcam import claude-code --undo     # show what goes, then answer y to remove it
```

In the interactive UI, use `/import`, `/import --dry-run` or `/import --undo`. A first interactive launch with a Claude Code home also offers to review the setup. Nothing is applied without your answer. Importing doesn't install software, start servers, run hooks or log in. Restart Trailcam after applying.

Run it from your main project: the memory folder that is copied belongs to the project you are in.

## What goes where

`~/.trailcam/agent` is the agent folder of the default profile.

| Claude Code                                | Trailcam                                                                                                                                                                                        |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hooks in `~/.claude/settings.json`         | Entries in `~/.trailcam/agent/hooks.yml`                                                                                                                                                        |
| Hook scripts in `~/.claude`                | Copied to `~/.trailcam/agent/hook-scripts/`; the command points to the copy. Scripts elsewhere stay where they are.                                                                             |
| `~/.claude/CLAUDE.md`                      | Copied to `~/.trailcam/agent/AGENTS.md`. Text it includes with `@file` from Claude Code's folder becomes part of the copy.                                                                      |
| Skills, commands and agents in `~/.claude` | Copied to the same folders in `~/.trailcam/agent`. A command in a subfolder gets a `:` in its name, such as `group:review` (a `-` on Windows). Agents are rewritten with Trailcam's tool names. |
| Your own MCP servers in `~/.claude.json`   | Entries in `~/.trailcam/agent/mcp.json`                                                                                                                                                         |
| The project's memory folder                | Copied to `~/.trailcam/agent/memory/`. In that project its `MEMORY.md` goes to the model, up to 200 lines or 25 KiB, with Essence on or off. Another project's memory gets a subfolder.         |
| `model`                                    | `modelRoles.default` in `config.yml`                                                                                                                                                            |
| `permissions` for a whole tool             | `tools.approval` in `config.yml`                                                                                                                                                                |
| `ask` rules for a file or folder           | `tools.restrictedFolders` in `config.yml`, together with Claude Code's credentials file, which is never opened                                                                                  |

## What stays yours

Something you already have in Trailcam always wins. The plan shows it as `KEEP` and says what is different. A copy you edited is yours too: a later import leaves it alone.

## Hooks

- These Claude Code events are supported: `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Stop`, `PreCompact` and `SessionEnd`. Hooks for other events stay with Claude Code, and the plan lists them.
- Only shell commands are imported. `timeout` and `onFailure` are kept.
- A copied script can load other files. The import finds the ones it names beside it and copies them too, but it can't find every file. **Look at the copied scripts before you approve the hooks.** The plan also names copies that still mention Claude Code's folder.
- A hook that Trailcam or Essence already has, by name or by an identical script, isn't installed. A copy goes to `~/.trailcam/agent/hooks-archive/`, and the import tells you. Set up Trailcam's own version in [`hooks.yml`](hooks.md).
- Variables from `env` that point to another variable (`${NAME}`) or hold a folder (`*_DIR`) are set inside each imported hook. Other values aren't copied, because they can be secrets. Export those before you start Trailcam.

## What is left out

`SKIP` gives the reason. Look at every skipped permission before you switch: Trailcam doesn't enforce it.

- Permission rules for part of a tool, such as `Bash(rm:*)`. A whole-tool allow for that tool isn't imported either.
- Whole-tool grants that would allow more in Trailcam, such as `Read`, which also opens web addresses.
- MCP servers with a literal key. Use `${NAME}` or `Bearer ${NAME}` in Claude Code and import again. Servers that run from Claude Code's folder, and servers for one project only, aren't copied either.
- Commands, skills and agents with options Trailcam doesn't have, or with shell commands inside the text.
- `statusLine` and settings with no equivalent.

## Claude Code files inside a project

They belong to the project. The import never copies or changes them.

- Trailcam reads `CLAUDE.md`, `.mcp.json`, `.claude/CLAUDE.md`, `.claude/commands` and `.claude/skills` from the project itself.
- `.claude/settings.json`, `.claude/settings.local.json` and `.claude/agents` **don't apply in Trailcam**. The plan names the ones it finds, and lists their `deny` and `ask` rules separately, because those don't protect you in Trailcam.

## Approval

Importing doesn't approve anything that runs. Hooks and MCP servers start only after you approve them. Trailcam asks about each hook, with the scripts it names, in a popup; see [Hooks](hooks.md#approval). For MCP servers it is `mcp.json`; see [extension trust](extension-trust.md).

## Undo

`--undo` removes the copies, entries and settings the import wrote. What you changed after the import stays, and the plan lists it. It covers every project you imported from. The import keeps what it needs for this in `claude-code-copies.json` in the agent folder: file fingerprints, the hook and server entries and the settings it wrote.

## Claude Code format references

Official documentation for [settings](https://code.claude.com/docs/en/settings), [hooks](https://code.claude.com/docs/en/hooks), [permissions](https://code.claude.com/docs/en/permissions), [MCP](https://code.claude.com/docs/en/mcp), [memory](https://code.claude.com/docs/en/memory), [skills](https://code.claude.com/docs/en/skills) and [subagents](https://code.claude.com/docs/en/sub-agents).
