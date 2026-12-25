# Hooks

A hook runs at a set moment of a session, such as before a tool runs. Trailcam ships some hooks, and you can add your own.

`/hooks` lists every hook with its switch and when it last fired. Choose one to see its settings and turn it on or off. The list can only be answered at the terminal Trailcam runs in.

## The two files

| File                                           | Whose      | Who changes it     |
| ---------------------------------------------- | ---------- | ------------------ |
| `trailcam-hooks.yml`, in the installed package | Trailcam's | Only a release     |
| `~/.trailcam/agent/hooks.yml`                  | Yours      | You and `/hooks`   |

With a [profile](home.md), `hooks.yml` is in that profile's agent folder. `/hooks` shows the path. Trailcam reads a changed file again on the next event, so switches and commands need no restart. A new module (`file`) loads in the next session or started agent.

```yaml
version: 1

trailcam: # the hooks that ship with Trailcam
  secret-guard: on
  config-guard: off

hooks: # your own hooks
  - name: daily-cleanup
    when: session-start
    match: startup
    run: python3 ~/.trailcam/agent/hook-scripts/cleanup.py
    timeout: 10
    if-it-fails: continue
    settings:
      keep-days: 7
  - name: my-code-hook
    file: ~/.trailcam/agent/hook-scripts/my-hook.ts
```

Under `trailcam`, a hook is `on`, `off`, or a list of its settings. Settings can include `switch: off`.

## Shipped hooks

| Name           | What it does                                                         | Starts |
| -------------- | -------------------------------------------------------------------- | ------ |
| `secret-guard` | Blocks passwords and keys in tool calls                              | On     |
| `config-guard` | Blocks edits to lint, formatter, type-check and commit-hook settings | On     |
| `ticket-guard` | Requires a ticket on pull requests, for the repos you chose          | On     |

See [Built-in guards](guards.md) for what they check.

### ticket-guard settings

```yaml
trailcam:
  ticket-guard:
    repos:
      my-company/*: required
      my-company/website: no
    in-title: refuse
    ask: off
```

| Setting    | Meaning                                                                                                                                     |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `repos`    | `required` or `no` for `owner/name`, or for all of an owner's repos with `owner/*`. The exact repo wins                                     |
| `in-title` | `refuse` keeps ticket ids out of titles in the repos that need a ticket. Linear closes a ticket when a pull request with its id in the title merges |
| `ask`      | `off` stops the question about repos that are not in the list. "Never ask again" sets it                                                    |

The answers to its question are saved here. Remove a line to be asked again.

## Your own hooks

| Key           | Meaning                                                                                                                                  |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `name`        | Required, and different for each hook                                                                                                    |
| `run`         | A Bash command. A hook has either `run` or `file`                                                                                        |
| `file`        | A `.ts` or `.js` module that loads as an extension. A relative path starts at the folder of `hooks.yml`                                   |
| `when`        | The moment a `run` hook runs at                                                                                                          |
| `match`       | A regular expression on the tool name, on why the session started (`startup`, `resume`, `compact`), or on `manual` or `auto` compaction |
| `timeout`     | Seconds. At most 29, and 1.8 for `session-end`                                                                                           |
| `if-it-fails` | `continue` (the default) or `block`: what happens when the command fails or runs out of time                                             |
| `settings`    | Your own values, added to the JSON the command reads                                                                                     |
| `switch`      | `off` keeps the hook in the file without running it                                                                                      |

| `when`           | It runs                                                       | Started agents |
| ---------------- | ------------------------------------------------------------- | -------------- |
| `session-start`  | when a session starts, resumes or is compacted                | No             |
| `message`        | when you send a message                                       | No             |
| `before-tool`    | before a tool runs, and can stop it                           | Yes            |
| `after-tool`     | after a tool worked                                           | Yes            |
| `reply`          | when the agent finishes a reply, and can send it back once    | No             |
| `before-compact` | before a compaction                                           | No             |
| `session-end`    | when the session ends                                         | No             |

"Started agents" are the ones started by `task`, by eval's `agent()` or by another agent, and those woken again later. A module sees only `tool_call` and `tool_result` there. In the main session it sees every extension event.

`match` ignores upper and lower case. Plain names, such as `bash|edit`, must match the whole name.

### What a command reads and answers

A command reads one line of JSON on standard input: `session_id`, `cwd`, `hook_event_name`, `transcript_path`, your `settings`, and the event's own values, such as `tool_name` and `tool_input`. The names are the ones Claude Code uses, so its scripts work unchanged: `hook_event_name` is `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Stop`, `PreCompact` or `SessionEnd`, and `tool_name` is `Bash`, `Edit`, `Glob`, `Grep`, `Read` or `Write`, or Trailcam's own name for any other tool. It runs with the environment Trailcam was started with, plus `CLAUDE_PROJECT_DIR`.

- Exit code 0 lets things continue. Exit code 2 blocks, with standard error as the reason.
- JSON on standard output can hold `decision: "block"` with a `reason`, or `hookSpecificOutput` with `additionalContext`, `permissionDecision` or `updatedToolOutput`.

## Approval

Your own hooks run only after you approve `hooks.yml` and the script files they name, as they are now:

```sh
trailcam trust ~/.trailcam/agent/hooks.yml
trailcam trust ~/.trailcam/agent/hook-scripts/cleanup.py
```

After any change to one of these files, including a switch changed in `/hooks`, approve it again. A script a command names but that does not exist keeps its hook from running. Files a script loads itself are not checked. See [extension trust](extension-trust.md). The shipped hooks need no approval.

## A broken file

When `hooks.yml` has a mistake, Trailcam shows the file and the line to fix. Until then the shipped hooks keep the last good switches and settings, from the copy in `hooks.last-good.yml` beside it, and your own hooks do not run.

`--no-extensions`, `--no-tools` and `--trusted-extension` turn all hooks off, the shipped ones included.
