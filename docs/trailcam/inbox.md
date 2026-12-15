# Inbox folders

Let the agent read files that other programs drop for it: screenshots from your phone, notes, logs. You name the folders; the agent lists the newest files there and reads them, images included.

Off by default. Until you add a folder the agent has no `inbox` tool. Linux only.

## Commands

| Command                       | Does                                                                                       |
| ----------------------------- | ------------------------------------------------------------------------------------------ |
| `/inbox`                      | Show the inbox folders                                                                     |
| `/inbox add <folder> [owner]` | Add a folder. With `owner` (a user name or uid), the agent reads only files that user owns |
| `/inbox remove <folder>`      | Remove a folder                                                                            |

Settings live in `inbox.json` in the agent directory (`~/.trailcam/agent/inbox.json`):

```json
{
	"folders": [{ "path": "/srv/pub/tg-inbox", "owner": "tg-inbox" }]
}
```

`/inbox add` stores the folder's real path. Restart other running sessions to pick up a change.

## What the agent gets

The `inbox` tool, in the main session only (not in task subagents):

- No path: the newest files of every inbox folder, newest first, with time and size. `limit` sets how many (default 20, at most 100).
- A folder inside an inbox folder: its newest files.
- A file: its contents. Images come back as images; text as text (first 50 KB); other files as base64.

Listings look four folders deep and stop after 10,000 entries.

Safety:

- Only paths inside an inbox folder, written out in full. `.` and `..` are refused.
- Symbolic links are never followed, at any point of the path. A link found in a listing is skipped.
- Files with more than one hard link are refused, so a link cannot pull in a file from elsewhere.
- With `owner` set, files owned by anyone else are refused and left out of listings.
- Reading an inbox folder through `inbox` does not ask, even when the folder sits in one of your `tools.restrictedFolders`: adding the folder is your approval. Other tools still ask there, and `inbox` still asks when the session itself runs inside a restricted folder.

## Feeding an inbox

Any process that writes files into the folder feeds it. For example:

- A Telegram bot that saves each photo you send it as `<folder>/screenshots/<time>.jpg`.
- A sync tool (Syncthing, rsync, a phone share target) that drops screenshots into the folder.
- A cron job that writes a daily report there.

Run the feeder as its own user and give the folder to that user, so the agent can read but not change what it publishes. Then add the folder with that user as `owner`:

```sh
sudo install -d -o tg-inbox -g tg-inbox -m 2750 /srv/pub/tg-inbox
sudo setfacl -m u:$USER:rx -m d:u:$USER:rx /srv/pub/tg-inbox
```

```text
/inbox add /srv/pub/tg-inbox tg-inbox
```

Then ask: "look at the newest screenshot in my inbox".
