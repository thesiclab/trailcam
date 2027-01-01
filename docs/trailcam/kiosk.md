# Work Kiosk

Open **Kiosk** with the tab bar or **Shift+F4**. Each open chat has one named tree or building in the landscape. Click its landmark or name, or use **F7/F8**, to see that chat’s board without switching conversations. **F3** folds the artwork; the names still work. If a closed chat has saved work or unanswered questions, click **Saved chats** or press **S** to browse those boards separately. Press **S** again to return to live chats.

**In flight** and **Waiting on you** sit above **What’s running** and **Finished**. Narrow terminals stack the four sections. Use **↑/↓** to pick a row, **←/→** to pick its action, then **Enter**. Clicking a row opens its first action; clicking an action opens that action. Scroll the wheel to browse rows. **PgUp/PgDn** move eight items at a time; on a long selected question, the wheel and page keys first scroll its text. Local work needs no account or network.

- **In flight** shows tracked work: open plan tasks, tickets, PRs and board waits (including CI). A saved chat contributes its last recorded plan. Explicit references such as `DEMO-24` or `owner/repo#123` connect related work and its actions; similar titles never do.
- **Waiting on you** shows live questions and approval controls in this workspace and direct questions in completed replies, including requests under a decision heading. Examples, quotations, questions the assistant answers itself and machine status reports do not count. Opening a decision reveals its source message and preselects the reply in that chat. For a live dialog the original control takes the answer. Kiosk skips menus with no available choices. If a set of yes/no cards times out, only unanswered cards stay on the board. **Shift+F4** returns to the originating board, retaining its selection and scroll. Opening alone changes nothing; an accepted reply to the selected decision clears it. A message about something else never clears a decision. An interrupted `ask` can be answered as a quoted chat reply after reopening; old permissions are never reissued. Saved discovery stays inside this workspace’s session directory, including a custom `--session-dir`. Questions from a saved terminal chat reopen through the usual resume flow; a chat owned by another window cannot be opened a second time.
- **What’s running** shows the selected chat while it executes, its live helpers, and jobs from its own enabled activity feed. A running helper reported by both its chat and the feed appears once. A plan or ticket marked “in progress” is not evidence of a running job.
- **Finished** shows observed outcomes. **Changed files** is available when the selected chat owns the local diff view, and opens its original per-file diffs; **F7/F8** browse files and **Esc** returns. The board does not add anything to transcript exports or the wall-screen feed.

### Project Manager queue

When the [Project Manager](project-manager.md) is on, **P · Project Manager** appears below the sections. Press **P** or click it to open the queue, in the order it is worked on. The selected request shows its owner, next step, holds, open questions and verified results. **↑/↓** picks a request, **←/→** picks an action, **Enter** runs it and **Esc** returns to Kiosk.

You can move a request, hold or resume it, limit new starts to it, and answer its questions. An answer opens an input and then asks you to confirm it. The board cannot grant work; use `/pm grant` for that. As with the typed commands, resuming a request, changing the limit or answering a question can let work you already granted start.

A move, hold, resume or limit is refused if the queue changed since the board was drawn; the board then shows the new queue. An answer is refused only if its own question changed, closed or was answered meanwhile. The board is hidden in shared sessions.

### Optional work sources

The tab reads your **enabled** local `/kiosk` activity directory using the v2 scope and freshness rules below. It does not enable publishing. A feed file appears on a live board only when its opaque publisher ID matches the ID reported by that chat over the private workspace connection. Standalone board records must share explicit work references with a chat task to appear; matching a title or sharing a directory is not evidence of ownership. To include a separately configured work board, put `work-kiosk.json` in your agent directory, owned by you and not writable by others. Example (fictional account and origin):

```json
{
  "origin": "https://board.example.invalid",
  "repositories": { "demo": "example/demo" },
  "linear": { "DEMO": "example" }
}
```

