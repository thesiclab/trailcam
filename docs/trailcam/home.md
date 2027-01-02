# Trailcam home and OMP import

Trailcam CLI defaults to `~/.trailcam`. It sets `PI_CONFIG_DIR=.trailcam` before loading configuration. An existing `PI_CONFIG_DIR` is respected and interpreted as a path relative to your home, just as in OMP. An explicitly empty value retains OMP's `.omp` fallback; do not use that or deliberately point `PI_CONFIG_DIR`/`PI_CODING_AGENT_DIR` at OMP if you want isolation. Project-level `.omp/` directories are unchanged. If your XDG directories are initialized for Trailcam, they use `trailcam/`, not OMP's `omp/` namespace.

On the first interactive launch with an OMP home and no Trailcam home, press Enter to copy or `n` to start fresh. There is no prompt or import without a terminal. Trailcam creates its own home and prints how to import later. An alternate `PI_CONFIG_DIR` is never populated automatically.

Moving from Claude Code? [Preview, import, re-sync, or undo your setup](claude-code-import.md). This is separate from copying an OMP home.

```sh
trailcam import-omp --dry-run    # list planned copies and skips; write nothing
trailcam import-omp              # show the plan and require an explicit yes
trailcam import-omp --link       # advanced: share selected assets by symlink
```

Manual import copies missing entries into the active home, even after a first run: existing files are never overwritten. Relative layout is retained so OMP extensions, themes, skills, and config can be used as-is. Quit OMP before importing so its SQLite databases and write-ahead logs form a consistent snapshot. Copy mode never writes to, renames, or deletes entries in `~/.omp`. Ordinary file and directory permissions are preserved; auth, credential, token and secret files, `.env`, config YAML, `agent.db` and its journal, and private key files are copied with mode `0600` on POSIX. The plan prints paths, not file contents.

Excluded: sockets and other special files; cache, log and lock directories; `.log` files and rotations, lock/PID files and SQLite shared-memory sidecars; model cache and transcript index databases; the OMP install ID and QA queue; and session `.jsonl`, `.jsonl.gz` and `.jsonl.zst` files larger than 16 MiB on disk. Internal symlinks are copied from their targets; dangling, cyclic and external links are skipped. An import interrupted partway through can be rerun to fill missing files. State already moved outside `~/.omp` (for example, into OMP XDG directories) is not imported.

OMP's look is left out of the imported `config.yml` so Trailcam's own look applies: `symbolPreset`, `tui.screen`, `display.splitToolDetails`, `display.messageFrames`, `display.toolActivity` and `hideThinkingBlock`. The import names the ones it left out; set them again in `/settings` if you want them.

`--link` leaves the homes independent and copies config, credentials, and state. It only symlinks ordinary asset files in commands, extensions, prompts, skills and themes. Changes in OMP are visible through those links. Editing a linked asset **through** its Trailcam path edits the OMP target; replace the link with a copy before editing if you want independent versions. Use the default copy mode if you do not want shared files.

See [network defaults](network.md) for updates and opted-in features.

## Update

```sh
trailcam update                      # the latest stable release
trailcam update --version 1.3.4      # one stable release
trailcam update --rc                 # the newest release candidate
trailcam update --rc 1.3.9-rc.1      # one release candidate
trailcam update --nightly            # the nightly build
```

