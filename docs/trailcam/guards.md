# Built-in guards

The guards run in the main session and in every agent it starts. Turn `secret-guard`, `config-guard` or `ticket-guard` off and on with `/hooks`, or in [`hooks.yml`](hooks.md). They start on.

- **Tool input:** Trailcam blocks tool calls that contain recognizable credentials. Read secrets from the secret store inside the command that needs them instead of putting them in the call. Its switch is `secret-guard`.
- **Config protection:** Trailcam blocks writes and edits to common lint, formatter, type-checker, and commit-hook configs. It also checks shell commands for common ways of writing those files. Reading them is allowed, and CI workflows are not protected. Its switch is `config-guard`.
- **Tickets on pull requests:** Trailcam checks that a pull request names a ticket when it is opened or merged, in the repos where you want one. Its switch is `ticket-guard`. See below.
- **Tool output:** Trailcam replaces recognizable credentials in text results with `[redacted:<kind>]`. Hashes and ordinary text remain readable. Text parts over 2,000,000 characters are not scanned.
- **Spawned agents:** Set `subagents.model` in Tasks settings to `provider/model-id` or `provider/model-id:level`. It applies to `task`, batch tasks, and eval's `agent()` and `workpool()`. Leave `model` and `effort` out of calls and change the setting to pick a different model. A blank setting (the default) leaves normal model selection in place.

The credential and shell checks recognize specific shapes and commands. They are not a substitute for keeping secrets out of tool inputs and outputs or controlling access to files.

## Tickets on pull requests

The first time a pull request is opened or merged in a repo without an answer, Trailcam asks you whether pull requests there need a ticket: in this repo, in all of this owner's repos, no, or never ask again. Only the person at the terminal can answer, also when a started agent opens the pull request. The answer is saved in [`hooks.yml`](hooks.md#ticket-guard-settings) and applies to the same call. Without a screen, or when you dismiss the question, the pull request goes through.

- **What counts as a ticket:** a GitHub issue (`#123`, `owner/name#123` or its address) or a Linear or Jira id (`ABC-123`) in the title, the body or the branch name. In a branch name the id can be in lower case. Trailcam does not look the ticket up.
- **What is checked:** `gh pr create` and `gh pr merge` in shell commands, and tools of a tool server whose names end in `create_pull_request` or `merge_pull_request`. Text that only mentions the command, `--help` and `--dry-run` pass.
- **Merging:** Trailcam reads the pull request with `gh`. If that fails in a repo that needs a ticket, the merge is refused.
- **Which repo:** `-R` or `--repo`, else the remote address stored in the folder the command runs in. If Trailcam cannot tell and any repo needs a ticket, it refuses and asks for `-R`.
