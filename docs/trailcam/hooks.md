# Hooks

A hook runs at a set moment of a session, such as before a tool runs. Trailcam ships some hooks, and you can add your own.

`/hooks` lists every hook with its switch and when it last fired. Choose one to see its settings and turn it on or off. The list can only be answered at the terminal Trailcam runs in.

## The two files

| File                                           | Whose      | Who changes it     |
| ---------------------------------------------- | ---------- | ------------------ |
| `trailcam-hooks.yml`, in the installed package | Trailcam's | Only a release     |
| `~/.trailcam/agent/hooks.yml`                  | Yours      | You and `/hooks`   |

With a [profile](home.md), `hooks.yml` is in that profile's agent folder. `/hooks` shows the path. Trailcam reads a changed file again on the next event, so changes need no restart. New and changed hooks first need your [approval](#approval).

```yaml
version: 1

trailcam: # the hooks that ship with Trailcam
  secret-guard: on
  config-guard: off
  repo-delete-guard:
    allow: [my-account]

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

| Name                  | What it does                                                               | Starts                 |
| --------------------- | -------------------------------------------------------------------------- | ---------------------- |
| `secret-guard`        | Blocks passwords and keys in tool calls                                    | On                     |
| `config-guard`        | Blocks edits to lint, formatter, type-check and commit-hook settings       | On                     |
| `protected-files`     | Asks you before an agent changes a file you listed                         | On, with an empty list |
| `notes-guard`         | Asks you before an agent writes notes elsewhere or changes its own rules   | On                     |
| `ai-credit`           | Blocks AI credit lines in commits and pull requests                        | Off                    |
| `repo-delete-guard`   | Blocks deleting GitHub repositories, except in the accounts you allow      | On                     |
| `spawn-guard`         | Blocks starting the same agent twice                                       | On                     |
| `builder-time-limit`  | Pauses an agent that builds for 30 minutes, until you were told about it   | On                     |
| `second-review`       | Blocks a second review of a pull request that is not merged yet            | On                     |
| `unfinished-work`     | Sends back a reply that does not name work that failed or was cancelled    | On                     |
| `ticket-guard`        | Requires a ticket on pull requests, for the repos you chose                | On                     |
| `build-rules`         | Requires a real issue before a build and a separate review before it ships | Off                    |
| `foreman`             | Weighs whether an extra test or check is worth its time                    | Off                    |
| `pr-opened`           | Starts an agent that gets a new pull request ready to merge                | Off                    |
| `essence-brush-rules` | Checks edits to Essence's landscape and brush pages                        | On, when Essence is on |

See [Built-in guards](guards.md) for what the guards check.

### notes-guard

A note is a `.md` file, or a `.txt` file whose text the agent wrote itself: with the write or edit tool, `echo`, `printf` or a heredoc. A command's output, a copied `.txt` file and lists that programs read, such as `requirements.txt`, `CMakeLists.txt` and `robots.txt`, are not notes. An agent may create and change notes in these places:

- the `sketchbook`, `landscapes`, `cards`, `strokes` and `brushes` folders of your [Essence](essence.md) store
- the system's temporary folder and `tmp` in your home folder, except with a shell command that makes a link or has `..` in a path. Texts on their way to GitHub go in `trailcam-drafts` in the system's temporary folder
- a git repository or worktree, also one that the same command clones or creates. The Essence store is never free for this reason

A popup asks you about the changes below. **No**, Enter alone and closing the popup refuse. Only the person at the terminal can answer, also when a started agent asks. Without a person at the terminal, such as with `-p`, the answer is no.

The line **Why** is the agent's own reason, which Trailcam does not check and cuts at about 300 characters. A call with a reason under 8 words goes back to the agent once, to say why; after that the popup shows whatever reason it gives. Without any reason the line is "the agent gave no reason". A call that cannot carry one, such as a call from eval, shows that at once.

**Allow this one change** covers that change only:

- **The always page and the portrait** of your Essence store, `always.md` and `portrait.md`. Deleting, moving and `git checkout` ask too.
- **A skill:** `SKILL.md` and the other `.md` files in its folder, in every place Trailcam loads skills from, in repositories and in your own folders. Deleting, moving and copying files into the skill ask too, also with a pattern or a whole folder. A `git checkout` that does not name the skill does not ask.
- **A file that agents load as instructions**, such as `AGENTS.md`, `CLAUDE.md`, `.cursorrules`, a file in `.claude/rules`, or a name in your `contextFiles.extra` setting. `SYSTEM.md`, `RULES.md` and similar names count only in the folders Trailcam loads them from, such as `.omp`, `.agents` and your agent folder. Deleting or moving these files does not ask. In the two temporary folders these files are free too, except in a git checkout or worktree that has a remote or that the same command makes.
- **A rule for the agent in Essence.** A note for the scrapbook that holds such a rule is always refused, without a question. Before a text is saved in the Essence folders above, by an Essence tool or directly, a model at your chat provider and address reads the added text. Set `modelRoles.notes-guard` in your own settings, or it uses `smol`, then `default`, then the chat model if no role is set. An unavailable selection skips the check with the usual warning. When a page that exists is changed, the model reads the whole lines that are reworded or removed, as they were and as they will be: for `replace` of `essence_save`, the edit tool, the write tool, and a command that is nothing but a `sed -i` or `perl -pi` that replaces plain words in one file. For any other command, and an edit whose result is not known beforehand, it reads the added text only, and of an edit with fields of two formats all of them. An edit made for an older read of the page goes back to the agent, to read the page again. A `replace` of `essence_save` is saved only while those lines are still the same. When it tells the agent how to behave with you, or who it is, you are asked. Facts, product decisions, steps and technical traps are saved without a question. Known secrets and secret-shaped values are hidden from the model, and of a text over 24,000 characters it reads the start and the end. For a local Ollama chat, a model in Ollama's cloud does not read it, and with `models.offline` on none there does. Without a usable answer within 5 seconds the text is saved, and you are told once per session.

**Allow this file for this session** covers that file for that agent until its session ends:

- **Any other file of the Essence store** outside the five folders. Deleting and moving ask too.
- **A note anywhere else**, new or old. Deleting it, or giving it another name or folder, does not ask.

A file that you also list in `protected-files` asks once per change, not twice.

The hook covers the write, edit, `ast_edit`, Essence and managed-skill tools, and the shell commands that [`protected-files`](guards.md#files-you-protect) reads, such as redirections, heredocs, `tee`, `cp`, `mv` and `sed -i`. It fills in shell variables that the command sets or the environment holds; a path it still cannot read is not judged. Trailcam's session files, `local://` files, saved tool output and what you type yourself are not notes. It judges by file type and place, so a script can still write elsewhere.

