# Release Trailcam

Only publishing a GitHub release starts the npm publish. Merges, upstream sync, tags, and drafts alone do not. The `@thesiclab/trailcam` npm package takes its release version from `trailcam.version.json`, independently of upstream package versions.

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

Install with `npm install --global @thesiclab/trailcam` and keep Bun on `PATH`. `trailcam --version` reports both versions; `trailcam update` updates the global installation with the manager that installed it (Bun or npm). The [update notice](network.md#cli-update-notice) never installs anything.

## Nightly prereleases (`nightly`)

Publish a GitHub **prerelease** tagged `vX.Y.Z-nightly.YYYYMMDD`, using the checked-in `X.Y.Z` and the UTC date (for example, `v1.0.0-nightly.20261210`). Do not bump `trailcam.version.json`. The workflow rejects a nightly tag without the prerelease flag, or a stable tag with it.

Nightlies use the same verified Bun build, smoke check, license gate, and npm provenance as stable releases. Only the packed npm version and the npm dist-tag differ. To pack a nightly locally, set `TRAILCAM_PACK_VERSION` to the full version without the leading `v` when running the [packer](packaging.md).

Install or update the nightly with `npm install -g @thesiclab/trailcam@nightly`. To switch back, run `npm install -g @thesiclab/trailcam@latest`. Publishing a nightly does not move `latest`.