Only while Kiosk is open, Trailcam reads `/api/inflight` and `/api/tasks` at that origin. No chat data, credentials or cookies are sent; redirects are refused. An API response with `show: false` stays hidden. Authentication, hours, filtering and ticket fetching remain the board’s responsibility. The optional mappings turn short repo names and ticket prefixes into accurate links; there is no default owner or workspace. Without `origin`, mappings still apply to local work. Remove `origin` to stop board requests. Source failures appear on the page without stopping local chat navigation.

## The kiosk feed

Show what the running Trailcam session is doing on a wall screen, dashboard or status page.

When it is on, the interactive session writes its background activity (task workers, shell jobs and evaluations) to a directory you name. A separate reader, such as a kiosk page, reads the files there. Off by default.

## Commands

| Command | Does |
| --- | --- |
| `/kiosk` | Show whether the feed is on, what it publishes and where |
| `/kiosk on <directory>` | Start it and keep it on for later sessions. Without a directory, uses the one set before |
| `/kiosk off` | Stop it and keep it off |
| `/kiosk tickets <PREFIX...>` | Publish only work naming one of these ticket prefixes (`/kiosk tickets ENG OPS` for `ENG-123`, `OPS-7`), or tagged `[work]`. For a sub-agent, its title or its instructions can name the ticket or carry the tag; instructions that name several tickets need the tag |
| `/kiosk tickets` | Publish every job (the default) |

Settings live in `kiosk.json` in the agent directory (`~/.trailcam/agent/kiosk.json`):

```json
{ "enabled": true, "directory": "/srv/state/activity", "tickets": ["ENG", "OPS"] }
```

The directory must exist, belong to you, and not be writable by group or others. Linux and macOS only.

## The files

Each publishing session writes one file, `trailcam-kiosk-<32 hex>.json`, mode `0640`, atomically replaced when a sub-agent or background shell job starts or finishes, when a sub-agent's title or tickets change, and when you type a message. These are the fields a kiosk uses for **Running now** and **Just finished**:

```json
{
  "v": 2,
  "session": "051ddc6c4f3b48a39dd798702e2d06b1",
  "updated": 1765560000,
  "agents": [
    { "id": "worker-id", "label": "Review login flow", "started": 1765559000, "finished": null, "state": "running" }
  ],
  "jobs": [
    { "id": "shell-id", "label": "Run login tests", "started": 1765559800, "finished": 1765559990, "rc": 0 }
  ]
}
```

- `session` matches the opaque ID in the filename. Entry `id`s are opaque and stable from start to finish; another run gets another ID.
- `updated`, `started`, and `finished` are Unix seconds. `finished: null` means running in either list. An agent's state is `running`, `completed`, `failed`, `aborted`, or `unknown` if the feed stopped before observing the outcome.
- A shell job's `rc` is the shell exit status, including `0` for success, or `null` when still running or no status was observed. When observation ends without a finish, the shell job is removed rather than reported as finished.
- Labels come only from the task description or shell tool's short intent, not from the command line, output, or assignment prompt. Known session secrets and recognizable credentials are redacted. If no description or intent is safe to show, a generic label is used. A sub-agent's title can arrive after its start; the label then changes from `Sub-agent` to the title, and the `id` stays the same. With ticket prefixes set, the label starts with the ticket ids it lacks, or `[work]`, so a reader can apply the same filter.
- Running work does not count against the limit of 20 finished entries per session. While the feed is active, finished entries age out after 24 hours. A kiosk should ignore files untouched for 24 hours and files with `v: 1` (which lack the activity lists). Trailcam removes day-old files on startup.

The feed also retains `operator` (time of the last typed message, or `0`) and `rows` (ticket view, including evaluations). A row has `key`, `kind` (`worker`, `bash`, or `eval`), `ids` (up to four ticket IDs), `started`, `seen` (start or finish time), and `state`. The `agents` and `jobs` lists respect the same ticket filter as `rows`.

Only the main interactive session publishes; subagents and print mode never do.
