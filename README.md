# Trailcam CLI

**The harness for AI, powered by AI.** A terminal coding agent with your choice of model.

Trailcam gives your model its tools, guards and memory. It can also let a small model make small decisions along the way, such as which page of its memory fits your message.

Trailcam is a terminal coding counterpart from [The SiC Lab](https://github.com/thesiclab). Ask it to trace a function, change the code, and run the relevant tests in your checkout. It uses the model provider you choose and builds on the coding tools in Oh My Pi.

## Beta software

This software is in beta. It may contain bugs, behave unexpectedly, or change between releases. Using it may interrupt your work or cause data loss. Test it in an isolated environment with non-sensitive data, keep backups, and don’t rely on it for critical workloads.

The software is provided “as is” under the open-source [license](LICENSE) included with this release. We don’t promise that it will be error-free, secure, or suitable for your particular use. The license explains the warranty disclaimers and limits on liability for losses arising from use of the software, to the extent permitted by applicable law.

This notice does not change your open-source license rights, limit rights or remedies that the law does not allow us to limit, or override commitments in a separate written agreement.

## Install

Visit [trailcam.sh](https://trailcam.sh) for the installer and package-manager options. On macOS or Linux:

```sh
curl -fsSL https://trailcam.sh/install | bash
```

Trailcam needs Bun on `PATH`, even when installed with npm. The installer shows its plan and asks before installing anything. To remove Trailcam, run `trailcam uninstall`: it shows its plan, asks, moves Trailcam's folders aside instead of deleting them and removes the package ([Uninstall](docs/trailcam/home.md#uninstall)).

## Highlights

- [**Interactive tour**](docs/trailcam/home.md#interactive-tour): Try local tool details and a practice approval without sending a prompt. Replay with `/tutorial`.
- [**Split screen**](docs/trailcam/home.md#default-look): Chat on one side, live tool details on the other.
- [**In-app approvals**](extensions/item17/README.md#answer-a-request): With Item 17 set up, approval requests show up in Trailcam. A risky action waits for a YubiKey touch, a phone approval, or an open approval window.
- [**Item 17**](docs/trailcam/item17.md): The agent never holds the service key. A mint issues short-lived passes. A gate checks every request against the site's grants, and agentgateway attaches the real credential.
- [**Built-in guards**](docs/trailcam/guards.md): Secret guard, output redaction, the [classic GitHub token block](docs/trailcam/item17.md#github-tokens), and the [access map](extensions/item17/README.md#the-access-map). The agent says what it can and cannot do now and records changes to its access.
- [**Hooks**](docs/trailcam/hooks.md): Switch the shipped guards on or off and run your own commands and modules at seven moments of a session. `/hooks` lists them all.
- [**Essence**](docs/trailcam/essence.md): The portrait, landscapes, and sketchbook carry memory across sessions. On by default when the Essence companion is installed.
- **Bridge and inbox**: Talk to the running session from Open WebUI on your phone with [`/bridge`](docs/trailcam/bridge.md). Use [`/inbox`](docs/trailcam/inbox.md) to bring screenshots and files from a Telegram inbox into the session.
- [**Hermes room**](docs/trailcam/room.md): Pair your personal Hermes agent with the terminal, address either agent or both, and see the shared replies in Trailcam.

## Run from a checkout

For a Linux development checkout, use Bun 1.4.5 (the version in [Trailcam CI](.github/workflows/trailcam-ci.yml)), CMake, and the [pinned Rust toolchain](rust-toolchain.toml).

```sh
git clone https://github.com/thesiclab/trailcam.git
cd trailcam
bun install --frozen-lockfile
OMP_NATIVE_CARGO_PROFILE=ci bun run build:native
./trailcam --help
```

Run `./trailcam` to start a session. To work in another project, invoke the checkout’s `trailcam` launcher by its full path from that project. Use `/login` for a supported provider, or configure a [local model or other provider](docs/providers.md).

## What’s on main

- **Your settings and sessions:** Trailcam defaults to `~/.trailcam`. You can start fresh or [import an existing Oh My Pi home](docs/trailcam/home.md).
- **Extensions:** Review and [approve executable extensions](docs/trailcam/extension-trust.md) before loading them. Approval controls what loads; it does not sandbox the code afterward.
- **Network access:** Trailcam uses a bundled model catalog. See the [network defaults](docs/trailcam/network.md) for what it contacts at startup and when you use a provider.

The agent knows Trailcam, Item 17, Essence and [The SiC Lab](docs/trailcam/sic-lab.md) from docs built into the package; it reads them at `trailcam://`.

See the [fork documentation](docs/trailcam/) for Trailcam-specific behavior and the [Oh My Pi manual](https://github.com/can1357/oh-my-pi/blob/v19.4.10/README.md) for shared tools and commands. The upstream installers install Oh My Pi, not Trailcam.

## Release channels

- **`latest`** (`npm install --global @thesiclab/trailcam`): releases a maintainer cuts and publishes to npm by hand.
- **Release candidates** (GitHub prereleases, not on npm): a build of the next release to try before it ships: `trailcam update --rc`. See [releases](https://github.com/thesiclab/trailcam/releases).
- **Nightly** (GitHub prerelease, not on npm): built automatically each night from `main` merged with the newest Oh My Pi release, when the merge is clean and CI and the release build pass: `trailcam update --nightly`.

Each stable [release](https://github.com/thesiclab/trailcam/releases) attaches the tarball it published to npm, `trailcam-X.Y.Z.tgz`, with `SHA256SUMS`. When a release candidate was built at the same commit for that version, the stable release ships those tested bytes. Release candidates carry their tarball and checksum; the nightly carries its tarball too.

For an older updater that does not support these tarballs, use the URL on the GitHub release page: `bun add -g <tarball URL>` (npm: `npm install --global --allow-remote=all <tarball URL>`). Use the same tool you installed Trailcam with; `which -a trailcam` shows which one runs first. npm 12 refuses installs from a URL by default; `--allow-remote=all` allows it for that one command only.

Switch back to `latest` with `bun add -g @thesiclab/trailcam@latest` (npm: `npm install --global @thesiclab/trailcam@latest`). See [releasing](docs/trailcam/releasing.md).

Already on the unscoped `trailcam` package? Switch once the scoped package has a `latest` release. This only removes the old package if that check succeeds: `npm view @thesiclab/trailcam@latest version --registry=https://registry.npmjs.org && npm uninstall -g trailcam && npm i -g @thesiclab/trailcam` (Bun: run the same `npm view` check first, then `bun remove -g trailcam && bun add -g @thesiclab/trailcam`). Your command, settings and sessions stay the same.

> [!WARNING]
> Nightly builds merge new [Oh My Pi](https://github.com/can1357/oh-my-pi) releases automatically. No person reviews that upstream code before it ships. The only gates are a license and notice check on the merge and CI's build and smoke test, which prove it builds and starts, not that it is safe or correct. Use `latest` unless you want upstream changes the day they land.

## Attribution

Trailcam is an independent fork of [Oh My Pi](https://github.com/can1357/oh-my-pi), itself based on [Pi](https://github.com/badlogic/pi-mono) by Mario Zechner. Neither upstream project endorses or is affiliated with Trailcam.

Upstream code: © 2025 Mario Zechner, © 2025–2026 Can Bölük, © 2026 Stencil Labs, Inc. See the [MIT license](LICENSE) and [NOTICE.md](NOTICE.md) for attribution and third-party licenses.
