#!/usr/bin/env bash
# Runs only on the fresh Linux release builder, before artifact upload and outside the OIDC job.
set -euo pipefail
umask 077
cli="dist/trailcam-$TRAILCAM_PACK_VERSION.tgz"
stage=$(mktemp -d "$RUNNER_TEMP/essence-inputs.XXXXXX")
scratch=$(mktemp -d "$RUNNER_TEMP/essence-run.XXXXXX")
mkdir -p "$stage/bin" "$stage/scripts/trailcam" "$stage/node_modules" "$scratch/runner-home" "$scratch/cache"
cp -- "$cli" "$stage/cli.tgz"
cli_hash=$(sha256sum -- "$cli" | cut -d' ' -f1)
npm_bin=$(command -v npm)
node_bin=$(dirname "$(realpath "$(command -v node)")")
native_hash=$(node scripts/trailcam/verify-essence-registry.mjs "$npm_bin" 3.13.0 "$stage/native.tgz")
legacy_hash=$(node scripts/trailcam/verify-essence-registry.mjs "$npm_bin" 3.7.0 "$stage/legacy.tgz")
# Download data only. Isolate npm configuration; nothing here executes package scripts.
mkdir "$scratch/warm"
HOME="$scratch/runner-home" npm install --registry=https://registry.npmjs.org --userconfig=/dev/null \
  --globalconfig="$scratch/runner-home/.global-npmrc" --prefix "$scratch/warm" --cache "$scratch/cache" \
  --ignore-scripts --include=optional --no-audit --no-fund "$stage/cli.tgz"
cp -L -- "$(command -v bun)" "$stage/bin/bun"
cp -- scripts/trailcam/essence-pair.py scripts/trailcam/essence-run-pair.sh "$stage/scripts/trailcam/"
testdir=packages/coding-agent/test/trailcam
mkdir -p "$stage/$testdir/fixtures"
cp -- "$testdir/essence-installed-pair.test.ts" "$stage/$testdir/"
cp -- "$testdir/fixtures/installed-pair.ts" "$testdir/fixtures/confine-installed-pair.py" "$testdir/fixtures/pair-file.py" "$stage/$testdir/fixtures/"
wasm=$(bun -e 'console.log(Bun.resolveSync("kitty-vt-wasm/package.json",process.argv[1]))' "$PWD/$testdir")
cp -RL -- "$(dirname "$wasm")" "$stage/node_modules/kitty-vt-wasm"
# No host home, action token, Docker/SSH socket, writable source, or external network.
# systemd starts the test as the regular runner user, never root.
# Treat all subprocess output as text, never as GitHub Actions workflow commands.
resume_token=$(openssl rand -hex 32)
printf '::stop-commands::%s\n' "$resume_token"
trap 'printf "\n::%s::\n" "$resume_token"' EXIT
sudo -n systemd-run --wait --pipe --collect --quiet \
  -p "User=$(id -un)" -p "Group=$(id -gn)" -p NoNewPrivileges=yes -p ProtectSystem=strict \
  -p PrivateNetwork=yes -p PrivateTmp=yes -p PrivateDevices=yes -p PrivateIPC=yes -p ProtectHome=tmpfs \
  -p 'InaccessiblePaths=-/run/user -/srv -/run/docker.sock -/run/containerd' -p CapabilityBoundingSet= \
  -p "BindReadOnlyPaths=$stage" -p "BindPaths=$scratch" -p "ReadWritePaths=$scratch" \
  -p "WorkingDirectory=$stage" -- /usr/bin/env -i "HOME=$scratch/runner-home" "PATH=$stage/bin:$node_bin:/usr/bin:/bin" \
  /bin/bash scripts/trailcam/essence-run-pair.sh "$stage/cli.tgz" "$stage/native.tgz" "$stage/legacy.tgz" \
  "$scratch/cache" "$scratch/result" --sha256 "$cli_hash" "$native_hash" "$legacy_hash"
printf '%s  %s\n' "$cli_hash" "$cli" | sha256sum --check --strict
