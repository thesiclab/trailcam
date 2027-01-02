# Trailcam CLI

Trailcam is a coding agent from [The SiC Lab](https://github.com/thesiclab) that runs multiple sessions in one terminal. Ask it to run tests in one chat and trace a function in another. Switching chats doesn't stop either job.

## Install

```sh
npm install --global @thesiclab/trailcam
```

Trailcam needs Bun on `PATH`. See [trailcam.sh](https://trailcam.sh) for other install options.

## Highlights

- [**Live chats**](https://github.com/thesiclab/trailcam/blob/main/docs/trailcam/home.md#live-chats): In the default fullscreen view, press **Shift+F5** in Home or Chat, or type `/new` in Chat, to open another session. Click a tree or use **Alt+←/→** to switch. Each chat keeps its own draft, history, tool activity and pending questions.
- [**Split screen**](https://github.com/thesiclab/trailcam/blob/main/docs/trailcam/home.md#default-look): Chat on one side, live tool details on the other.
- [**In-app approvals**](https://github.com/thesiclab/trailcam/blob/main/extensions/item17/README.md#answer-a-request): With Item 17 set up, approval requests show up in Trailcam. A risky action waits for a YubiKey touch, a phone approval, or an open approval window.
- [**Item 17**](https://github.com/thesiclab/trailcam/blob/main/docs/trailcam/item17.md): The agent never holds the service key. A mint issues short-lived passes. A gate checks every request against the site's grants, and agentgateway attaches the real credential.
- [**Improve**](https://github.com/thesiclab/trailcam/blob/main/docs/trailcam/improve.md): Give `/improve` a goal you can measure, such as faster tests. It tries changes in a separate copy and keeps only measured wins on a new branch.
- [**Built-in guards**](https://github.com/thesiclab/trailcam/blob/main/docs/trailcam/guards.md): Secret guard, output redaction, the [classic GitHub token block](https://github.com/thesiclab/trailcam/blob/main/docs/trailcam/item17.md#github-tokens), and the [access map](https://github.com/thesiclab/trailcam/blob/main/extensions/item17/README.md#the-access-map). The agent says what it can and cannot do now.
- [**Hooks**](https://github.com/thesiclab/trailcam/blob/main/docs/trailcam/hooks.md): Switch the shipped guards on or off and run your own commands and modules at seven moments of a session. `/hooks` lists them all.
- [**Essence**](https://github.com/thesiclab/trailcam/blob/main/docs/trailcam/essence.md): Memory carries across sessions. Trailcam looks up relevant notes as it works, before actions and when tools fail. On by default when the Essence companion is installed.
- **Bridge and inbox**: Talk to the running session from Open WebUI on your phone with [`/bridge`](https://github.com/thesiclab/trailcam/blob/main/docs/trailcam/bridge.md). Use [`/inbox`](https://github.com/thesiclab/trailcam/blob/main/docs/trailcam/inbox.md) to bring screenshots and files from a Telegram inbox into the session.
- [**Voice**](https://github.com/thesiclab/trailcam/blob/main/docs/trailcam/voice.md): Type `/voice` in a chat, talk, and hear the answer. An optional add-on for a Linux desktop, with local speech by default.
- [**Hermes room**](https://github.com/thesiclab/trailcam/blob/main/docs/trailcam/room.md): Pair your personal Hermes agent with the terminal, address either agent or both, and see the shared replies in Trailcam.

## Build the tarball

Build the npm tarball from a checkout with its workspace dependencies installed:

```sh
bun scripts/trailcam/pack.ts
```

The script builds the export viewer and the CLI with the Trailcam trust entry, then packs `dist/trailcam-<version>.tgz` using `trailcam.version.json`. The staging manifest exposes only the `trailcam` launcher and declares the dependencies needed by the bundle. The workspace manifest and bin map are unchanged. The archive keeps the upstream licensing, authors, contributors and third-party notices.

Packing checks the [dependency inventory and release holds](license-scan.md) before building. Prepare the verified archives with `bun scripts/trailcam/license-scan.ts --fetch --check`; the packer then works offline. A held dependency blocks the release even when CI passes. The tarball includes the complete lockfile notices alongside the CLI and native component notices.

The manifest pins the optional, separate [`@thesiclab/essence` 7.2.0 companion](https://github.com/thesiclab/essence/tree/v7.2.0). Its engine, MIT licensed like Trailcam, is not part of Trailcam's archive. Setup is local. Use `/essence` to change the profile's private store or turn it off. Set `TRAILCAM_NO_ESSENCE=1` to skip it completely. [Memory, learning, undo and opt-out](https://github.com/thesiclab/trailcam/blob/main/docs/trailcam/essence.md).

Release the companion first. Before uploading a publishable CLI artifact, the release builder verifies both public companion archives: npm `dist.integrity`, the Sigstore signature from Essence's release workflow on `main`, and the source commit of each version tag. It caches dependencies with lifecycle scripts disabled, then asks npm to install **only Trailcam** in a new prefix with no external network. Publication requires the resolved optional dependency to match the authenticated `7.2.0` bytes and the installed-pair PTY tests to pass.

For local acceptance **do not execute candidate archives on the operator's machine**. Use a disposable Linux runner as a non-root user, with loopback as its only network interface, no credentials, no host home or agent sockets, read-only verified inputs and toolchain, and only disposable scratch writable. A new `HOME` or a read-only host home alone is not isolation. The release job constructs that environment; inside it, the installer also confines candidate processes with Landlock. Authenticate all three tarballs against independently trusted digests before staging them. On that runner, from the verification checkout:

```sh
bash scripts/trailcam/essence-run-pair.sh "$cli_tgz" "$native_tgz" "$legacy_tgz" \
  "$dedicated_npm_cache" "$new_dir" --sha256 "$cli_sha256" "$native_sha256" "$legacy_sha256"
```

`new_dir` must not exist. For an unpublished native candidate only, append `--candidate-registry`: a temporary loopback registry seeds its packument and is stopped **before** the CLI-only install. This exercises optional dependency resolution, not public availability or provenance. Never use that option for publication.

Both the release build and approval-free Trailcam CI run the installed-pair gate. In a disposable profile, it edits a stroke through `/essence browse`, saves it, and uses `u` to restore the original file. It checks the disk contents, page revisions and Undo history, then saves another edit and verifies that leaving the browser keeps the edit but drops Undo. The gate also checks an edited historical store after interactive startup, pending edits and disabled rules after reinstall, and deterministic loopback chat and learning, not live inference. Missing inputs are a release failure; ordinary development can skip these tests.

The `extensions/item17/` directory contains the optional [operator setup](https://github.com/thesiclab/trailcam/blob/main/extensions/item17/README.md#upgrade-an-existing-operator). Installations that did not opt in stay off. For an enabled standard operator, the running CLI supplies the code and the approved directory supplies the site settings. The [native Item 17 installer](https://github.com/thesiclab/trailcam/blob/main/docs/trailcam/item17.md) is a separate, explicit Linux/systemd operation. Neither first launch nor a normal npm install downloads the framework or enables system services.

Offline options:

- `--skip-export-viewer` reuses `packages/coding-agent/src/export/html/viewer.generated.json` from a successful viewer build. It still builds the CLI and requires its installed build dependencies. The manifest must match the viewer hosted for the packaged version; no placeholder is generated.
- `--from-dist` skips both builds and packs the CLI and sidecars already in `packages/coding-agent/dist/trailcam/`. Build them from the same checkout and version with `bun run gen:bundle --trailcam` in `packages/coding-agent/`; repacking does not rewrite built code. Packing itself does not contact a registry.

Install the tarball with Bun (`bun add -g ./dist/trailcam-<version>.tgz`). Dependencies must be available to the installer. Then run `trailcam --help` or run `bun scripts/trailcam/smoke.ts` in the checkout (pass a bundled `dist/cli.js` path to check that entrypoint instead).

The tarball does not publish an upstream package or include a standalone Bun executable. Upgrade a Bun or npm global installation with `trailcam update`, or install a newer local tarball. See [Releasing](releasing.md).

## Attribution

Trailcam is an independent fork of [Oh My Pi](https://github.com/can1357/oh-my-pi), itself based on [Pi](https://github.com/badlogic/pi-mono) by Mario Zechner. Neither upstream project endorses or is affiliated with Trailcam.
