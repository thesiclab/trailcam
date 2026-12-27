Persistent bash 5.3. Each call starts in the session cwd with `set -e` off{% if hasPty %}; `pty` = interactive{% endif %}.
Internal URIs work as paths for builtins/coreutils, redirects, globs.
Coreutils and common tools (`rg`, `fd`, `sd`, `jq`, `ast-grep`, `sponge`, `watchexec`…) are builtins ahead of PATH; `type <name>` tells which one runs.
Run finite commands directly (default deadline {{defaultTimeoutSec}}s); use `cmd &` only to get the foreground back at once. Each surviving job gets a `proc://` ID, even after `nohup`/`disown`.
{% if strictJobScope %}Unnamed work needs a finite deadline here, including `&`; set `timeout` for long jobs.{% else %}An omitted `timeout` limits the foreground command, not the children it leaves; set one for a finite background job.{% endif %}
`notify` (regex) sends you matching output lines of a backgrounded command{% if hasLaunch %} or a service{% endif %}; it does not background the call. Match only lines you'd act on: too many matches switch it off.
Do not truncate output by habit: the result is summarized and saved as an artifact.
{% if approvalPatternsActive %}
`bash.patterns` allow rules auto-approve only one plain, parseable command. These force a prompt: unquoted `|`, `;`, `&`, `<`, `>`, `(`, `)`, `{a,b}`, `#` comments or line breaks; `$` expansions (`$VAR`, `${…}`, `$(…)`, `$((…))`) or backticks outside single quotes; a `!`/`time` prefix; a glob in the command name{% if allowCompoundCommands %}. Exception: a one-line `&&` chain of literal commands that each match an allow rule (no globs, leading `~`, `cd`/`export`/other shell-state builtins, or `sh`/`env`/`sudo`-style wrappers){% endif %}. `$'…'` counts as literal. Prefer separate or parallel calls over pipes, loops and redirects; pass multi-line text single-quoted, not via heredoc or `$(…)`.
{% endif %}
{% if hasLaunch %}
Long-lived services:
- `name` starts a supervised server; `ready` waits for its startup (`log` and `port` must both match if both are given). No command `timeout`; pty defaults true.
{% if canManageServices %}
- `o2ctl services add <name> <pid|%job>` adopts a job you intentionally backgrounded; NEVER adopt another tool's self-managed daemon. Status, logs, restart, stop, detach: `o2ctl services --help`.
{% endif %}
{% endif %}
{% if hasMcpMount %}
MCP servers, for this session only: `o2ctl mcp mount <name> -- <cmd> [args]` or `--url <url>`; the name alone connects a configured but disabled server. Its tools are announced once mounted; an OAuth server opens its login page for the user, and the call waits. The rest: `o2ctl mcp --help`.
{% endif %}
{% if timedPromotion %}
A non-`pty` command still running after {{autoBackgroundSeconds}}s returns a job ID.
{% endif %}
{% if ovnfs %}

Need a second copy of a folder, for a risky experiment, another branch, or tests beside the user's work? Use an ovnfs checkout, not `git worktree add`, `git clone` or `cp -r`, unless the user asks for those:
- `cd <folder> && {{ovnfs}} new --name <name>` (lowercase a-z0-9._-) prints the path of the copy: the folder as it is now, with uncommitted edits, untracked files and build folders. `--rev <rev>` starts the tracked files at a commit or branch instead, without those edits.
- Work and commit in that path. `{{ovnfs}} diff <name> [-p]` lists your changes.
- `{{ovnfs}} land <name>` copies your commits onto the folder's branch and keeps the folder's own uncommitted edits. Commit everything in the copy first. If the branch moved, add `--rebase`. If files conflict, add `--markers`, resolve them in the folder and land again.
- User wants uncommitted edits instead of commits? `{{ovnfs}} apply <name>`. If that conflicts, `{{ovnfs}} pull <name>` marks the conflicts in the copy; resolve them there and apply again.
- `{{ovnfs}} rm <name>` deletes the copy with everything not landed or applied. `{{ovnfs}} ls` lists copies; `{{ovnfs}} help` has the rest.

{% endif %}
{% if reportIssue %}
When a tool's output doesn't match its description, run `report_issue '<tool-name>: <concise description>'`. False alarms are fine. Leave out names, hosts, IDs and secrets.
{% endif %}
Need a job's outcome? Use `wait`, not a `sleep` or `pgrep` loop. A build lock? Run the build; let it wait on the lock.