### builder-time-limit

When an agent that another agent started has worked for 30 minutes, its next step waits. Its session and its work stay as they are. The main agent is asked to look at the work and to tell you what is done, what is left and how long that takes. The builder goes on only after a reply or a question form that names it, followed by a message to it.

- If you wrote in the chat or answered a form after that report, the builder gets the full time again. If the main agent decided alone, because the work is almost finished, the builder gets 5 minutes and is then paused again.
- If the main agent cannot report, a popup asks you instead. That happens when it waits for that builder, or when another started agent started the builder. The popup also comes when the main agent has not reported 5 minutes after the pause, and closes when the report arrives. **5 more minutes** is selected when the popup opens, so Enter alone gives only that. Closing the popup gives the same. **Let it go on** gives the full time. **Stop it** makes the builder finish and report.
- A builder is a started agent that has the edit tool. Reviewers and scouts are not paused. Neither are the `pr-opened` helper and your own `/tan` copies.
- Answer in the main chat. A message you type to the builder itself does not let it go on.
- The setting `task.maxRuntimeMs`, which is off by default, keeps counting during a pause and can end the builder's run.
- The pause comes between two steps, and a builder can always hand over its result. A shell command that is already running goes on, unless it calls a Trailcam tool such as `ast_grep`: then it waits at that call.
- Time a builder spends waiting for its own helpers counts as work.
- When the main agent waits for two or more paused builders at once, the popup comes after 5 minutes. If it reported before that wait, no popup comes. With `wait.idleTimeout: none` the wait then lasts until a message arrives, so write in the chat to end it.
- Without a person at the terminal, such as with `-p`, nothing is paused.

```yaml
trailcam:
  builder-time-limit:
    minutes: 30
    extra-minutes: 5
```

### build-rules

