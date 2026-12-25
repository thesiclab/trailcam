# The kiosk feed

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
