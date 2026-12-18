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

A fresh pipe starts with no upstreams, service credentials or jobs. The receive-only status socket has no authority to grant or extend privileges. Without a configured authority, the footer says **Status unavailable**. Only a fresh observation may show **Credentials locked** or a Sas Mode countdown. For an existing authority see [the credential indicator](https://github.com/thesiclab/item17#optional-credential-indicator-for-trailcam-or-omp). The separate [operator extension](../../extensions/item17/README.md) is not required. No MCP servers are bundled.

## Add a door, then a job

Start with one operation and one destination. This example uses a public example page and no credential. Save `example.json`:

```json
{
  "v": 2,
  "door": "example",
  "service": "Example page",
  "account": "public",
  "upstream": "https://example.com",
  "auth": {"type": "none"},
  "users": ["jobs"],
  "rows": [
    {"id": "example-read", "methods": ["GET"], "path": {"exact": "/"}, "tier": "free"}
  ],
  "test": {"method": "GET", "path": "/", "expect": 200}
}
```

Run `trailcam item17 door add example.json`. If you use a door template, fill it out and save it as JSON first; there is no bundled template registry.

Save `example.toml` with an unused job UID in your site's range:

```toml
schema = 1
class = "example-read"
uid = 20123
description = "Read the example page"
command = ["/usr/local/lib/trailcam-fw/tools/gw", "example", "GET", "/"]
enabled = false

[routes.example]
rows = ["example-read"]
```

Run `trailcam item17 job add example.toml`. Both commands ask for sudo and show the native plan before you answer **y**. The job grant is limited to the chosen row. The installation runs its TEST but leaves this example disabled. For a real service, provision the seal separately; put only its name in the door, never the credential in either file.

## Optional wallet

Run `trailcam item17 wallet setup` after the native install. This runs the wallet installer from the same verified framework release. Provision the required signer configuration and seals as described in the [wallet add-on guide](https://github.com/thesiclab/item17/tree/main/addons/wallet), and review the install plan before answering **y**. Wallet is not installed by `trailcam item17 install`.

## Remove

Undo any wallet setup and job enrollment first, using the installers' recorded undo steps. Review and confirm `trailcam item17 door remove example` to remove the example door. Remove any associated seals separately. Then run `trailcam item17 uninstall` from a terminal. It uses the installed root-owned tool and needs neither network nor download cache. Removing the CLI package alone does not uninstall system services; removing the pipe does not revoke upstream credentials or reset the system sealing key.

## Unattended jobs and long-running processes

When the opt-in operator extension loads a valid `site.json`, the main agent and subagents are instructed to create unattended jobs with `newjob` (`agent-job` kind). Tool calls that create local cron jobs, systemd timers, `at` jobs or detached repeat loops are blocked, as are scheduler tool calls, user systemd service launches, detached terminal sessions, daemon launchers and file watchers. Normal foreground work and read-only status checks remain available. Remote schedulers configured through API calls are outside this check.

If the main agent recommends a recurring or unattended scheduler without mentioning Item 17, `newjob` or `agent-job`, Trailcam adds “Implementing this job may be outside of the Item 17 safety net.” after the reply without starting another turn.

## Installed files and live config

The extension protects its own `site.json`, `~/.trailcam/agent/access.md` and any optional `installed` paths in `site.json`. Use absolute paths, `/directory/**` for an entire tree, or `*` within the last path component. These files can be read; use an installer to change them. A valid ON reading from `sasStatus` lifts only the installed-file block, not the scheduler or GitHub door restrictions.

## GitHub tokens

Add a GitHub door first if your site does not have one. The extension blocks `gh auth login`, `refresh`, `setup-git`, `token` and `status --show-token`. Plain `gh auth status` is allowed. In `site.json`, optional `githubToken` names a classic token's vault `item` (not the secret) and lists the door files to `protect` by absolute path. Shell commands that refer to the item or change a protected file are blocked; quoted prose and here-document bodies may mention the item.

## Release order for maintainers

Publish the reviewed **public** framework commit as an uncompressed release asset `item17-native.tar` using `git archive --format=tar --prefix=framework/ --output=item17-native.tar HEAD` on the clean release checkout. The GitHub release tag is `native-` followed by the full commit ID. Set the revision and SHA-256 of this exact asset in `packages/coding-agent/src/trailcam/item17-release.json`. The v1.7.0 Linux x64 gateway pin must match the framework's `VENDOR.md`. Publish and verify the framework asset first, then the matching Trailcam package, then the installer site. The default installer does not need either asset.
