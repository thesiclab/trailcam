# Trailcam dependency licenses

**A green PR is not permission to release.** The [inventory](licenses.md) lists each held package, version, declared license and recommended action. A hold means “do not distribute yet,” not that the package must be relicensed. `pack.ts` stops before creating a tarball while any hold remains.

## Run the check

From the repository root with Bun 1.4.5, the repository Rust toolchain and a frozen workspace install:

```sh
bun scripts/trailcam/license-scan.ts --fetch --check
```

This is the PR check. It verifies npm archives against the lockfile SHA-512 digests and reads Cargo metadata for all features and targets with `--locked`. `--fetch` permits fetching missing archives from the public npm registry and Cargo sources. No package code is run by the scan. Omit `--fetch` to use only cached inputs. Standalone site and extension installs are not needed. If `cargo-deny` is installed, also run `cargo deny check licenses` at the repository root.

When a lockfile or decision changes, run `bun scripts/trailcam/license-scan.ts --fetch --write` and review **both** `docs/trailcam/licenses.md` and `THIRD-PARTY-NOTICES`. `--check` recomputes both files without changing them. Missing evidence, changed output, changed or unused holds, and unrecorded out-of-policy licenses fail CI. `--release` additionally rejects _all_ held packages; the packer uses it for all modes, including `--from-dist`.

## Coverage

- npm: every resolution in the root, `site`, and `.omp/tools` Bun lockfiles and the standalone extension example's `package-lock.json`. This includes development, optional and alternate-platform packages. Registry archives supply their own exact manifests and top-level notice files. Workspace packages and patched resolutions use their checked-out or installed manifests.
- Rust: both the workspace and `sdk/rust/omp-rpc` lockfiles, joined to Cargo metadata by name, exact version and source. Path packages remain distinct across the two workspaces. For lock-only entries, the scanner also reads exact registry or workspace manifests.
- The inventory covers lockfiles, not every item in the finished artifact. Keep the CLI and native component notices for bundled/vendored material. The separate optional `@thesiclab/essence` package is declared in the release manifest, not resolved in these lockfiles; see [Essence licensing](essence.md#licenses). Add standalone lockfiles to the scanner when adding projects.

`THIRD-PARTY-NOTICES` associates each identity with its declaration and available license/notice texts. Identical texts appear once. If the published package has no top-level license or notice text, the entry says so: consult the component notices and original source for shipped material. The generated inventory does not certify that every distribution obligation has been met.

## What the release contains

The release workflow publishes an npm tarball, not a standalone compiled executable. Inspect it with `tar -tzf dist/trailcam-1.0.0.tgz` (substitute the packaged version). Its executable is bundled JavaScript. A package name in the all-lockfile notices is not evidence that its code ships.

Of the 53 npm identities outside the general allow list in the audited lockfiles, only `axe-core@4.14.1` contributes code to the tarball. The browser audit embeds the publisher's `axe.min.js` as text. The inventory and shipped notices retain Deque's copyright, MPL-2.0, third-party notices and a link to the exact upstream source. The other 52 identities have `[[excluded]]` records with evidence for non-distribution, not blanket approvals.

During `gen:bundle --trailcam`, Bun reports the inputs contributing bytes to the CLI, the embedded stats dashboard and the five embedded relay extension entrypoints. CI builds that payload and rejects excluded npm identities found in those inputs, including under aliases. The release packer stages only its declared sidecars and verifies the build receipt against their bytes and the policy. `--from-dist` requires the same receipt. Neither the hosted export-viewer JS nor development dependencies are staged in the npm tarball.

## Resolving a hold

The scanner reads `deny.toml` for both ecosystems. `AND` requires all obligations; `OR` allows a permissive alternative; a `WITH` exception must match in full. The existing `uluru@3.1.0` MPL exception is Rust-only. No new license is globally allowed.

A maintainer can remove/replace the dependency, or document why this exact use may ship. In `scripts/trailcam/license-decisions.toml`, remove the exact package from its `[[hold]]` and record an approved `[[decision]]` with `ecosystem`, `name`, `version`, `source`, the exact `license`, and a `reason` recording scope and obligations. Replace `decision = []` when adding the first decision. A missing declaration is not eligible for approval without first establishing its license. For a Rust approval keep cargo-deny's crate-specific policy in agreement. Regenerate both outputs and run `--check` and `--release`.

The earlier offline diagnostic modes (`--report` and `--notices`) can inspect locally installed manifests or Bun caches when verified archives are unavailable. Upstream notice hints in a diagnostic report do not establish a declaration. Use `--write`, not diagnostic output, for committed artifacts.
