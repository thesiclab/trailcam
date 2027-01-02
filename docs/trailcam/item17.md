# Item 17 in Trailcam

Item 17 keeps service credentials out of the agent's hands. It limits enrolled jobs to the access you grant and requires your approval for restricted actions. It runs only on x86-64 Linux with systemd. Trailcam runs without it on other platforms.

## Install

The interactive [Trailcam installer](https://trailcam.sh/install) offers Item 17 after installing Trailcam. If you install with npm or Bun directly, the first interactive setup or launch offers it instead. Unattended package installs and `--yes` on the web installer do not authorize Item 17 setup.

If Item 17 is already installed, Trailcam connects only its client. That leaves host services and keys alone. If the installed release is older than the one this Trailcam uses, Trailcam runs the newer release's installer instead. It shows its plan and asks before it updates the host. If Item 17 is not installed, read Item 17's plan before answering **y**. From an Item 17 release that has the setup page, a desktop session opens that plan and the following steps in your browser, and the system password window asks for admin rights; without a desktop they stay in the terminal. After the full installation, Item 17 scans for keys and offers to move supported keys into its credential store. The scan shows locations and types, not key values.

You can decline setup and install later as your normal user:

```sh
trailcam item17 install
```

Or stay in the chat and type `/item17 install`. See [Set up in the chat](#set-up-in-the-chat).

Use a trusted Trailcam executable and Bun installation from your normal login shell, not a project package runner or a project-controlled `PATH`. The shared [Item 17 installer](https://github.com/thesiclab/item17/blob/main/docs/install-contract.md) handles host changes and is the only part that may request sudo.

If you leave keys unsecured, Trailcam warns on every start until the keys are secured. Run `item17 secure` (or `~/.local/bin/item17 secure` if it isn't on your `PATH`) to review and move them. Trailcam doesn't scan on startup or warn if you never connected Item 17.

The receive-only status socket cannot grant privileges. Without a configured authority, the footer says **Status unavailable**. See [the credential indicator](https://github.com/thesiclab/item17#optional-credential-indicator-for-trailcam-or-omp) for existing authorities. The separate [operator extension](../../extensions/item17/README.md) is not required. No MCP servers are bundled.

## Set up in the chat

Type `/item17 install` to open setup above the input. It shows the same steps, plan, undo and test as Item 17's browser setup page, one step at a time, and the chat keeps working. Click a button, or press **Shift+F6** to go to the buttons, **Enter** to press one and **Esc** to go back to the chat. Only you can press them.

The agent explains each step in the chat. It gets the name of the step, the buttons, which button you pressed, how many checks passed, how many keys were found and of what kind, whether Tailscale is on this computer, and whether the phone page is on. It does not get your password, a key, where keys were found, or the setup log. If a step fails, **Show the agent the log** sends it the end of the log.

Your password goes to the system password window. Without one, such as over SSH, Trailcam steps aside for the `sudo` prompt and then comes back; **Ctrl+C** there stops setup, not the chat. A chat you opened beside another one, such as with **Shift+F5**, or restarted with `/fresh` has no terminal of its own and can't ask safely, so the panel sends you to `trailcam item17 install` in a terminal. Moving keys stays a terminal step: `item17 secure`.

**This needs an Item 17 release with `item17 install --no-browser` ([item17#367](https://github.com/thesiclab/item17/pull/367)). The release this Trailcam uses does not have it yet, so the panel says so and changes nothing.**

## See the state

Type `/item17` to open the Item 17 page above the input, and again to close it. It shows whether Item 17 is running, the approval window, Sas Mode, how many doors there are and what waits for you, with the command for each. You can keep typing in the chat while it is open.

Type `/item17 doors` for the enrolled doors: what each one reaches, the tiers of its actions and how its test at install went. The page only lists them. `/doors` adds or removes a door, and `/approvals tiers` changes a tier. `/item17 home` goes back.

Type `/item17 jobs` for the installed jobs: what each one does, when it runs and which doors it uses, as its job file says. It does not show when a job last ran. To add one, run `trailcam item17 job add` in a terminal.

In the fullscreen screen, the **Item 17** tab shows the same overview, and the window, Sas Mode, every door and every job stand on the photo. A light burns in what is open, on or active, and **needs you** marks what a waiting request is for. If a request fits no door or job there, the window is marked. Click a thing or press **F7**/**F8** to open its page. The tab only shows things: you approve and change them where you do now.

The live state comes from the [operator extension](../../extensions/item17/README.md). An enabled standard operator follows the running CLI on upgrade; a custom operator can stay external or [migrate once](../../extensions/item17/README.md#upgrade-an-existing-operator). Without it, the page only says whether Item 17 is installed on this computer. A value that cannot be read says **unknown**.

## Add a door, then a job

Type `/doors` to list enrolled doors and see their service and status. Choose **Add a door**, pick a template, and fill in its non-secret fields. Item 17 takes over the terminal for the hidden key prompt and the install plan. Select an existing door to review and confirm its removal. To add or remove a door in a paired setup, run `/doors` on the Item 17 host.

Start with one operation and one destination. This example uses a public example page and no credential. Save `example.json`:

```json
{
	"v": 2,
	"door": "example",
	"service": "Example page",
	"account": "public",
	"upstream": "https://example.com",
	"auth": { "type": "none" },
	"users": ["jobs"],
	"rows": [{ "id": "example-read", "methods": ["GET"], "path": { "exact": "/" }, "tier": "free" }],
	"test": { "method": "GET", "path": "/", "expect": 200 }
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

[helpers]
test = ["/usr/local/lib/trailcam-fw/tools/gw", "example", "GET", "/"]
```

A job that uses a door needs the `[helpers]` test, a harmless read that the installer runs to check the door.

Run `trailcam item17 job add example.toml`. Both commands ask for sudo and show the native plan before you answer **y**. The job grant is limited to the chosen row. The installation runs its TEST but leaves this example disabled. For a real service, provision the seal separately; put only its name in the door, never the credential in either file.

## Optional wallet

Run `trailcam item17 wallet setup` after the native install. This runs the wallet installer from the same verified framework release. Provision the required signer configuration and seals as described in the [wallet add-on guide](https://github.com/thesiclab/item17/tree/main/addons/wallet), and review the install plan before answering **y**. Wallet is not installed by `trailcam item17 install`.

## YubiKey connector

When Trailcam runs on the approval host over SSH, the YubiKey can stay plugged into the computer in front of you. A small service on that computer, the connector, passes your touch to the approval page.

**This needs an Item 17 release that has the connector ([item17#300](https://github.com/thesiclab/item17/pull/300)). The release this Trailcam uses does not have it yet, so setup says so and changes nothing.**

First [enrol the YubiKey on the approval host](https://github.com/thesiclab/item17/blob/main/docs/approve.md). Your computer needs Linux with systemd, `fido2-tools` and `openssl`. Run this on it as your own user, without sudo:

```sh
trailcam item17 connector setup https://approve.example.org laptop
```

`laptop` is the name you choose for this computer. If the page's name does not resolve there, add the page's IPv4 address at the end. Setup shows its plan and asks before it changes anything. It installs the connector from the verified Item 17 release, makes a signing key for it and starts `trailcam-connector.service` as a user service. If a step fails, setup takes everything back.

Setup then prints the remaining steps for the approval host, to run as root:

1. In `/etc/trailcam/site.toml`, under `[approve]`, add your computer with its private IPv4 address, for example `operator_devices = { laptop = "ADDRESS" }`. If the list is already there, keep its entries and add this one after a comma: a malformed list shuts out every device. Then run `systemctl restart trailcam-approve-web.service`. The page reads the list only when it starts, so the check is refused until you restart it.
2. Run the printed enrol command and compare the fingerprints before you answer **y**.

The printed commands use the prefix `trailcam`. If Item 17 on that host uses another one, put it in place of `trailcam` in `/etc/trailcam`, `trailcam-approve-web` and `trailcam-fw`. Leave `trailcam-connector-v1` in the enrol command as it is.

Back on your computer, `trailcam item17 connector check` makes one signed call to the page and shows the answer. It never asks for a touch.

With public Item 17, Trailcam's pop-up does not say **touch YubiKey** when the key blinks. That text comes from a file, `signers.json`, that public Item 17 does not write. If you use the [operator extension](../../extensions/item17/README.md), the request shows as **waiting**. Read it there or on the approval page before you touch the key.

`trailcam item17 connector remove` stops the service and deletes the program, its settings and its key from your computer. It then prints the command that removes the connector from the approval host.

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

Publish the numbered Item 17 release with its `install-item17.sh` asset first, then the Trailcam package that uses it, then the Trailcam installer site. The separate native archive pin in `packages/coding-agent/src/trailcam/item17-release.json` is only used by the optional wallet command and the YubiKey connector. To move it, set `revision` to the full commit ID of a published `native-<commit>` release and `sha256` to the checksum of its `item17-native.tar`.
