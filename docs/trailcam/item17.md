# Item 17 in Trailcam

Item 17 gives enrolled jobs separate Unix identities. The mint issues short-lived passes. The gate checks the caller and request against the site's grants, and agentgateway supplies the service credential. A normal Trailcam install or first session does **not** install Item 17, configure an MCP server or grant a job access to a service. It does not move existing credentials out of your account.

## Install

The supported target is Linux x64 with systemd 255+ as PID 1, kernel 6.5+, cgroup v2, nftables, systemd-creds and system Python 3.11+ with cryptography and PyJWT. The framework's reference distribution is Ubuntu 24.04. Other platforms can still use Trailcam without the companion.

To prepare the companion when installing Trailcam:

```sh
curl -fsSL https://trailcam.sh/install | bash -s -- --with-item17
```

This downloads the pinned public framework archive and agentgateway binary into your user's cache, verifies both, and stops. No sudo. `--yes` only accepts the user installation. If preparation fails, Trailcam is still installed. To prepare later, use `trailcam item17 prepare`.

In a terminal, as your ordinary user:

```sh
trailcam item17 install
```

The pipe serves you by default: mint, gate and the status socket's group are bound to your user. `trailcam item17 install --operator USER` binds them to another existing, non-root user instead; `trailcam setup` passes `--operator agent`. Uninstall takes the same `--operator`.

This works with either package manager; it prepares missing files first. Read the plan before answering **y**. Only this separate system operation requests sudo. The installer copies the verified bytes into a private root-owned staging directory and rechecks both SHA-256 pins before running framework code. The pins come from this Trailcam release, not a checksum file supplied alongside the downloaded archive. Trust the Trailcam release and check its pins against the corresponding public release before giving it root access. No package install hook, project config or first session receives that access.

Use a trusted Trailcam executable and Bun installation, from your normal login shell; do not invoke this administrative command through a project package runner, a project-controlled `PATH`, or a Bun preload. A compromised CLI, shell or interpreter can replace an elevation prompt before verification starts. The native installer downloads public assets directly, without reading proxy credentials.

A fresh pipe starts with no upstreams, service credentials or jobs. The receive-only status socket has no authority to grant or extend privileges. Without a configured authority, the footer says **Status unavailable**. Only a fresh observation may show **Credentials locked** or a Sas Mode countdown. For an existing authority see [the credential indicator](https://github.com/thesiclab/item17#optional-credential-indicator-for-trailcam-or-omp). The separate [operator extension](../../extensions/item17/README.md) is not required. Its example MCP definition is not activated.

On a laptop configured to run Trailcam as `agent`, use `TRAILCAM_AS_ME=1 trailcam` to open the TUI as yourself instead.

## First service and removal

Start with one job, one operation and one destination. Follow the framework's [Telegram notifier guide](https://github.com/thesiclab/item17/blob/main/docs/trailcam-native.md#first-service-telegram-notifier) with the installed root-owned tool in `/usr/local/lib/trailcam-fw`. Keep the bot token in your vault (for example Proton Pass) and enter it at the hidden sealing prompt; the job never receives it. The offline TEST exercises the grant without messaging a real chat.

## Doors

A door lets your agent use one HTTP service without holding its key. Make doors only with these commands:

```sh
trailcam door add open-webui.json      # the door file: service, upstream, auth header, tier rows, TEST call
trailcam seal NAME --for api.example.com --test /v1/me [--header X-Api-Key]   # a generic door
trailcam door doctor                   # any door missing a step
trailcam door remove NAME
```

Each one asks for sudo and runs the installed root-owned tool. `door add` and `seal` show the plan, ask y/N, read the key at a hidden prompt, write the undo, and then run three steps in order:

1. mint: seal the key.
2. gate: add the tier rows.
3. agentgateway: generate and load the route, and run a TEST as your agent. Another user must be refused.

They stop at the first failure and take back what they did. `seal` protects keys; `secrets add` only hides them from transcripts. A door needs the approval service's tier list. See the framework's [doors guide](https://github.com/thesiclab/item17/blob/main/docs/doors.md).

To remove the native pipe, run `trailcam item17 uninstall` from a terminal. It uses the installed root-owned removal tool; neither a network connection nor the download cache is required. Reverse any class enrollment, remove each door (`trailcam door remove NAME`) and remove seals using their recorded undos first. Removing the CLI package alone does not uninstall system services. Removing the pipe does not revoke a bot token upstream, remove Trailcam or reset the system sealing key.

## Unattended jobs and long-running processes

When the opt-in operator extension loads a valid `site.json`, the main agent and subagents are instructed to create unattended jobs with `newjob` (`agent-job` kind). Tool calls that create local cron jobs, systemd timers, `at` jobs or detached repeat loops are blocked, as are scheduler tool calls, user systemd service launches, detached terminal sessions, daemon launchers and file watchers. Normal foreground work and read-only status checks remain available. Remote schedulers configured through API calls are outside this check.

If the main agent recommends a recurring or unattended scheduler without mentioning Item 17, `newjob` or `agent-job`, Trailcam adds “Implementing this job may be outside of the Item 17 safety net.” after the reply without starting another turn.

## Installed files and live config

The extension protects its own `site.json`, `~/.trailcam/agent/access.md` and any optional `installed` paths in `site.json`. Use absolute paths, `/directory/**` for an entire tree, or `*` within the last path component. These files can be read; use an installer to change them. A valid ON reading from `sasStatus` lifts only the installed-file block, not the scheduler or GitHub door restrictions.

## GitHub tokens

Use the GitHub door; the extension blocks `gh auth login`, `refresh`, `setup-git`, `token` and `status --show-token`. Plain `gh auth status` is allowed. In `site.json`, optional `githubToken` names a classic token's vault `item` (not the secret) and lists the door files to `protect` by absolute path. Shell commands that refer to the item or change a protected file are blocked; quoted prose and here-document bodies may mention the item.

## YubiKey connector

When the agent runs on the approval host over SSH, the desk YubiKey can stay plugged into the computer in front of you. On that computer (Linux with systemd, `fido2-tools` and `openssl`), as your own user:

```sh
trailcam item17 connector setup https://approve.example.org laptop [PAGE_IPV4]
```

It takes the connector from the pinned, verified Item 17 release, writes `~/.config/trailcam-connector/` (its settings and its own signing key, 0600), installs `trailcam-connector.service` as a systemd user service and starts it. No sudo. It prints an enrolment line and a fingerprint: on the approval host, as root, compare the fingerprint and run `python3 -I /usr/local/lib/trailcam-fw/adapt/approve_connector.py --enrol <the line>`. This computer's address must be in `[approve] operator_devices`. Then `trailcam item17 connector check` makes one signed poll. Your touch on the key approves; the connector only carries it. `trailcam item17 connector remove` is the undo. It needs a pinned Item 17 release that has the connector (item17 #165 or later).

## Release order for maintainers

Publish the reviewed **public** framework commit as an uncompressed release asset `item17-native.tar` using `git archive --format=tar --prefix=framework/ --output=item17-native.tar HEAD` on the clean release checkout. The GitHub release tag is `native-` followed by the full commit ID. Set the revision and SHA-256 of this exact asset in `packages/coding-agent/src/trailcam/item17-release.json`. The v1.7.0 Linux x64 gateway pin must match the framework's `VENDOR.md`. Publish and verify the framework asset first, then the matching Trailcam package, then the installer site. The default installer does not need either asset.
