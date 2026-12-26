# Built-in guards

The guards run in the main session and in every agent it starts. They work with or without [Essence](essence.md). Those with a switch are turned off and on with `/hooks`, or in [`hooks.yml`](hooks.md). They start on, except `ai-credit`. A switch changed by editing the file takes effect after you [approve it](hooks.md#approval).

- **Tool input:** Trailcam blocks tool calls that contain recognizable credentials. Read secrets from the secret store inside the command that needs them instead of putting them in the call. Its switch is `secret-guard`.
- **Config protection:** Trailcam blocks writes and edits to common lint, formatter, type-checker, and commit-hook configs. It also checks shell commands for common ways of writing those files. Reading them is allowed, and CI workflows are not protected. Its switch is `config-guard`.
- **Deleting repositories:** Trailcam blocks shell commands that delete a GitHub repository: `gh repo delete`, and a `DELETE` request to the repository with `gh api`, `curl` or `wget`. Deleting something inside a repository, such as a branch or a label, is allowed. A command that names no owner, or that Trailcam cannot read and that could delete a repository, is blocked too. To allow your own accounts, list them under `allow`. Its switch is `repo-delete-guard`.

  ```yaml
  trailcam:
    repo-delete-guard:
      allow: [my-account]
  ```

- **The same agent twice:** Trailcam blocks a `task` call that starts an agent with the name or the brief (a `.md` file the task names) of one that the same agent started and that is still running, or that uses one name or brief twice. Its switch is `spawn-guard`.
- **Unfinished work:** a reply in the main session must name each background agent or job that the agent started and that failed or was cancelled since the last reply. Otherwise the reply goes back once to be corrected. What the reply says about the work is not judged. Until the same agent or command completes, or you leave the session, a hidden note with each message you type names that work and the open todo items. Its switch is `unfinished-work`.
- **AI credit:** Trailcam blocks co-author lines that name an AI tool, and "Generated with" lines, in commit messages and in pull request titles and bodies. It reads text in the command, in a heredoc and in a file the command names. It starts off. Its switch is `ai-credit`.
- **Tickets on pull requests:** Trailcam checks that a pull request names a ticket when it is opened or merged, in the repos where you want one. Its switch is `ticket-guard`. See [below](#tickets-on-pull-requests).
- **Tool output:** Trailcam replaces recognizable credentials in text results with `[redacted:<kind>]`. Hashes and ordinary text remain readable. Text parts over 2,000,000 characters are not scanned.
- **Spawned agents:** Set `subagents.model` in Tasks settings to `provider/model-id` or `provider/model-id:level`. It applies to `task`, batch tasks, and eval's `agent()` and `workpool()`. Leave `model` and `effort` out of calls and change the setting to pick a different model. A blank setting (the default) leaves normal model selection in place.

The credential and shell checks recognize specific shapes and commands. They are not a substitute for keeping secrets out of tool inputs and outputs or controlling access to files.

[`build-rules`](hooks.md#build-rules) is a shipped hook that starts off. It asks for a real issue before a build and a separate review before it ships.

## Tickets on pull requests

The first time a pull request is opened or merged in a repo without an answer, Trailcam asks you whether pull requests there need a ticket: in this repo, in all of this owner's repos, no, or never ask again. Only the person at the terminal can answer, also when a started agent opens the pull request. The answer is saved in [`hooks.yml`](hooks.md#ticket-guard-settings) and applies to the same call. Without a screen, or when you dismiss the question, the pull request goes through.

- **What counts as a ticket:** a GitHub issue (`#123`, `owner/name#123` or its address) or a Linear or Jira id (`ABC-123`) in the title, the body or the branch name. In a branch name the id can be in lower case. Trailcam does not look the ticket up.
- **What is checked:** `gh pr create` and `gh pr merge` in shell commands, and tools of a tool server whose names end in `create_pull_request` or `merge_pull_request`. Text that only mentions the command, `--help` and `--dry-run` pass.
- **Merging:** Trailcam reads the pull request with `gh`. If that fails in a repo that needs a ticket, the merge is refused.
- **Which repo:** `-R` or `--repo`, else the remote address stored in the folder the command runs in. If Trailcam cannot tell and any repo needs a ticket, it refuses and asks for `-R`.

## The pull request helper

The agent that [`pr-opened`](hooks.md#pr-opened) starts has a guard of its own. It applies to that agent only, and also when `pr-opened` is switched off while the agent runs.

- **Tools:** it can read, search, edit and write files, run shell commands and wait. It has no tool servers and cannot start other agents.
- **Git:** it can commit files it names, merge the base branch into its own, and push to the branch of its pull request. Forced pushes, other branches, deleting branches, rewriting commits, and skipping commit hooks or signing are refused. So is adding or committing a file whose name looks like a secret, such as `.env` or `server.pem`.
- **GitHub:** it can read, and write comments on its own pull request. Merging, approving, closing, editing and deleting are refused.
- **Unreadable commands:** a command whose words Trailcam cannot read is refused.

The guard reads the command, not the scripts and tests that the command runs. Protect your main branch on GitHub as well.
