# Trailcam network defaults

Trailcam does not check for OMP releases, upload Auto QA reports, or query the Stencil model catalog on a default launch. Terminal startup may check the public npm registry for a Trailcam release. Trailcam uses the bundled model catalog and retains provider-specific discovery and inference for configured providers. It is not an offline sandbox: imported config, project config, extensions, or an explicit command can request network access.

| Upstream service or feature | Trailcam default |
| --- | --- |
| OMP updates: npm metadata for `@oh-my-pi/pi-coding-agent` and its successors, `build.stencil.so`, and the `omp.sh` installer | Trailcam does not use these for app updates, even if imported config enables `update.auto` or sets `update.channel`. |
| Trailcam updates: `registry.npmjs.org` | The interactive notice, `trailcam update --check`, and [Doctor](doctor.md) query `/@thesiclab%2Ftrailcam/latest`. `trailcam update` explicitly installs `@thesiclab/trailcam@latest` (or `--version X`) from the public npm registry with the manager that owns the running copy (Bun or npm). `--rc` and `--nightly` download the release tarball from `github.com/thesiclab/trailcam/releases`; `--rc` without a version first lists releases from `api.github.com`. `update --plugins` still explicitly updates configured plugins. |
| Auto QA: `https://qa.omp.sh/v1/grievances` | Off; there is no default endpoint. Enable `dev.autoqa` (or `PI_AUTO_QA=1`), configure `dev.autoqaPush.endpoint` (or `PI_AUTO_QA_PUSH_URL`), and grant consent. `PI_AUTO_QA_PUSH=1` remains the headless consent override; it doesn't supply an endpoint. |
| Remote model catalog: `https://catalog.stencil.so/models.json.zstd` | Off in the CLI. To use a remote catalog, explicitly set `PI_MODELS_CATALOG_URL` to a compatible JSON or zstd URL before launch. A blank value disables it. |
| OpenTelemetry OTLP | Off, no collector configured by Trailcam. Enable `telemetry.otlpExportEnabled` and supply your own `OTEL_*` endpoints to export. |
| Plugin marketplace refresh | Off on startup. Explicit marketplace/plugin commands and `marketplace.autoUpdate` can contact configured registries. |
| Stencil Spotlight (`cloud.stencil.so`), Stencil auth/inference (`auth.stencil.so`, `api.stencil.so`) | Spotlight is an opt-in experiment or explicit `spot` command. Stencil auth and inference require credentials and provider use. |
| Collab/share (`my.omp.sh`), streaming (`live.omp.sh`) | Explicit features or enabled by user configuration. Collab auto-start is off by default. |
| `trailcam clip` (`live.omp.sh`) | Explicit opt-in command: uploads a recording as a public clip. |
| `trailcam skill` (`skills.omp.sh`) | Explicit opt-in command: networked actions search, install, publish, or manage skills on the Skillshare registry. |
| `build.stencil.so` / `stencil.so` assets | An explicitly requested upstream-dependent asset install can download a build. Opening an explicitly generated HTML export may fetch its viewer or rendering assets in the browser. |
| [`/notify`](notify.md) (ntfy, `api.telegram.org`) | Off. When you turn it on, each notification is one `POST` to your ntfy topic URL and, if set, to `api.telegram.org`, carrying a short title and one line; a command target runs locally. |
| [Essence adapter](essence.md) | The package manager installs the optional companion with Trailcam. Session startup only uses local files. The adapter does not contact a service. Configured Bash hooks are not sandboxed; synthesis and model follow-ups may contact the configured provider. |

The `omp.sh` documentation, schema IDs, and provider attribution headers are not automatic requests to `omp.sh`. There is no Trailcam telemetry endpoint.

## CLI update notice

Each interactive terminal launch sends an unauthenticated `GET https://registry.npmjs.org/@thesiclab%2Ftrailcam/latest` in the background, without delaying startup, and the running session sends it again every 30 minutes. It sends no installed version or account information, rejects redirects, and times out after 1.5 seconds. When a newer version comes back, the session shows `Trailcam <version> is out: run trailcam update` right away, once per new version. The check never installs anything, and network failures are silent.

Turn off **Settings → Interaction → Startup & Updates → Check for Updates** (a running session stops checking too), set `startup.checkUpdate: false` in `config.yml`, or set `TRAILCAM_NO_UPDATE_CHECK=1`. The check also skips non-terminal, print and protocol runs, and runs with `CI` set. This setting does not disable explicit commands or other network features.
