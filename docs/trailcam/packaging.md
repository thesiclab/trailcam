# Trailcam CLI

Build the npm tarball from a checkout with its workspace dependencies installed:

```sh
bun scripts/trailcam/pack.ts
```

The script builds the export viewer and the CLI with the Trailcam trust entry, then packs `dist/trailcam-<version>.tgz` using `trailcam.version.json`. The staging manifest exposes only the `trailcam` launcher and declares the dependencies needed by the bundle. The workspace manifest and bin map are unchanged. The archive keeps the upstream licensing, authors, contributors and third-party notices.

Packing checks the [dependency inventory and release holds](license-scan.md) before building. Prepare the verified archives with `bun scripts/trailcam/license-scan.ts --fetch --check`; the packer then works offline. A held dependency blocks the release even when CI passes. The tarball includes the complete lockfile notices alongside the CLI and native component notices.

The manifest pins the optional, separate [`@thesiclab/essence` 3.9.0 companion](https://github.com/thesiclab/essence/tree/v3.9.0). Its engine, MIT licensed like Trailcam, is not part of Trailcam's archive. Setup is local: with the companion installed, the first session that has a chat model creates the profile's private store, turns Essence on and says so once; `/essence` changes the store or turns it off. Set `TRAILCAM_NO_ESSENCE=1` to skip it completely. [Memory, learning, undo and opt-out](https://github.com/thesiclab/trailcam/blob/main/docs/trailcam/essence.md).

Release the companion first. Before uploading a publishable CLI artifact, the release builder verifies both public companion archives: npm `dist.integrity`, the Sigstore signature from Essence's release workflow on `main`, and the source commit of each version tag. It caches dependencies with lifecycle scripts disabled, then asks npm to install **only Trailcam** in a new prefix with no external network. Publication requires the resolved optional dependency to match the authenticated `3.9.0` bytes and the installed-pair PTY tests to pass.

For local acceptance **do not execute candidate archives on the operator's machine**. Use a disposable Linux runner as a non-root user, with loopback as its only network interface, no credentials, no host home or agent sockets, read-only verified inputs and toolchain, and only disposable scratch writable. A new `HOME` or a read-only host home alone is not isolation. The release job constructs that environment; inside it, the installer also confines candidate processes with Landlock. Authenticate all three tarballs against independently trusted digests before staging them. On that runner, from the verification checkout:

```sh
bash scripts/trailcam/essence-run-pair.sh "$cli_tgz" "$native_tgz" "$legacy_tgz" \
  "$dedicated_npm_cache" "$new_dir" --sha256 "$cli_sha256" "$native_sha256" "$legacy_sha256"
```

`new_dir` must not exist. For an unpublished native candidate only, append `--candidate-registry`: a temporary loopback registry seeds its packument and is stopped **before** the CLI-only install. This exercises optional dependency resolution, not public availability or provenance. Never use that option for publication. The installed-pair gate checks an edited historical store after interactive startup, pending edits and disabled rules after reinstall, and deterministic loopback chat and learning, not live inference. Missing inputs are a release failure; ordinary development can skip these tests.

The `extensions/item17/` directory contains the optional operator extension. Trailcam does not load it automatically. The [native Item 17 installer](https://github.com/thesiclab/trailcam/blob/main/docs/trailcam/item17.md) is a separate, explicit Linux/systemd operation. Neither first launch nor a normal npm install downloads the framework or enables system services.

Offline options:

- `--skip-export-viewer` reuses `packages/coding-agent/src/export/html/viewer.generated.json` from a successful viewer build. It still builds the CLI and requires its installed build dependencies. The manifest must match the viewer hosted for the packaged version; no placeholder is generated.
- `--from-dist` skips both builds and packs the CLI and sidecars already in `packages/coding-agent/dist/trailcam/`. Build them from the same checkout and version with `bun run gen:bundle --trailcam` in `packages/coding-agent/`; repacking does not rewrite built code. Packing itself does not contact a registry.

Install the tarball with Bun (`bun add -g ./dist/trailcam-<version>.tgz`). Dependencies must be available to the installer. Then run `trailcam --help` or run `bun scripts/trailcam/smoke.ts` in the checkout (pass a bundled `dist/cli.js` path to check that entrypoint instead).

The tarball does not publish an upstream package or include a standalone Bun executable. Upgrade a Bun or npm global installation with `trailcam update`, or install a newer local tarball. See [Releasing](releasing.md).
