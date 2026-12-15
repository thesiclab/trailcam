# The kiosk feed

Show what the running Trailcam session is doing on a wall screen, dashboard or status page.

When it is on, the interactive session writes its background activity (task workers, shell jobs and evaluations) to a directory you name. A separate reader, such as a kiosk page, reads the files there. Off by default.

## Commands

| Command                      | Does                                                                                                                        |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `/kiosk`                     | Show whether the feed is on, what it publishes and where                                                                    |
| `/kiosk on <directory>`      | Start it and keep it on for later sessions. Without a directory, uses the one set before                                    |
| `/kiosk off`                 | Stop it and keep it off                                                                                                     |
| `/kiosk tickets <PREFIX...>` | Publish only work naming one of these ticket prefixes (`/kiosk tickets ENG OPS` for `ENG-123`, `OPS-7`), or tagged `[work]` |
| `/kiosk tickets`             | Publish every job (the default)                                                                                             |

Settings live in `kiosk.json` in the agent directory (`~/.trailcam/agent/kiosk.json`):

```json
{ "enabled": true, "directory": "/srv/state/activity", "tickets": ["ENG", "OPS"] }
```

The directory must exist, belong to you, and not be writable by group or others. Linux and macOS only.

## The files

Each session writes one file, `trailcam-kiosk-<32 hex>.json`, mode 0640, replaced atomically on every change:

```json
{
	"v": 1,
	"operator": 1765560000,
	"rows": [
		{
			"key": "<32 hex>",
			"kind": "worker",
			"ids": ["ENG-123"],
			"started": 1765559000,
			"seen": 1765559990,
			"state": "running"
		}
	]
}
```

- `operator`: when you last typed a message (Unix seconds), `0` before the first one.
- `kind`: `worker`, `bash` or `eval`.
- `ids`: ticket ids the job names (up to 4); empty when no prefixes are set or the job is tagged `[work]`.
- `state`: `running`, `completed`, `failed`, `aborted`, or `unknown` when the session ended before the job did.

There is no free text: descriptions, commands and output never leave the session. A worker's ticket comes from its description, or from its assignment when that names exactly one ticket. Running rows are renewed every 30 seconds; a reader should treat a running row whose `seen` is old as lost. At most 200 rows are kept, and rows unseen for a day are dropped. Files of sessions that ended more than a day ago are removed when the next session starts.

Only the main interactive session publishes; subagents and print mode never do.
