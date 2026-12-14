# Fresh-VM tests

Run from a Linux x86-64 host with working KVM access (your user can open `/dev/kvm`). The harness does not use host sudo. It uses Bash, Python 3.9+ (stdlib only), QEMU (`qemu-system-x86_64`, `qemu-img`), OpenSSH (`ssh`, `scp`, `ssh-keygen`), `curl`, `flock`, GNU coreutils, and an ISO builder: `cloud-localds`, `genisoimage`, `xorriso`, or `mkisofs`. TPM cells also need `swtpm`. A live run needs Internet access for the cloud image and for packages installed in the guest.

```bash
scripts/vm-test/run.sh --scenario scripts/vm-test/scenarios/fresh-ubuntu-first-run.scenario \
    --trailcam ./trailcam-build.tgz
scripts/vm-test/run.sh --scenario scripts/vm-test/scenarios/install-uninstall.scenario \
    --trailcam npm:VERSION --dry-run
python3 -m unittest discover -s scripts/vm-test -p 'test_*.py'
```

`--trailcam` accepts a local `.tgz`, an HTTP(S) URL downloaded by the guest, or `npm:VERSION` (`@thesiclab/trailcam@VERSION`; default `npm:latest`). `--dry-run` prints the plan without looking for VM tools, creating artifacts, or contacting the network. Run only scenarios and install artifacts you trust: steps are guest shell commands, and the guest can reach the host through QEMU user networking.

By default, output goes under `./vm-test-out/<name>-<UTC timestamp>/`; `--out DIR` overrides it. Each step has an ANSI capture of the pane's whole scrollback since the previous step (history is cleared after each capture) and, if the converter's Chromium executable is available, a PNG. The supplied converter looks for `~/.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell`. Without it, the table says `png skipped`; the ANSI captures still work. The harness prints `results.md` and writes `results.tsv` alongside it. A failed step or screen capture makes the run fail. `--keep` leaves the guest and its work directory running for inspection and prints the PIDs and SSH port. Use the work directory's `id_ed25519` and `known_hosts` to connect as `tester`. Stop the listed processes and remove the work directory when finished. Verified base images are reused from `${XDG_CACHE_HOME:-$HOME/.cache}/trailcam-vm-test/`; remove the cached image and its sums if you need to refresh it.

## Scenario format and matrix

Make a new `.scenario` file for each matrix cell. Start with `key=value` headers, then add named steps in order. Blank lines and `#` comment lines are ignored; headers also allow trailing comments after whitespace. Use shell quoting in commands. A spaced pipe before an expectation key ends the command; ordinary pipes in shell commands and regexes are otherwise preserved.

| Header | Values |
| --- | --- |
| `name`, `image` | Required. Unique scenario name; image key from `images.conf` (`ubuntu-24.04` or `debian-13`). |
| `tpm` | `yes` or `no` (default). |
| `shell` | `bash` (default) or `zsh`. The selected login shell reads the guest shell RC file. |
| `umask` | `022` (default) or `002`. |
| `group` | Optional shared group to create and join in the guest. |
| `packages` | Optional comma-separated apt packages, in addition to `tmux`, `curl`, `ca-certificates` and `zsh` when selected. Set `packages=nodejs,npm` for npm-based steps. |
| `preinstall` | Optional comma-separated `omp`, `claude-code`, or both. These are installed globally for the guest user before Trailcam. |
| `ollama` | `none` (default), `fake-local` (guest loopback port 11434), or `fake-remote` (host loopback, reachable as `10.0.2.2` from the guest). |
| `upgrade_from` | Optional unscoped npm version to install before the build under test. The install step still performs the upgrade. |

The harness creates the `tester` account with passwordless sudo **inside the guest**. It sets `TRAILCAM_SPEC` to the guest tarball path or registry spec, adds the test user's npm and Bun bin directories to `PATH`, and sets `OLLAMA_BASE_URL` for a fake server. Install steps use `npm install -g "$TRAILCAM_SPEC"`, without host or guest sudo.

```text
step install | run | npm install -g "$TRAILCAM_SPEC" | expect_exit=0
step inspect | run | trailcam --version | expect_exit=0 expect_out=(?i)trailcam
step setup | tmux | trailcam setup | wait_for=(?i)sign in.*provider timeout=120
step next | keys | Escape
```

- `run` runs a fresh Bash script in the test pane, displays combined stdout/stderr after the script exits, and checks the exit status (default `0`) and optional `expect_out=REGEX`. `expect_out` and `wait_for` match in multiline mode, so `^` and `$` anchor at any line. The runner waits up to 600 seconds for completion.
- `tmux` types a command into the same pane and presses Enter. `wait_for=REGEX [timeout=SECONDS]` polls visible, color-free text; default timeout is 60 seconds. Use a regex for the screen you expect, not text already visible or echoed in the command.
- `keys` sends `tmux send-keys` arguments (for example, `y Enter`, `Escape`, or `-l 'search text'`). It settles for two seconds before capture. Separate a literal `-l` step from special keys such as `Enter`.

The first-run scenario exercises Trailcam's setup wizard and chooses the fake, keyless Ollama model in the model picker; it does not sign in to Ollama Cloud or exercise Essence.

The install scenarios check that one Trailcam stays installed and up to date (thesiclab/trailcam#272). `trailcam-sh-fresh-install` installs with trailcam.sh from its `main` branch. `update-stable-rc-stable` moves the build under test to the newest release candidate with `trailcam update --rc`, then back to stable. `bun-and-npm-copies` installs the build with both Bun and npm, checks that `trailcam update` names both copies and refuses the one the shell does not run, then runs trailcam.sh, which removes the npm copy. `npm12-rc` puts Node 24 and npm 12 first on `PATH` and updates an npm copy to the release candidate (`--allow-remote=all`). `uninstall-every-copy` installs both copies and checks that `trailcam uninstall` leaves no `trailcam` behind. The update and uninstall scenarios need a build that has `trailcam update --rc` and removes every copy (`--trailcam` pointing at a tarball of that build, or a release that has it).
