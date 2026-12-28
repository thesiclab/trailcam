# Release Trailcam

Only publishing a stable (non-prerelease) GitHub release starts the npm publish. Merges, release candidates, nightlies, tags, and drafts do not. npm only carries `latest`; release candidates and nightlies are GitHub prereleases. The `@thesiclab/trailcam` npm package takes its release version from `trailcam.version.json`, independently of upstream package versions.

## One-time publishing setup (Dan)

1. After the rename merges, build a real prerelease on a clean Linux x86-64 machine that holds no npm credentials (no `npm login`, no `.npmrc` token). The build helper installs the official Linux x86-64 Bun release, so it does not run on macOS or ARM. From the repo root of a clean checkout of `thesiclab/trailcam`:

   ```sh
   bun install --frozen-lockfile --linker=hoisted
   base=$(node -p "require('./trailcam.version.json').version")
   version="$base-nightly.$(date -u +%Y%m%d)"
   TRAILCAM_FETCH_LICENSES=1 TRAILCAM_PACK_VERSION="$version" bash scripts/trailcam/build-check.sh bun scripts/trailcam/pack.ts
   ```

   Copy only `dist/trailcam-$version.tgz` to your trusted publishing machine. Use an npm CLI with `npm stage` support. Log in as `thesiclab-admin`, with write access to `@thesiclab`, confirm `npm whoami`, and stage the tarball on a separate tag. [Staging creates the package record](https://docs.npmjs.com/cli/v11/commands/npm-stage) without publishing to `latest`. Log out afterwards so the session token is revoked.

   ```sh
   npm login --registry=https://registry.npmjs.org
   npm whoami --registry=https://registry.npmjs.org
   npm stage publish ./trailcam-*-nightly.*.tgz --access public --tag bootstrap --registry=https://registry.npmjs.org --@thesiclab:registry=https://registry.npmjs.org
   npm logout --registry=https://registry.npmjs.org
   ```

   Leave this version staged. Do not approve it or reuse its version for a nightly release.

2. In [GitHub environment settings](https://github.com/thesiclab/trailcam/settings/environments), create or configure `npm-release`. Under **Deployment branches and tags**, choose **Selected branches and tags**. Add one rule: **Tag**, pattern `v*`. Leave no **Branch** rules. Do not rely on automatic environment creation: it creates an unprotected environment. See [GitHub's environment instructions](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments).
3. In [the package settings](https://www.npmjs.com/package/@thesiclab/trailcam/access), configure its **GitHub Actions** trusted publisher: organization `thesiclab`, repository `trailcam`, workflow filename `trailcam-release.yml`, environment name `npm-release`. Allow direct `npm publish`. Replace any existing entry for this workflow that leaves the environment blank; do not keep both. The repository and package must be public for provenance. See [npm trusted publishing](https://docs.npmjs.com/trusted-publishers).
4. After the first scoped **stable** release, verify `npm view @thesiclab/trailcam@latest version bin.trailcam repository.url`. Check the stable version, `dist/cli.js`, and `thesiclab/trailcam`. Only then [deprecate the old package](https://docs.npmjs.com/deprecating-and-undeprecating-packages-or-package-versions) as its maintainer:

   ```sh
   npm deprecate trailcam "Moved: npm uninstall -g trailcam && npm i -g @thesiclab/trailcam. The command is still trailcam."
   npm view trailcam@1.0.2 deprecated
   ```

   Existing 1.0.2 installations only check the old name; they cannot switch automatically. npm shows this message on installs of the old name, not at CLI startup. Keep the old package available. Wait for the scoped stable release before deploying the updated website installer.

## Native packages

Trailcam's native code is seven npm packages: `@thesiclab/trailcam-natives` and one per platform (Linux, macOS and Windows, each for x64 and arm64). Their version is `natives` in `trailcam.version.json`, separate from Trailcam's own. Raise it before every publish.

1. Run [**Trailcam native packages**](https://github.com/thesiclab/trailcam/actions/workflows/trailcam-natives.yml) on `main`. It builds all six platforms and packs the seven tarballs with `SHA256SUMS`. It never publishes.
2. On your trusted publishing machine, download and check them. Replace `RUN_ID` with the long number at the end of the run's web address (`…/actions/runs/RUN_ID`), not the short `#` number beside its name:

   ```sh
   gh run download RUN_ID --repo thesiclab/trailcam --name trailcam-natives --dir trailcam-natives
   cd trailcam-natives
   sha256sum --check --strict SHA256SUMS
   ```

3. Log in as `thesiclab-admin` and publish, the platform packages first because the main one depends on them. If an upload fails, run the loop again: it skips what is already on npm.

   ```sh
   npm login --registry=https://registry.npmjs.org
   for file in ./trailcam-natives-[a-z]*.tgz ./trailcam-natives-[0-9]*.tgz; do
     spec=$(tar -xOzf "$file" package/package.json | node -p 'const p = JSON.parse(require("fs").readFileSync(0)); p.name + "@" + p.version')
     if [ -n "$(npm view "$spec" version --registry=https://registry.npmjs.org --@thesiclab:registry=https://registry.npmjs.org 2>/dev/null)" ]; then echo "$spec is already on npm"; continue; fi
     npm publish "$file" --access public --registry=https://registry.npmjs.org --@thesiclab:registry=https://registry.npmjs.org || break
   done
   npm logout --registry=https://registry.npmjs.org
   ```

## Stable releases (`latest`)

1. Bump `trailcam.version.json` to the next stable `X.Y.Z` in a PR and merge it. Leave upstream package versions intact.
   The version-bump PR must move the entries under `## [Unreleased]` into a dated `## [X.Y.Z] - YYYY-MM-DD` section, leaving `Unreleased` empty.
2. Build and test a release candidate at that merged commit. After Dan approves, publish the GitHub release tagged `vX.Y.Z` at the same commit. Do not mark it as a prerelease.
3. **Publish Trailcam to npm** looks for the highest-numbered published `vX.Y.Z-rc.N` at that exact commit that has `trailcam-X.Y.Z.tgz`. It verifies `SHA256SUMS` and publishes those bytes with npm OIDC and provenance. If no matching RC tarball exists, it runs the usual build and release checks instead. A matching RC with missing or invalid checksums fails the release rather than rebuilding.
4. After npm publish succeeds, [**Attach the npm tarball to a Trailcam release**](../../.github/workflows/trailcam-release-assets.yml) attaches the same workflow artifact and its `SHA256SUMS`, and adds the install line to the notes. It does not wait for the npm registry; if only attachment fails, rerun that job while the artifact is still retained.

Install with `npm install --global @thesiclab/trailcam` and keep Bun on `PATH`. `trailcam --version` reports both versions; `trailcam update` updates the global installation with the manager that installed it (Bun or npm); `--rc`, `--nightly` and `--version X` pick the channel ([Update](home.md#update)). The [update notice](network.md#cli-update-notice) never installs anything.

Release candidates, nightlies, and stable releases without a matching RC build through [`trailcam-build.yml`](../../.github/workflows/trailcam-build.yml): it writes the packed version into `trailcam.version.json` (so `trailcam --version` reports it), then runs the verified Bun build and smoke check, the packer, and the Essence release gate. It reuses the Rust build that Trailcam CI saved from a push to `main`, and compiles only what that build does not match.

## Release candidates (GitHub prereleases)

1. Run [**Trailcam release candidate**](https://github.com/thesiclab/trailcam/actions/workflows/trailcam-rc.yml) with a version `X.Y.Z-rc.N` (for example `1.3.9-rc.1`) and the branch, tag or commit to build (default `main`). The workflow sets the packed version for you.
2. The workflow publishes the GitHub prerelease `vX.Y.Z-rc.N` with `trailcam-X.Y.Z.tgz` and `SHA256SUMS`. The `-rc.N` suffix is only in the GitHub tag: the package and `trailcam --version` report `X.Y.Z`. This workflow never publishes to npm.

Install a release candidate (Bun must be on `PATH`):

```sh
trailcam update --rc            # the newest release candidate
trailcam update --rc 1.3.9-rc.1 # a given one
```

If your installed updater does not support final-version RC tarballs, use the tarball URL from the GitHub prerelease page:

```sh
bun add -g https://github.com/thesiclab/trailcam/releases/download/v1.3.9-rc.1/trailcam-1.3.9.tgz
```

Or with npm, only if you installed Trailcam with npm:

```sh
npm i -g --allow-remote=all https://github.com/thesiclab/trailcam/releases/download/v1.3.9-rc.1/trailcam-1.3.9.tgz
```

Use the same tool you installed Trailcam with; `which -a trailcam` shows which one runs first. npm 12 refuses installs from a URL by default; `--allow-remote=all` allows it for this command only.

The [update notice](network.md#cli-update-notice) compares the running version with npm `latest`; an RC reporting `1.3.9` stays quiet until npm carries a version newer than `1.3.9`. Switch back with `bun add -g @thesiclab/trailcam@latest` (npm: `npm i -g @thesiclab/trailcam@latest`).

The workflow creates the tag with the workflow's own token. The `release-tag-creators` tag ruleset must exclude `refs/tags/v*-rc.*` for that; `release-tags-immutable` still keeps every `v*` tag, release candidates included, from being moved or deleted, so a release candidate number is never reused.

## Nightly (GitHub prerelease)

[**Trailcam nightly**](https://github.com/thesiclab/trailcam/actions/workflows/trailcam-nightly.yml) has been off since [#719](https://github.com/thesiclab/trailcam/issues/719): it has no schedule and runs only when a maintainer starts it by hand from `main`. [`nightly-merge.sh`](../../scripts/trailcam/nightly-merge.sh) merges the newest stable Oh My Pi release `vX.Y.Z` into a copy of `main`:

- **Clean merge:** the merged commit goes to the `nightly-build` branch. Trailcam CI (the same workflow as pull requests) and the release build run on it; when both pass, the plain tag `nightly` moves to that commit and the `nightly` GitHub prerelease gets the new `trailcam-nightly.tgz`, replacing the old one. Nothing runs when the last nightly already has the same tree. The version is the next patch with the UTC date, for example `1.3.5-nightly.20261214` while `main` is at `1.3.4`, so the update notice stays quiet until `1.3.5` is on npm.
- **Conflict:** nothing is published. The run pushes `main` plus the merge with conflict markers to `upstream/vX.Y.Z` (unless that branch already exists, so a resolution in progress is never overwritten), opens or updates the draft PR `upstream: Oh My Pi vX.Y.Z` with the conflicted paths, and fails with the same summary. Resolve the markers on that branch, get CI green, and squash-merge it. Opening the PR needs **Allow GitHub Actions to create and approve pull requests** in the [repository's Actions settings](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/enabling-features-for-your-repository/managing-github-actions-settings-for-a-repository#preventing-github-actions-from-creating-or-approving-pull-requests); without it the run summary carries a link to open it by hand.

Install or update the nightly (Bun must be on `PATH`):

```sh
trailcam update --nightly
```

Trailcam 1.3.5 and older have no `--nightly`. There, install the tarball with Bun, which the Trailcam installer uses:

```sh
bun add -g https://github.com/thesiclab/trailcam/releases/download/nightly/trailcam-nightly.tgz
```

Or with npm, only if you installed Trailcam with npm:

```sh
npm i -g --allow-remote=all https://github.com/thesiclab/trailcam/releases/download/nightly/trailcam-nightly.tgz
```

Use the same tool you installed Trailcam with; `which -a trailcam` shows which one runs first. npm 12 refuses installs from a URL by default; `--allow-remote=all` allows it for this command only.

Switch back with `bun add -g @thesiclab/trailcam@latest` (npm: `npm i -g @thesiclab/trailcam@latest`). Nobody reviews the upstream code in a nightly before it ships; CI and the release build show that it builds and starts, not that it is safe or correct.

Notes for the merge:

- `.trailcam/upstream.json` on `main` records the upstream release merged last and is the merge base for the next one, because squash merges leave no merge in `main`'s history. Keep it in the squash of an `upstream:` PR.
- Trailcam's `.github/workflows` always replace upstream's in the merged tree. The merged tree must keep `LICENSE`, `NOTICE.md` and the upstream component notices ([`check-tree.sh`](../../scripts/trailcam/check-tree.sh)). When a release changes the native notice, carry applicable changes into `packages/natives/TRAILCAM-THIRD-PARTY-NOTICES.txt`.
- `DRY_RUN=1 bash scripts/trailcam/nightly-merge.sh` uses the cached `refs/remotes/origin/main` and `refs/upstream-tags/*`, pushes nothing and opens no PR.
