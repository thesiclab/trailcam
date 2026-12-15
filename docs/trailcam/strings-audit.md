# Trailcam strings audit

Reconstructed against the fork base: the supplied first-attempt diff was not readable in the offline checkout. The goal is to audit presentation separately from compatibility and machine-consumed strings.

## Runtime CLI text

| Upstream text (as printed or supplied to the formatter)                                   | Surface                                                |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `omp` followed by a newline; `Oh My Pi`                                                   | Bare name and long-form product name                   |
| `Run omp as an ACP (Agent Client Protocol) server over stdio`                             | Root help's ACP description                            |
| `Manage the omp auth-broker (credential vault)`                                           | Root and command help                                  |
| ``Use `omp --profile <name> --alias <command>` to create a shell shortcut for a profile`` | Root help, environment appendix                        |
| `omp agents unpack           - Export bundled subagents to ~/.omp/agent/agents (default)` | Root help, useful commands                             |
| `omp agents unpack --project - Export bundled subagents to ./.omp/agents`                 | Root help, useful commands                             |
| `omp auth export \| ssh host omp auth import -`                                           | Subcommand example, including the command run remotely |
| `omp skill version minor && omp skill publish`                                            | Subcommand example with multiple commands              |
| `Missing credential file. Usage: omp auth import <file\|->`                               | Framework usage error                                  |
| `Usage: omp install <path \| npm-spec \| name@marketplace> [...]`                         | Direct usage error                                     |
| `Usage: omp ssh remove <name> [--scope project\|user]`                                    | Direct usage error                                     |
| `Usage: omp skill <action> [...]`                                                         | Direct usage help                                      |
| `` `omp list` is not a top-level command. Use `omp plugin list` … ``                      | Reserved-word diagnostic, before the command runner    |

`packages/utils/src/cli.ts` provides the formatting boundary for help and argument validation. The entrypoint also applies it to the environment appendix and reserved-word diagnostics, and the few direct usage writers opt in. The formatter is not installed on `stdout`, `stderr`, the terminal driver, or the logger. JSON, RPC, subprocess output, model output, and arbitrary transcript text must remain untouched.

## Compatibility strings left alone

| Examples                                                           | Reason                                                |
| ------------------------------------------------------------------ | ----------------------------------------------------- |
| `.omp`, `~/.omp/agent`, `./.omp/agents`, `$XDG_DATA_HOME/omp/`     | Existing state and paths                              |
| `OMP_PROFILE`, `PI_PROFILE`, `PI_CODING_AGENT_DIR`, `OMP_APP_NAME` | Existing environment interfaces                       |
| `@oh-my-pi/pi-coding-agent`, `@oh-my-pi/pi-utils`, `omp@1.2.3`     | Package identities, dependency specs and versions     |
| `omp-work`, `./omp`, `C:\bin\omp.exe`, `/opt/omp`                  | Shell alias examples and explicit filesystem paths    |
| `https://omp.sh/`, `skills.omp.sh`, `omp://docs`                   | Links, service hosts and protocol names               |
| `omp.welcome.wordmark`, `omp.setup.scene`, `builtin="omp"`         | Terminal roles and native asset key, not display text |

## Source identity and visuals

- `packages/utils/src/dirs.ts`: CLI name, attribution URL and user agent, separate from the on-disk namespace.
- `packages/coding-agent/src/prompts/system/system-prompt.md` and `src/commit/agentic/prompts/system.md`: the model sees Trailcam at source.
- `ui/welcome/logo.ts`, `ui/welcome/welcome.tsx`, `ui/setup/wizard.tsx`: the setup screens draw the TRAILCAM lettering of the start screen, and the textual lockup reads Trailcam. The native image asset and its protocol keys are unchanged. Setup opens straight on its first step: Oh My Pi's starfield splash is removed.
- `ui/welcome/palette.ts` (`brandTheme`), `ui/styles/setup/wizard.ts`: the setup screens draw the theme's accent in the start screen's green (Sassy's `core`); the theme step's preview keeps the theme's own accent.
- `ai/src/registry/oauth/oauth.html`: the sign-in page (providers and MCP servers) shows the Trailcam mark `⡴⠋` as dots and the name Trailcam, in the same green.
- `utils/title-generator.ts`: the terminal and native tab titles read `trailcam`. Existing session names are not rewritten.
- `tui/src/theme/data/symbols.json`: the status line mark (`icon.omp`) is the Trailcam mark `⡴⠋`, or `trailcam` with ASCII symbols.
- `ui/welcome/tips.txt`, setup scenes, settings, notifications and panels: user text names Trailcam and `trailcam` commands. Tips for Oh My Pi services (Codex reset credits, Tern) are removed.
- `scripts/trailcam/pack.ts`: package name, bin and repository metadata change only in staging.
