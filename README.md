# Trailcam CLI

Trailcam is a terminal coding counterpart from [The SiC Lab](https://github.com/thesiclab). Ask it to trace a function, change the code, and run the relevant tests in your checkout. It uses the model provider you choose and builds on the coding tools in Oh My Pi.

## Install

Visit [trailcam.sh](https://trailcam.sh) for the installer and package-manager options. On macOS or Linux:

```sh
curl -fsSL https://trailcam.sh/install | bash
```

Trailcam needs Bun on `PATH`, even when installed with npm. The installer shows its plan and asks before installing anything. To remove Trailcam, run `trailcam uninstall`: it shows its plan, asks, moves Trailcam's folders aside instead of deleting them and removes the package ([Uninstall](docs/trailcam/home.md#uninstall)).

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

## Features

- **The look:** every session opens full screen, with framed messages on the left and tool details on the right; thinking stays folded until Ctrl+T. [Default look](docs/trailcam/home.md#default-look).
- **Approvals and background work:** routine tool calls run without prompts, and bigger jobs go to background agents on your own model. Your settings win. [Approvals and background work](docs/trailcam/home.md#approvals-and-background-work).
- **The bridge:** talk to the running session from Open WebUI on your phone or tablet. Off until you run `/bridge on`. [Set up the bridge](docs/trailcam/bridge.md).
- **Inbox folders:** let the agent read files and screenshots that another program (for example a Telegram bot) drops in a folder. Off until you run `/inbox add`. [Inbox folders](docs/trailcam/inbox.md).
- **Kiosk feed:** publish the session's background work to a folder a status screen reads. Off until you run `/kiosk on`. [Kiosk feed](docs/trailcam/kiosk.md).
- **Item 17:** credentials and approvals behind a gate, with a window you open and a key you touch. [Item 17](docs/trailcam/item17.md).
- **Ollama on another machine:** run `/login`, choose **Ollama (address)** and type the address; its models show in the model picker. [Ollama on another machine](docs/providers.md#ollama-on-another-machine).

## What’s on main

- **Your settings and sessions:** Trailcam defaults to `~/.trailcam`. You can start fresh or [import an existing Oh My Pi home](docs/trailcam/home.md).
- **Extensions:** Review and [approve executable extensions](docs/trailcam/extension-trust.md) before loading them. Approval controls what loads; it does not sandbox the code afterward.
- **Network access:** Trailcam uses a bundled model catalog. See the [network defaults](docs/trailcam/network.md) for what it contacts at startup and when you use a provider.
- **Identity and memory:** Trailcam includes the MIT [Essence adapter](docs/trailcam/essence.md). The npm package installs the MIT Essence companion as a separate optional dependency. A source checkout can use an existing local Essence install. Set `TRAILCAM_NO_ESSENCE=1` to turn it off.

The agent knows Trailcam, Item 17, Essence and [The SiC Lab](docs/trailcam/sic-lab.md) from docs built into the package; it reads them at `trailcam://`.

See the [fork documentation](docs/trailcam/) for Trailcam-specific behavior and the [Oh My Pi manual](https://github.com/can1357/oh-my-pi/blob/v19.4.10/README.md) for shared tools and commands. The upstream installers install Oh My Pi, not Trailcam.

## Release channels

- **`latest`** (`npm install --global @thesiclab/trailcam`): releases a maintainer cuts and publishes to npm by hand.
- **Release candidates** (GitHub prereleases, not on npm): a build of the next release to try before it ships: `trailcam update --rc`. See [releases](https://github.com/thesiclab/trailcam/releases).
- **Nightly** (GitHub prerelease, not on npm): built automatically each night from `main` merged with the newest Oh My Pi release, when the merge is clean and CI and the release build pass: `trailcam update --nightly`.

Each stable [release](https://github.com/thesiclab/trailcam/releases) has the exact tarball npm serves attached, `trailcam-X.Y.Z.tgz`, with a `SHA256SUMS` file. Release candidates and the nightly carry their tarball too.

Trailcam 1.3.5 and older have no `--rc` or `--nightly`. There, install the tarball with Bun, which the Trailcam installer uses: `bun add -g https://github.com/thesiclab/trailcam/releases/download/nightly/trailcam-nightly.tgz` (a release candidate's URL is on its release page). With npm, only if you installed Trailcam with npm: `npm install --global --allow-remote=all <same URL>`. Use the same tool you installed Trailcam with; `which -a trailcam` shows which one runs first. npm 12 refuses installs from a URL by default; `--allow-remote=all` allows it for that one command only.

Switch back to `latest` with `bun add -g @thesiclab/trailcam@latest` (npm: `npm install --global @thesiclab/trailcam@latest`). See [releasing](docs/trailcam/releasing.md).

Already on the unscoped `trailcam` package? Switch once the scoped package has a `latest` release. This only removes the old package if that check succeeds: `npm view @thesiclab/trailcam@latest version --registry=https://registry.npmjs.org && npm uninstall -g trailcam && npm i -g @thesiclab/trailcam` (Bun: run the same `npm view` check first, then `bun remove -g trailcam && bun add -g @thesiclab/trailcam`). Your command, settings and sessions stay the same.

> [!WARNING]
> Nightly builds merge new [Oh My Pi](https://github.com/can1357/oh-my-pi) releases automatically. No person reviews that upstream code before it ships. The only gates are a license and notice check on the merge and CI's build and smoke test, which prove it builds and starts, not that it is safe or correct. Use `latest` unless you want upstream changes the day they land.

## In the workshop

The lab is developing a [work shelf](https://github.com/thesiclab/trailcam/issues/40) to show tasks and background agents above the chat input. It is not on `main`. [Item 17](https://github.com/thesiclab/trailcam/issues/12), the lab’s credential and approval system, does not come with this checkout. Follow [Trailcam issues](https://github.com/thesiclab/trailcam/issues) for current work.

## Attribution

Trailcam is an independent fork of [Oh My Pi](https://github.com/can1357/oh-my-pi), itself based on [Pi](https://github.com/badlogic/pi-mono) by Mario Zechner. Neither upstream project endorses or is affiliated with Trailcam.

Upstream code: © 2025 Mario Zechner, © 2025–2026 Can Bölük, © 2026 Stencil Labs, Inc. See the [MIT license](LICENSE) and [NOTICE.md](NOTICE.md) for attribution and third-party licenses.
