# Trailcam CLI: branding boundaries

- **Startup header and first paint (strings patch):** Interactive `ctx.ui.setHeader` is a no-op. The extension renders the Trailcam wordmark and attribution above the composer instead. It cannot replace the built-in welcome or speculative startup frame before extensions load. Those surfaces and the upstream CLI name/help strings were left to the strings patch.
- **Themes:** The extension API selects themes by name, not by object or in-memory registration. Trailcam installs `trailcam-dark.json` and `trailcam-light.json` in the active profile’s custom themes directory without replacing existing files. The host still owns the actual terminal background; use a matching dark or light terminal palette for the tested contrast.
- **Settings:** The extension uses runtime overrides only for settings that are unset at load time. Existing user, project, and CLI overlay values win. If a setting that Trailcam defaulted is changed in `/settings`, the persisted choice wins on the next launch; the extension API does not expose a custom lower-priority defaults layer.
- **Source launch:** Run `./trailcam` after the upstream checkout is set up, or put a symlink to it named `trailcam` on `PATH`. It loads the shipped extension on ordinary launches without changing stock `omp`. `--no-extensions`, `--no-tools`, and `--trusted-extension` bypass the branding. The upstream npm and standalone release artifacts do not install this source launcher.

## Sasquatch themes

In `/settings`, choose `longstep-night` for dark terminals and `longstep-day` for light terminals. Longstep's idle brand reads `Sasquatch ⣰⠺⣣`. For a two-cell track instead, choose `cast-silt` (dark) or `cast-plaster` (light). The idle mark appears in status layouts that include the brand segment.

These palettes are optional. Switching changes colors and symbols, not your layout or permissions. The terminal keeps its own canvas color, including black. Select your previous theme to switch back.
