# Item 17 for Trailcam

The [optional native installer](https://github.com/thesiclab/trailcam/blob/main/docs/trailcam/item17.md) sets up an empty Item 17 pipe on a supported host. It does not enroll hardware, configure a site authority or load this extension. If your site already runs Item 17, choose a harness below; do not install a second pipe.

- **Trailcam:** follow the steps below. The interactive session displays requests; the framework still verifies every approval.
- **Claude Code:** do not load this extension. Use the site's managed Claude `PreToolUse` hooks and any approved MCP clients configured by the site.
- **No harness:** install neither integration. Existing Item 17 job identities, gate and operator approval page do not depend on Trailcam or Claude Code.

## Set up the operator session

1. Copy this directory from the Trailcam checkout or npm package to a private directory **outside your projects and outside automatically discovered extension directories**. For example, use `$HOME/.local/share/trailcam-item17`. This is a one-time setup. The manifest selects the operator built into Trailcam; future upgrades do not import or replace the copied implementation.
2. Copy `site.example.json` to `site.json`. Set `approvalOrigin` to the exact trusted HTTPS origin (no trailing slash). If the host does not resolve the approval name, set optional `approvalAddress` to the site's verified tailnet IP. This selects only the connection address: TLS must still verify the origin's certificate. Set optional `signers` to the approval service's `signers.json` (absolute path). `guard` is the administrator-controlled `PreToolUse` guard: an absolute executable followed by fixed arguments, not a shell command. On the approval host, set optional `agentDoor` to the adapter's agent door socket (absolute path) to cancel waiting requests from the terminal. Never put credentials here.
3. No MCP servers are bundled. If your site provides one, install its door and use the site's matching client. Set `mcp.shared: false` in the operator profile so that the client runs in the operator session's scope.
4. Review the copy and run `trailcam trust "$HOME/.local/share/trailcam-item17"` from the project. Start one operator TUI with `trailcam --extension "$HOME/.local/share/trailcam-item17"`. Check `/mcp` for the configured server and `/approvals` for the window state. To enable it for every session in this profile, add the same directory to its `extensions:` list instead of passing `--extension`. Review and trust the directory again if its files change. Do not approve just `index.ts`.

## Upgrade an existing operator

Once a release includes this change, use `trailcam update` for a package installation, or update your source checkout. Restart Trailcam with the same profile or `--extension` path. Leave the approved directory and `site.json` where they are. Trailcam recognizes the unmodified implementations from earlier releases and binds the operator shipped with the running CLI in their place. The CLI uses the approved settings, including the guard, from the first tool call. It does not copy files, write approvals, or enroll a new operator. A changed directory is not approved by upgrading Trailcam.

A customized implementation stays on the normal external extension path: its code and guard still run under the directory approval. It does **not** gain new built-in features. To pin that choice, set `"trailcamItem17": "custom"` in its `package.json`, review the directory and approve the change. To migrate, back up the directory outside discovered extension paths, move any custom behavior out of the old operator factory into a separate reviewed extension (do not register a second Item 17 guard), then set `"trailcamItem17": "bundled"` in the operator manifest and approve the changed directory once. Standalone `commands/*.md` and MCP settings in the operator directory continue to use their normal discovery paths. Restart and check the page, guard and your custom commands. To undo, restore the backup and its profile selection, review its fingerprint and restart. Do not delete the old copy as part of upgrading.

## Optional Hermes specialists

`/hermes` is for the main operator terminal only. It dispatches to an existing Item 17 specialist, not the personal Hermes agent paired with `/room`. It adds no agent tool and needs no pairing.

If your site already provides a dispatcher, add its argv to the reviewed `site.json`. For example: `"hermesDispatcher": ["/usr/bin/python3", "-I", "/opt/example/hermes_dispatch.py"]`. Replace the example with the administrator-controlled executable and fixed arguments for your site. Use absolute paths; there is no shell, `PATH` search or inherited environment. Leave the field out on other installs. Trailcam does not install a dispatcher or grant access to it.

Enter `/hermes researcher <prompt>`, `/hermes bug-repro <prompt>` or `/hermes release-verify <prompt>` in the local main composer. Remote collaboration and RPC prompts cannot start it. The prompt goes to stdin (240 KiB maximum). On admission the terminal shows `/hermes receipt <role> <session-id> <admission-id>`. Keep it if you switch chats: switching stops the local wait, not the admitted turn. Use the receipt to check for an answer without submitting again. If admission is unknown, keep the request and submission IDs for the operator; do not send the prompt again blindly.

**Migrating a custom `/hermes`:** Follow [Upgrade an existing operator](#upgrade-an-existing-operator). Put the old command’s reviewed dispatcher argv in `site.json` rather than loading the old `/hermes` alongside the bundled one. Move and review any *other* custom factory behavior first. After switching to bundled mode and reviewing the directory, open `/hermes` without a prompt to check the usage without starting a job.

## Answer a request

The operator TUI polls the adapter's read-only `/api/reviews` endpoint and, when `signers` is set, the approval service's `signers.json` (what the desk YubiKey is asked to sign now). Requests show as one-line cards at the top right of the screen, newest on top; they never take focus or block typing. The request the key is asked to sign reads **<request> — touch YubiKey**; other requests read **— waiting**. Touch the YubiKey, or approve the phone push with your fingerprint, and the card changes to **approved**, **refused** or **expired**, read from `/api/status/<id>`. All card text comes from the approval service, never from the model. Trailcam never opens a browser or prints a link. `/approvals` lists all waiting requests.

Press **Ctrl+Alt+W** or enter `/window` (or `/approvals window`) to request the normal approval window. Change `windowShortcut` in `site.json` to another modified letter or digit if your terminal reserves that chord. Its card asks for the touch; the phone push works too. The shortcut never grants the window or sends a password.

## The Item 17 page

Enter `/item17` to open or close a page above the input with the window, Sas Mode, the number of doors and the waiting requests. It shows what this extension already reads: Sas Mode needs `sasStatus` and the number of doors needs `access` with `doors` in `site.json`; without them these say **unknown**. An older custom operator might not send state; see [Upgrade an existing operator](#upgrade-an-existing-operator).

`/item17 doors` lists the doors in the `doors` folder. Their tiers come from the `tiers` file when `site.json` names one, otherwise from the door files. The install test comes from `<door>.probe.json`; a door without that file says **unknown**. Trailcam does not test doors itself.

`/item17 jobs` lists the job files in the `jobs` folder. Without `access.jobs` in `site.json` it says **unknown**.

The **Item 17** tab of the fullscreen screen shows the same facts, with a page for each door and job. What was decided comes from the results that this session saw, and starts empty in each session. When the window was opened comes from `access.window`.

## Sas Mode

Use `/sas on [length]` to turn on Sas Mode with the desk YubiKey. While it is on, use `/sas renew [length]`, choose **Renew** in the `/sas` popup, or press **Ctrl+Alt+R** to renew. Set `sasRenewShortcut` in `site.json` to change the chord. The cards ask for a YubiKey touch and show the result. `/sas off` turns it off with no touch.

Lengths are whole minutes (`30m` or `90`) or whole hours (`2h` or `4h`). Omit the length to use the framework site's `sas.default_minutes` (normally 60). Its `sas.max_minutes` caps the length; Trailcam does not set either value. Renewal and explicit lengths require a matching framework release; the public Item 17 framework still needs this support ported separately. `/sas on` without a length and `/sas off` also work on older releases.

Set optional `sasStatus` in `site.json` to the credential status socket (absolute path, `/run/trailcam-credential-status/status.sock` on a host with the [credential indicator](https://github.com/thesiclab/item17#optional-credential-indicator-for-trailcam-or-omp)). The main agent's conversation then gets one line whenever Sas Mode turns on or off, whatever turned it (`/sas`, the phone, the timed stop): **Sas Mode is ON (until 18:21)** or **Sas Mode is OFF**. A session that starts while Sas Mode is on gets the ON line. The line never starts a turn; during a turn it arrives at the next step.

Renewal posts the updated **Sas Mode is ON (until HH:MM)** line once. With `sasStatus` set, Trailcam warns once per lease when it reaches ten minutes remaining and offers `/sas renew` and the shortcut. A renewal resets the warning.

The ON notice tells the agent to use existing Sas capabilities for the operator's authorized request and report any remaining blocker. It does not change what Sas Mode grants.

## The access map

Set optional `access` in `site.json` and the extension keeps `access.md` for the main agent: what it can do right now, generated from the live system and never written by hand. For each door, vault item and action it says what it is, the access kind and the account it acts as, the exact command to use, its tier, and whether it works now or what unblocks it (the window, a touch). It also says what Sas Mode adds and blocks, and which sources it could not read.

`access.file` (required) is where `access.md` goes, in the agent's Trailcam folder. Every other path is optional and absolute; a missing source is left out and named in the file:

- `tiers`: the tier list (`tiers.json`). `window` and `lockup`: the approval window and the last lock up, as the gate reads them.
- `doors`: the folder the site installs door files into (the framework's [doors guide](https://github.com/thesiclab/item17/blob/main/docs/doors.md)): `<door>.json` gives the service, its tier rows and optional `limits` (what does not work, one line each); `<door>.probe.json` is the read-only probe run at install (`path`, `status` as an HTTP status or `ok`/`failed`/`declared`, `at`, `access`, `account`, `note`). The map tells the agent to call a door with its `client` command (with the door's `test` read when it has one), or a framework-built door with `<doorTool> <door> GET <test path>`. A door with neither is reached through the session's MCP tools. A door whose `users` leave out `session` is listed with who can call it instead.
- `jobs`: the folder with the installed job files (`<job>.toml`). Only the `/item17` page uses it; the map does not list jobs.
- `doorTool`: the framework's door client, e.g. `/usr/local/lib/trailcam-fw/tools/item17-door`.
- `keep`: the vault keep list (`items` with `item`, `fields`, `deliver`, `row`, `needed_by`).
- `keys`: a file with `{"count": N}`, the keys exposed in this session.

Sas Mode comes from `sasStatus`. The session hook describes its Sas Mode rules when `guard` is run with `--rules` (one JSON object: `{"v":1,"sas":{"adds":[...],"allows":[...],"blocks":[{"what","why"}]}}`); an older hook leaves them unknown.

The agent gets one short notice at session start, after compaction, and whenever an access source changes: the window opening or closing, or a door, row tier or vault item added, removed or changed. The initial map notice includes the current Sas Mode; subsequent Sas Mode changes have their own session line. While Sas Mode is on, the map lists its end time and how to renew. Nothing the agent does adds a line to the map. A failed call through a door gets a pointer to that door's lines. A guard refusal, or a failed call that names a tier row, gets a pointer to that row's line in `access.md`: the row, its tier and what unblocks it. `access.md` is an installed file: the extension blocks hand edits to it.

## Cancel a waiting request

Press **Ctrl+Alt+X** or enter `/approvals cancel` in the main Trailcam terminal. A local selector offers to cancel the request the review shows (otherwise the oldest one), to cancel every request in the list you were shown, or to keep waiting. `/approvals cancel <ID>` selects a request; `/approvals cancel all` offers to cancel the list. A request that arrives after the list was shown is never included. Change `cancelShortcut` in `site.json` if your terminal reserves that chord. The agent keeps working while the selector is open.

A cancel ends the request at once. The requester sees it refused and may ask again. A cancel never approves anything, so it needs no key. Trailcam sends it through `agentDoor`, a local socket where the kernel names the terminal's user, so a job identity under another user cannot cancel your requests. Trailcam uses the socket only when it and every folder above it belong to another user and only their owner can write to the folders. Programs that run as the terminal's own user can use the same socket; keep tools that run under that user behind the guard. An approval already being delivered wins over a cancel; used and expired requests are not changed. Trailcam never retries a cancel. Without `agentDoor`, cancel on the approval page from an enrolled phone or laptop on the tailnet; the page refuses cancels that come from the approval host itself.

## Browse or change tiers

Run `/approvals tiers` in the main Trailcam terminal. Type to filter by row ID, action, or current tier; use the arrow keys and Enter to inspect a row. Fixed rows cannot be changed. An older adapter that lists tiers but does not advertise editing is browse-only.

- **Free:** no operator approval is required by this tier.
- **Window:** requires an open approval window, which lasts 8 hours.
- **Touch:** requires approval for each request, even during an open window.

Select **Tighten immediately** or **Request loosening**, choose a target tier, then explicitly submit. Escape or **Cancel** before submitting makes no change. Trailcam checks that the row still matches what you selected before submitting. It reads the table again after an immediate change to verify the current tier.

For loosening, Trailcam shows the old tier, request ID, and trusted approval-page URL. Complete the request on that page using your enrolled phone, YubiKey, or existing master recovery. Trailcam never asks for credentials, completes or approves the request, grants access, or edits local policy. If a submission cannot be verified, check the trusted approval page before trying again; Trailcam never retries it for you.

## Guard boundary

Registry tool calls (including subagent calls in an extension-enabled session) pass through the configured guard. It receives Claude-shaped `PreToolUse` JSON on stdin. A successful empty reply permits; a `hookSpecificOutput` deny, nonzero exit, invalid response, unsupported decision or timeout blocks. Raw tool input accompanies the compatibility fields. A multi-file edit must pass for each target; edits whose targets cannot be identified are refused. Eval's own `write()` names no targets, so it is refused unless its path is certainly an ordinary file in the system's temporary folder or in `~/tmp`; the configured guard then checks that file, with links resolved.

Tool-call hooks inspect the proposed input, not changes made later by another trusted extension. Do not combine this operator profile with tool-input rewriters. Do not give the harness direct upstream credentials or rely on tool hooks to sandbox arbitrary programs: the gate checks identity and executes authorized requests.

## Unattended jobs and long-running processes

With a valid `site.json`, Item 17 tells the main agent and subagents to use `newjob` with the `agent-job` kind for unattended work. Each job runs under its own identity, with sealed credentials and the gateway. The extension blocks local cron, `at`/`batch`, systemd timers, scheduler tool calls and detached repeat loops. It also blocks starting or enabling user systemd services, detached `tmux`/`screen` sessions, daemon launchers and file watchers. Short foreground commands and read-only status checks still work. The extension does not inspect remote schedulers configured through API calls.

If the main agent recommends a recurring or unattended scheduler without mentioning Item 17, `newjob` or `agent-job`, Trailcam adds a visible note after its reply. The note does not start another turn.

## Installed files and live config

Set optional `installed` to absolute file paths or patterns such as `/etc/example/**` (the directory and its descendants) or `/srv/pub/*-mode` (`*` matches within the last path component). The extension always protects its own `site.json` and `~/.trailcam/agent/access.md`. Use an installer to change these files; reading is allowed. Only a valid ON reading from `sasStatus` lifts this installed-file block. Sas Mode does not lift scheduler or GitHub door restrictions.

## GitHub tokens

Add a GitHub door first if your site doesn't have one. The extension blocks `gh auth login`, `refresh`, `setup-git`, `token` and `status --show-token`; plain `gh auth status` still works. Optional `githubToken` has an `item` (the vault item's name, not its secret) and `protect` (absolute paths to GitHub door files). The extension blocks shell commands that refer to the item, except quoted prose and here-document bodies, and shell writes to the protected paths.

## Offline check

From the checkout run `bun test packages/coding-agent/test/trailcam/item17*.test.ts`. The PTY test starts the real Trailcam TUI in an empty home and opens the `/item17` page against loopback fixtures. The wire test checks HTTPS identity, request shape, redirects, and response bounds. No framework service, production endpoint, model, or hardware key is needed.