`trailcam update` installs with the package manager that owns the running copy: Bun for a Bun global install, npm for an npm global install (into that copy's npm prefix, with `--allow-remote=all` for release candidates and the nightly, which npm 12 needs for a tarball URL). It prints the command before it runs it, then the new `trailcam --version`. `--rc` without a version picks the newest `vX.Y.Z-rc.N` prerelease on GitHub. Older builds are skipped unless you pass `--force`; a candidate with the same final version can still replace a different build.

Only one Trailcam should be installed. When more than one `trailcam` is on `PATH`, Trailcam says which one your shell runs, where the others are and the command that removes each (`bun remove -g @thesiclab/trailcam` or `npm rm -g --prefix <prefix> @thesiclab/trailcam`): at each terminal launch and in `trailcam update`. `trailcam update` refuses to update a copy that is not the first on `PATH`, because the shell would keep running the other one.

Run [`trailcam doctor` or `/doctor`](doctor.md) to check your setup without making changes.

Get a phone notification when a long turn ends, a prompt waits for you, a background agent finishes, the session stops on an error, or settings change: [`/notify`](notify.md).

## Upgrade from 2.x

The first start of 3.x moves your 2.x setup and says what no longer works. `trailcam upgrade-2x --undo` puts it back. See [Upgrading from Trailcam 2.x](upgrade-3.md).

## Uninstall

```sh
trailcam uninstall        # show the plan and ask y/N (default N)
trailcam uninstall --yes  # no question, for scripts
```

It lists what it found: the Trailcam home (`~/.trailcam`, or your `PI_CONFIG_DIR` home), the Essence store `~/.trailcam-essence`, and any `trailcam` folder in your XDG data, config, cache and state directories. It also shows the commands that remove `@thesiclab/trailcam` and `@thesiclab/essence` from every copy it finds: the running copy, each `trailcam` on `PATH`, and Bun's global folder, with the manager that installed each (npm global or Bun global). A `trailcam` on `PATH` that neither manager installed is listed for you to remove by hand. It leaves Bun, `~/.omp`, `~/.claude`, your project folders and your shell profile alone.

After a yes, each folder is renamed to `<folder>.old-<YYYYmmdd-HHMM>`, not deleted, and the packages are removed last. Trailcam then prints the moved folders, one `rm -rf` line to delete them when you are sure, and how to undo: move them back and reinstall. It does not run as root, and it stops without changing anything if one of those folders is a symlink to a place outside your home.

## Interactive tour

On the first plain terminal launch with a new profile and no incoming prompt, Trailcam offers a built-in tour after startup questions. It doesn't interrupt an existing draft or run on resumes. Pick `/tutorial` from the slash menu in idle chat to replay it.

Count tracks in a tiny built-in field log and press **F6** to toggle Tool details. Then try a guard check and a practice approval that grants no access. No model or memory companion is needed, and the tour doesn't change files, memory, or chat history. Choose **Skip Chapter** to move on, or use **Skip Tour** or **Esc** to return to the workspace.

## Default look

Trailcam opens fullscreen by default. The workspace uses your terminal’s default background, including transparency, in both light and dark themes. Workspace text follows the terminal’s light or dark appearance when known; otherwise it follows your selected theme. Home and Chat mix trees, cabins and fire towers. Each conversation keeps its landmark when you rename it or reopen it from History. In Chat, the conversation’s name and status (running, waiting or idle) appear underneath. Click a landmark or use **Alt+←/→** to switch chats. More chats than fit? Keep stepping, or click the edge count to move the forest. The tool pane follows the selected chat: **F7** / **F8** select calls and **F9** follows the latest call. **F3** turns the woods off or on; a window under 22 rows never shows them. The [tabs](#tabs) at the very top open other pages in the chat's place. The screen starts on Home; a launch with a prompt or a saved chat opens Chat. The last rows name the keys that work right now, and a click on one presses it. The row under them has the model, the folder, the branch, the cost and the mode, and on the other tabs the newest notice from the chat. From 140 columns the tool calls show beside the chat from launch, with "Every tool call shows here as it happens" until the first one; F6 hides or shows them. In a narrower window F6 switches between the chat and the tool calls. Set `display.splitToolDetails: false` for a single pane, which opens with the full start screen (`startup.quiet: true` hides it), or `display.messageFrames: false` for unframed messages. An explicit `tui.screen: inline` disables the implicit split. Saved settings, `--config` overlays and CLI overrides win; Trailcam does not write these defaults to disk.

Thinking summaries stay hidden both while a reply streams and after it finishes. Press Ctrl+T to show them, or set `hideThinkingBlock: false` in your config. This changes only the display, not how much the model reasons.

Morgan line cards close individually after 5 seconds. Change **Morgan Card Timeout** under **Appearance → Display**, or set `display.morganCardTimeoutSeconds` in `config.yml` to a custom time in seconds. Set it to `0` to keep cards open until you click **Dismiss**. To keep one card open, click anywhere on it except **dismiss**: it shows **kept** and stays until you dismiss it, even when its delivery state changes. Other cards still close on their own timers, and typing stays in the composer. Closing a card only hides the popup; the agent still receives the note unchanged.

## Tabs

**Ctrl+←/→** walks through the tabs (**Shift+F2** and **F2** do the same), **F4** goes home and back to the chat, and a click opens a tab. Only Chat has a conversation input. Other tabs keep their own controls and dialogs; visiting them leaves the Chat draft untouched. Kiosk and Item 17 show only **Ctrl+←/→ switch tabs** in the footer. Their other shortcuts still work.

- **Home** groups conversations under **Needs You**, **Running**, **Open Chats** and **History**. Click a row, or use the arrow keys and **Enter** to open a conversation. A live chat opens where you left it; a saved chat reopens with its history. Chats owned by another window are marked and cannot be opened a second time. That window's running or waiting status is known only when it shares it via `/collab`.
- **[Kiosk](kiosk.md)** shows unanswered questions across chats, work in flight and finished outcomes. Choose **Changed files** under Finished for this chat’s diffs.
- **Item 17** shows its [Home page](item17.md).
- **[Memory](essence.md#working-memory-and-stored-pages)** lists the selected chat’s last-sent sources. Click a source name to read the supplied text. Close/Reopen affects future requests only. Click a chat in the forest or use **Alt+←/→** to change desks without leaving Memory. To browse, edit or undo changes to stored pages, use [`/essence browse`](essence.md#browse-memory).
- **Helpers** lists the agents that work or worked for this chat. **Enter** or a click shows an agent's chat.

On pages other than Memory, **F7** and **F8** pick the previous or next thing in the photo, and the arrow keys, **PgUp**, **PgDn** and the wheel scroll. Tabs need the split screen (`display.splitToolDetails`).

## Live chats

In the default fullscreen view, you can run multiple sessions in one terminal. Each is a chat you steer directly; helpers work on tasks within a chat. The chats share your profile and Mabus identity, but each keeps its own draft, history, tool activity and pending questions. Opening or switching chats keeps the current screen visible until the next chat draws at the current terminal size.

Press **Shift+F5** in Home or Chat, or type `/new` in Chat, to open another chat. Click a landmark in Chat or use **Alt+←** (previous) and **Alt+→** (next) to switch, even while you type. **Shift+F7** and **Shift+F8** do the same; use them if **Option+←/→** moves the cursor by word in your Mac terminal. To move the cursor by word, press **Alt+B** and **Alt+F**. For example, start a test run in one chat, then switch to another to trace a function. The tests keep running, and you can return to the first chat to see the results or answer a question. Selecting a chat does not approve anything.

A new chat gets a random first name, like Margie, Tom or Bob, before you type. The name stays as you talk and when you reopen the chat. Use `/rename <name>` to change it.

There is no ten-chat limit. To jump straight to a chat, select it on Home.

Each additional chat is a live local CLI process and uses memory until it closes. Quitting an additional chat returns to the original one. Quitting the original chat asks before closing its other chats. Closing the terminal ends the workspace; saved transcripts can be reopened from History. The workspace is for the fullscreen terminal. Inline mode, native rendering and collab guests do not launch siblings. Launches with `--no-session`, `--api-key`, extension-owned CLI flags, literal prompt overrides or relative `PI_CONFIG_FILES` overlays stay single-chat rather than transferring secrets or silently changing policy. Turning off `display.splitToolDetails` switches `/new` and `/resume` to in-place operation, including selections from the resume picker. In single-chat mode, selecting a History entry resumes it in place and asks before stopping active work. If a History file cannot be opened, the current chat stays open. In a live workspace, History does not reopen a chat when exclusive ownership cannot be confirmed.

## Approvals and background work

Routine tool prompts default to `yolo`. This does not pass `--auto-approve`, grant trust to project files, change explicit tool policies or answer external approval gates. Set `tools.approvalMode` or pass `--approval-mode always-ask` to keep routine prompts on.

See [extension trust](extension-trust.md#when-something-is-not-loaded) for what to do when Trailcam skips a source.

For substantial work the assistant prefers the native background `task` agent, leaving chat available: it starts the background agent and returns the conversation to you. Background agents run on your main model unless you choose a task model in `/agents` (`modelRoles.task`).

To track requests across workdirs, [enable the Project Manager](project-manager.md). Use `@pm` for a single request or `/pm open` for a dedicated conversation.

## Replies

Chat frames your messages and Trailcam’s replies in The SiC Lab’s colors. Only your messages have a shaded background. A visible track shows where you are in a long chat.

Code blocks in replies use your theme's syntax colors when Trailcam recognizes the language.

Completed replies end with **Still waiting on you** and only the decisions or actions you owe, or `Nothing.` Replies report results and blockers rather than each tool call. RPC and ACP hosts do not get these reply instructions.

`--workshop` is deprecated and has no effect; everything it selected is now the default.

### Credential indicator

When an administrator has installed a status reader (below), the terminal shows a read-only indicator on the right below the input. A fresh, verified report shows `🫈 Credentials locked` or `🫈 Sas Mode` with the time left. Without a trusted report it shows `Status unavailable`. This works with any theme. The indicator cannot grant access. Without a status reader there is no indicator.

On Linux, administrators can provide a status reader at `/run/trailcam-credential-status/status.sock`. Every parent directory must be root-owned, not a symlink and not group- or world-writable. The socket must be owned by root, have mode `0660`, and belong to the client's non-root primary group. Trailcam does not install a reader or accept a socket path or command from project settings.

The reader sends one fresh JSON object on connection, then closes. It receives no request. For example, `{"mode":"locked","valid_for_ms":5000}` reports a verified lock. A verified lease also includes `"mode":"active"` and `"seconds_left"`. The reader chooses the validity window; it must not extend past the verified lease. Trailcam normally polls once per second and refreshes earlier for shorter windows. A missed refresh does not erase a still-valid report. If the report expires without a successful refresh, or Trailcam finds unsafe socket permissions, the badge shows `Status unavailable`.