Turn it on with `/hooks`, or with `build-rules: on` under `trailcam`, which you then [approve](#approval). It checks two things.

**Before a build: a real issue.** At an edit in a git repository and at every commit, in the main session and in started agents, the branch name must hold the id of an issue that exists:

- A number, as in `523-hook-files`, is looked up in the GitHub issues of the repository's remotes with `gh`. A pull request is not an issue.
- Letters and a number, as in `eng-123-login`, is looked up in Linear through the Linear MCP server you connected to Trailcam.

Without a real id the edit or commit is stopped, and the agent is told what to do. A found issue is remembered for the session. When a lookup fails (no network, no Linear connection, `gh` missing or not signed in), the work goes on, the agent and you are told that the issue was not checked, and Trailcam tries again after a minute. Files outside a git repository are not checked. Files written by a shell command are checked when they are committed.

**Before it ships: a separate review.** When a reply of the main session hands over an install line or asks to ship, a reviewer must have finished a review of that branch. Otherwise the reply goes back to the agent once, with the reason. It stays in the chat, and the agent says below it how the review ended and what changed. `trailcam -p` prints only the last reply, so there the agent writes the whole reply again. A branch counts as reviewed when all of this is true:

- A started agent whose type is `reviewer`, or ends in `-reviewer`, read the branch's changes with `git diff`, `git show`, `gh pr diff` or a `pr://` diff.
- Its run ended as completed, not failed or stopped.
- It never edited that branch, in this session or an earlier one. Agents are told apart by name.

Fixes made after the review need no second one. A branch that changes only documentation needs none. The hook knows that a review was finished, not what it found.

Who edited and who reviewed each branch is kept in `build-rules.json` in the agent folder, for 90 days after the last change. Work done while the hook was off is not in it. Undo, backup and monitoring are not checked.

### foreman

Turn it on with `/hooks`, or with `foreman: on` under `trailcam`, which you then [approve](#approval). It starts with your next session. The agent then has a `foreman` tool, and asks it during a build before it adds a test or an extra check that nobody asked for.

A model weighs what the check is, what it is applied to and how important that is, how much time it adds, how bad the failure would really be, and whether another check already catches it. It answers within two minutes, and the chat of the agent that asked shows one line: do it, smaller or skip it, with the reason.

- **After a yes** the agent goes ahead with a small test of what it just changed. It is told to ask you first about anything bigger, such as another round of testing or a security check.
- **You decide.** When you ask for a test or overrule the foreman, the agent passes on your words and nothing is weighed. The line shows those words. Trailcam does not check them.
- **A new test file** in a git repository is stopped until the foreman has cleared it, when the agent writes it with a file tool or a shell command that [`protected-files`](guards.md#files-you-protect) reads. Trailcam knows a test file by its name, such as `a.test.ts`, `a_test.go`, `test_a.py` or `ATest.java`. Changing a test file that exists is not stopped. A shell command whose path has a wildcard character or an unknown variable is not judged.
- **Agents that a chat starts** share what was cleared: a file cleared for the chat or for one of its agents is cleared for all of them.
- **Checks run as commands** are not recognized. There it depends on the agent asking.
- **Without an answer** in time, or without a usable model, the build goes on under the normal rules.
- **The model** is `modelRoles.foreman` in your own settings, or `smol`, then `default`, then the chat model if no role is set, always at your chat provider and address. It reads the request and your last message, with known secrets and secret-shaped values hidden.

The foreman stays out of `/tan` chats. An agent whose tools are limited to a list without `foreman`, and the pull request helper, are not stopped.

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

| Setting    | Meaning                                                                                                                                             |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `repos`    | `required` or `no` for `owner/name`, or for all of an owner's repos with `owner/*`. The exact repo wins                                             |
| `in-title` | `refuse` keeps ticket ids out of titles in the repos that need a ticket. Linear closes a ticket when a pull request with its id in the title merges |
| `ask`      | `off` stops the question about repos that are not in the list. "Never ask again" sets it                                                            |

The answers to its question are saved here and apply at once. To be asked again, remove a line and [approve](#approval) the change.

### pr-opened

When a tool call opens a pull request on GitHub, Trailcam starts the agent `pr-helper` in the background. It waits for the checks, fixes failures on that branch, answers review comments, reports that the pull request is ready or what blocks it, and stops. It never merges.

Turning it on in `/hooks` asks which of your models the agent uses, and it stays off without an answer. **Change model** there changes it later. The choice is saved as its only setting:

```yaml
trailcam:
  pr-opened:
    switch: on
    model: provider/model-id
```

- It reacts to `gh pr create` in a shell command and to tools of a tool server whose names end in `create_pull_request`, in the main session and in started agents. A failed call, `--dry-run` and a pull request that already existed do not count.
- One agent starts per pull request in a session.
- The saved model takes priority. If you omit `model` in the file, `subagents.model` applies first, then the first configured user role: `pr-helper`, `task`, then `default`. Role lists may name approved alternatives separated by commas. If none of the selected models is available, a notice says so and nothing starts.
- It works in the folder the pull request was opened from. If that folder has uncommitted changes or is on another branch, a notice says so and nothing starts. Do not edit in that folder while it works.

[Built-in guards](guards.md#the-pull-request-helper) lists what the agent may do. A switch or model you write into the file yourself waits for your [approval](#approval); a choice in `/hooks` applies at once.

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

### A caught answer

When a `reply` hook or one of Trailcam's own checks sends an answer back, the agent is asked to replace only the wrong lines, and Trailcam puts them into the answer.

- The chat shows one answer: the original with the corrected lines. The session file, later turns and a resumed session have it too.
- The caught version is in the tool details beside the chat, with the name of the check or hook.
- If the replacements do not fit, or the agent writes something else instead, the original stays and the agent's text is shown below it. `trailcam -p` prints the same.
- On every later turn the agent is told which version counts: the corrected answer, with the caught one withdrawn; the agent's newer text, if it wrote the correction in another form; or the original, if nothing usable came back. You do not see this note in the chat.
- When several checks and hooks catch the same answer, the agent gets all reasons at once. If one of them is Trailcam's own check, the agent has no tools for that correction.
- A `reply` hook runs on the caught answer and again on the corrected one, then with `stop_hook_active` set to true.
- An answer is sent back at most once. [`build-rules`](#build-rules) is different: it asks for a review, not for a correction.

## Approval

A new or changed hook does not run until you approve it. Trailcam shows a popup with the hook, why it changed, the script files it names and what is new or changed. Choose **Approve** or **Not now**. Closing the popup, or pressing Enter without choosing, is Not now. When a script that a `run` command names is new or changed, the choices are **Approve this version**, **Always allow this script** and **Not now**.

- **Each hook has its own approval.** It covers the hook's entry in `hooks.yml` and the script or module files it names. The other hooks keep running. Switching a hook on or off needs no new approval.
- **Approve** makes the hook run at once, in started agents too. A module joins at your next message or the next tool call.
- **Always allow this script** also approves every later version of the new and changed scripts in that popup, for the hooks of this `hooks.yml`, in every session. Whoever can change such a file then decides what the hook runs. A `file` module does not have this choice: each version needs your approval. A change to the hook's entry in `hooks.yml`, another script, or the script at another path still asks.
- **Not now** leaves it off. Trailcam asks again when the content changes or in the next session.
- **Settings under `trailcam`** that were changed outside Trailcam's own menus and questions ask too. Until you approve them, the last approved settings stay in force in every session.
- **Only you can answer**, at the terminal Trailcam runs in. Agents, extensions and remote guests cannot.

The line **Why** is the reason an agent gave when it changed `hooks.yml` or the script with a file tool or a shell command. Trailcam does not check it. It is kept in `change-reasons.json` in the agent folder, so it also shows in a later session, but only for exactly that content. A call with a reason under 8 words goes back to the agent once, to say why. When Trailcam has no reason, the line says so, and that Trailcam did not see who changed the file. It can still have been an agent.

Without a screen, such as with `-p`, nothing is asked and nothing new runs. Approve in a terminal instead:

```sh
trailcam trust ~/.trailcam/agent/hooks.yml
```

This shows every new or changed hook and setting in the file, with the reason and the scripts, and asks once for all of them. `trailcam trust --list` also shows the scripts you always allow. `trailcam trust --remove` with the same path takes all of the file's approvals back, those included. With the path of a script it takes back the approval of that script, also when you always allow it.

A script a command names but that does not exist keeps its hook from running. Files a script loads itself are not checked.

### The limit

Trailcam stops an agent's file, shell and eval tools when it sees them change the saved approvals or run `trailcam trust`. That check recognizes common ways of doing it, not all of them. Approval decides what Trailcam loads. It is not a sandbox: a program running as your user can still change files, the approvals included. An agent can also remove or switch off your own hooks in `hooks.yml`, because only the shipped hooks keep their approved settings.

See [extension trust](extension-trust.md) for extensions and tool servers, and where approvals are kept.

## A broken file

When `hooks.yml` has a mistake, Trailcam shows the file and the line to fix. Until then the shipped hooks run with their last approved settings, and your own hooks do not run.

`--no-extensions`, `--no-tools` and `--trusted-extension` turn all hooks off, the shipped ones included.
