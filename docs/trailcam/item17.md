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

This works with either package manager; it prepares missing files first. Read the plan before answering **y**. Only this separate system operation requests sudo. The installer copies the verified bytes into a private root-owned staging directory and rechecks both SHA-256 pins before running framework code. The pins come from this Trailcam release, not a checksum file supplied alongside the downloaded archive. Trust the Trailcam release and check its pins against the corresponding public release before giving it root access. No package install hook, project config or first session receives that access.

Use a trusted Trailcam executable and Bun installation, from your normal login shell; do not invoke this administrative command through a project package runner, a project-controlled `PATH`, or a Bun preload. A compromised CLI, shell or interpreter can replace an elevation prompt before verification starts. The native installer downloads public assets directly, without reading proxy credentials.

A fresh pipe starts with no upstreams, service credentials or jobs. The receive-only status socket has no authority to grant or extend privileges. Without a configured authority, the footer says **Status unavailable**. Only a fresh observation may show **Credentials locked** or a Sas Mode countdown. For an existing authority see [the credential indicator](https://github.com/thesiclab/item17#optional-credential-indicator-for-trailcam-or-omp). The separate [operator extension](../../extensions/item17/README.md) is not required. Its example MCP definition is not activated.

On a laptop configured to run Trailcam as `agent`, use `TRAILCAM_AS_ME=1 trailcam` to open the TUI as yourself instead.

## Secret sweep

When the install has passed, it asks to run the secret sweep. It looks for keys in every file your user can read, and in git history, as your user, read-only and with no network. It never shows a key: only where it is, its kind and a fingerprint. Then it goes group by group (served or shared folders, old copies, session transcripts and logs, tool logins in your home, git history, other files) with one question each and a recommended action: move the key into a door, delete the files, redact in place, allowlist with a reason, or skip for now. It ends with a summary and what is left.

Answer `later` to run it another time:

```sh
trailcam item17 sweep
```

Until it has run once, every Trailcam start reminds you. Run it again whenever you like; the weekly key sweep uses the same allowlist. Details: the framework's [key-sweep.md](https://github.com/thesiclab/item17/blob/dev/docs/key-sweep.md#the-sweep-with-you-at-install).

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

## Release order for maintainers

Publish the reviewed **public** framework commit as an uncompressed release asset `item17-native.tar` using `git archive --format=tar --prefix=framework/ --output=item17-native.tar HEAD` on the clean release checkout. The GitHub release tag is `native-` followed by the full commit ID. Set the revision and SHA-256 of this exact asset in `packages/coding-agent/src/trailcam/item17-release.json`. The v1.7.0 Linux x64 gateway pin must match the framework's `VENDOR.md`. Publish and verify the framework asset first, then the matching Trailcam package, then the installer site. The default installer does not need either asset.
