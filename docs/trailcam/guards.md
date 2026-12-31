# Built-in guards

The guards run in the main session and in every agent it starts. They work with or without [Essence](essence.md). Those with a switch are turned off and on with `/hooks`, or in [`hooks.yml`](hooks.md). They start on, except `ai-credit`. A switch changed by editing the file takes effect after you [approve it](hooks.md#approval).

- **Tool input:** Trailcam blocks tool calls that contain recognizable credentials. Read secrets from the secret store inside the command that needs them instead of putting them in the call. Its switch is `secret-guard`.
- **Config protection:** Trailcam blocks writes and edits to common lint, formatter, type-checker, and commit-hook configs. It also checks shell commands for common ways of writing those files. Reading them is allowed, and CI workflows are not protected. Its switch is `config-guard`.
- **Files you protect:** Trailcam asks you each time before an agent changes a file you listed. Its switch is `protected-files`. See [below](#files-you-protect).
- **Notes:** Trailcam asks you before an agent writes a note outside the places for notes, changes its always page, its portrait, a skill or a file that agents load as instructions, or saves a rule for itself in Essence. Its switch is `notes-guard`. See [Hooks](hooks.md#notes-guard).
- **Deleting repositories:** Trailcam blocks shell commands that delete a GitHub repository: `gh repo delete`, and a `DELETE` request to the repository with `gh api`, `curl` or `wget`. Deleting something inside a repository, such as a branch or a label, is allowed. A command that names no owner, or that Trailcam cannot read and that could delete a repository, is blocked too. To allow your own accounts, list them under `allow`. Its switch is `repo-delete-guard`.

  ```yaml
  trailcam:
    repo-delete-guard:
      allow: [my-account]
  ```

- **The same agent twice:** Trailcam blocks a `task` call that starts an agent with the name or the brief (a `.md` file the task names) of one that the same agent started and that is still running, or that uses one name or brief twice. Its switch is `spawn-guard`.
- **Long builds:** Trailcam pauses a started agent that can edit files after 30 minutes of work, until the main agent told you how it stands. Its switch is `builder-time-limit`. See [Hooks](hooks.md#builder-time-limit).
- **A second review before the merge:** the order for a pull request is one build, one review, one fix, merge, then the second review. Trailcam blocks a `task` call that starts a reviewer (an agent named `reviewer` or ending in `-reviewer`), and a message to a reviewer that has finished, when the pull request to review already had a finished review and is still open on GitHub. It looks that up with `gh`. First reviews, a new try after a review that failed or was stopped, and whatever Trailcam cannot read or GitHub does not answer within 8 seconds go through. It knows only the reviews of the current session. Its switch is `second-review`.
- **Unfinished work:** a reply in the main session must name each background agent or job that the agent started and that failed or was cancelled since the last reply. Otherwise the reply goes back once to be corrected. What the reply says about the work is not judged. Until the same agent or command completes, or you leave the session, a hidden note with each message you type names that work and the open todo items. Its switch is `unfinished-work`.
- **AI credit:** Trailcam blocks co-author lines that name an AI tool, and "Generated with" lines, in commit messages and in pull request titles and bodies. It reads text in the command, in a heredoc and in a file the command names. It starts off. Its switch is `ai-credit`.
- **Tickets on pull requests:** Trailcam checks that a pull request names a ticket when it is opened or merged, in the repos where you want one. Its switch is `ticket-guard`. See [below](#tickets-on-pull-requests).
- **Tool output:** Trailcam replaces recognizable credentials in text results with `[redacted:<kind>]`. Hashes and ordinary text remain readable. Text parts over 2,000,000 characters are not scanned.
- **Spawned agents:** Set `subagents.model` in Tasks settings to `provider/model-id` or `provider/model-id:level`. It applies to `task`, batch tasks, and eval's `agent()` and `workpool()`. Leave `model` and `effort` out of calls and change the setting to pick a different model. A blank setting (the default) leaves normal model selection in place.

The credential and shell checks recognize specific shapes and commands. They are not a substitute for keeping secrets out of tool inputs and outputs or controlling access to files.

[`build-rules`](hooks.md#build-rules) is a shipped hook that starts off. It asks for a real issue before a build and a separate review before it ships. [`foreman`](hooks.md#foreman) also starts off. It weighs whether an extra test or check is worth its time.

## Files you protect

List the files in [`hooks.yml`](hooks.md). This protects your Trailcam settings and the list itself:

```yaml
trailcam:
  protected-files:
    files:
      - ~/.trailcam/agent/config.yml
      - ~/.trailcam/agent/hooks.yml
```

Then [approve](hooks.md#approval) the change. Nothing is listed by default.

- **What you can list:** a file, a folder with everything in it, or a pattern such as `~/work/*.lock`. `**/.env` is that name in any folder. `~` is your home folder, and a relative path starts at the folder of `hooks.yml`. Links are followed.
- **The question:** a popup shows [the agent's reason](hooks.md#notes-guard), the file and the change, or the shell command. **Allow this one change** covers that call only. **No**, Enter alone and closing the popup refuse it. Only the person at the terminal can answer, also when a started agent asks. Without a person at the terminal, such as with `-p`, the change is refused.
- **What asks:** the edit, write and `ast_edit` tools, and shell commands that write or delete a listed file: redirections, `tee`, `cp`, `mv`, `rm`, `ln`, `install`, `rsync`, `truncate`, `dd`, `sed -i`, `perl -i`, `git mv`, `checkout` and `restore` with the file's name, and `trailcam config set` and `reset` when `config.yml` is listed.
- **Long changes:** the popup never cuts the change. The part that touches your file comes first in a long command or edit; Page Up and Page Down show the rest. A change over 100,000 characters is refused.
- **Saving a setting:** when `config.yml` is listed and an agent saves a setting with the write tool, this popup takes the place of the usual settings question, so you are asked once. It shows the old and the new value and hides credentials. A shell command that saves to a `cfg://` address is refused.
- **What does not ask:** reading, and what you do yourself in Trailcam's menus, commands and `!` shell lines.
- **The list:** an agent that shortens it or switches the hook off in `hooks.yml` changes nothing until you approve. With `TRAILCAM_EXTENSION_TRUST=off` there are no approvals, and such a change counts at once.

This is not a security wall. It reads the tool call, not what a program does. It does not catch:

- a script or program that writes the file itself, such as `python3 fix.py`, a formatter or a build
- other commands that write or delete, such as `curl -o`, `patch`, `tar`, `find -delete`, `unlink`, `sponge` and `sd`
- code in the eval tool that writes the file itself
- commands behind `bash -c`, `eval`, `sudo`, `xargs`, `ssh`, `env`, `time`, `nohup`, `timeout` or `exec`, and file names in a variable that neither the command nor the environment sets
- `git rm` and `git clean`, and git commands that do not name the file, such as switching branches, `git pull`, `git stash` or `git apply`
- a write that resolves a merge conflict through a `conflict://` address, and writes to `vault://` addresses
- deleting or moving a folder that holds a file listed by a pattern, such as `rm -rf project` with `**/.env`, or naming such a file with another pattern, such as `rm bun.*` with `~/work/*.lock`
- some commands after `popd`, `cd -`, a `cd` that failed or a `cd` in the background: the guard can look in the wrong folder
- a target named after a redirection, as in `cp a.yml 2>/dev/null config.yml`
- a change through a hard link to the file
- renames and fixes by a language server, tools of a tool server, Cursor's own delete tool, and work merged back from an isolated agent

It can also get in the way or show too much. With a list, a `cp` into a folder you cannot read and `ast_edit` on a `local:/` address are blocked with an error. A write to one database row is shown as if it replaced the whole database.

To keep a file safe from those too, use file permissions or another user account.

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
