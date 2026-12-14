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
2. In [GitHub environment settings](https://github.com/thesiclab/trailcam/settings/environments), create or configure `npm`. Under **Deployment branches and tags**, choose **Selected branches and tags**. Add one rule: **Tag**, pattern `v*`. Leave no **Branch** rules. Do not rely on automatic environment creation: it creates an unprotected environment. See [GitHub's environment instructions](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments).
3. In [the package settings](https://www.npmjs.com/package/@thesiclab/trailcam/access), configure its **GitHub Actions** trusted publisher: organization `thesiclab`, repository `trailcam`, workflow filename `trailcam-release.yml`, environment name `npm`. Allow direct `npm publish`. Replace any existing entry for this workflow that leaves the environment blank; do not keep both. The repository and package must be public for provenance. See [npm trusted publishing](https://docs.npmjs.com/trusted-publishers).
4. After the first scoped **stable** release, verify `npm view @thesiclab/trailcam@latest version bin.trailcam repository.url`. Check the stable version, `dist/cli.js`, and `thesiclab/trailcam`. Only then [deprecate the old package](https://docs.npmjs.com/deprecating-and-undeprecating-packages-or-package-versions) as its maintainer:

   ```sh
   npm deprecate trailcam "Moved: npm uninstall -g trailcam && npm i -g @thesiclab/trailcam. The command is still trailcam."
   npm view trailcam@1.0.2 deprecated
   ```

   Existing 1.0.2 installations only check the old name; they cannot switch automatically. npm shows this message on installs of the old name, not at CLI startup. Keep the old package available. Wait for the scoped stable release before deploying the updated website installer.

## Stable releases (`latest`)

1. Bump `trailcam.version.json` to the next stable `X.Y.Z` in a PR and merge it. Leave upstream package versions intact.
2. After Dan approves, publish the GitHub release tagged `vX.Y.Z` at the merged commit. Do not mark it as a prerelease.
3. Check **Publish Trailcam to npm**. It checks the tag, verifies Bun’s release checksum, builds and runs the upstream smoke check, then publishes the same `dist/trailcam-X.Y.Z.tgz` produced by [the local packer](packaging.md), with npm OIDC and provenance.
4. After the publish, [**Attach the npm tarball to a Trailcam release**](../../.github/workflows/trailcam-release-assets.yml) downloads `@thesiclab/trailcam@X.Y.Z` from npm, checks it against npm's `dist.integrity`, attaches it to the release as `trailcam-X.Y.Z.tgz` with `SHA256SUMS`, and adds the install line to the notes. To attach them to an older release, run it by hand: `gh workflow run trailcam-release-assets.yml -R thesiclab/trailcam -f tag=vX.Y.Z`.

Install with `npm install --global @thesiclab/trailcam` and keep Bun on `PATH`. `trailcam --version` reports both versions; `trailcam update` updates the global installation with the manager that installed it (Bun or npm); `--rc`, `--nightly` and `--version X` pick the channel ([Update](home.md#update)). The [update notice](network.md#cli-update-notice) never installs anything.

All three channels build through the same reusable workflow, [`trailcam-build.yml`](../../.github/workflows/trailcam-build.yml): it writes the version into `trailcam.version.json` (the CLI bundles that file, so `trailcam --version` reports it), then runs the verified Bun build and smoke check, the packer, and the Essence release gate.

## Release candidates (GitHub prereleases)

1. Run [**Trailcam release candidate**](https://github.com/thesiclab/trailcam/actions/workflows/trailcam-rc.yml) with a version `X.Y.Z-rc.N` (for example `1.3.5-rc.1`) and the branch, tag or commit to build (default `main`). Do not bump `trailcam.version.json` for it.
2. The workflow refuses a malformed version or one that already has a release, builds the commit like a stable release, and publishes the GitHub prerelease `vX.Y.Z-rc.N` with the asset `trailcam-X.Y.Z-rc.N.tgz`. It never touches npm, and the npm workflow refuses any prerelease.

Install a release candidate (Bun must be on `PATH`):

```sh
trailcam update --rc            # the newest release candidate
trailcam update --rc 1.3.5-rc.1 # a given one
```

Trailcam 1.3.5 and older have no `--rc`. There, install the tarball with Bun, which the Trailcam installer uses:

```sh
bun add -g https://github.com/thesiclab/trailcam/releases/download/v1.3.5-rc.1/trailcam-1.3.5-rc.1.tgz
```

Or with npm, only if you installed Trailcam with npm:

```sh
npm i -g --allow-remote=all https://github.com/thesiclab/trailcam/releases/download/v1.3.5-rc.1/trailcam-1.3.5-rc.1.tgz
```

Use the same tool you installed Trailcam with; `which -a trailcam` shows which one runs first. npm 12 refuses installs from a URL by default; `--allow-remote=all` allows it for this command only.

The [update notice](network.md#cli-update-notice) compares the running version with npm `latest` by semver: `1.3.5-rc.1` stays quiet while `latest` is `1.3.4`, and shows the notice once `1.3.5` is out. Switch back with `bun add -g @thesiclab/trailcam@latest` (npm: `npm i -g @thesiclab/trailcam@latest`).

The workflow creates the tag with the workflow's own token. The `release-tag-creators` tag ruleset must exclude `refs/tags/v*-rc.*` for that; `release-tags-immutable` still keeps every `v*` tag, release candidates included, from being moved or deleted, so a release candidate number is never reused.

## Nightly (GitHub prerelease)

[**Trailcam nightly**](https://github.com/thesiclab/trailcam/actions/workflows/trailcam-nightly.yml) runs every night at 03:23 UTC (or by hand from `main`). [`nightly-merge.sh`](../../scripts/trailcam/nightly-merge.sh) merges the newest stable Oh My Pi release `vX.Y.Z` into a copy of `main`:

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
