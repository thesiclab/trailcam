# Trailcam extension trust

Invoke the installed `trailcam` command or add the trusted checkout directory to `PATH` and use its `trailcam` launcher. Both enter the Trailcam trust policy and disable project Bun config and dotenv autoload; Bun subprocesses inherit those restrictions. The upstream `omp` CLI and SDK retain their own discovery behavior. Do not run a raw TypeScript or bundled JS entry with Bun's default project config resolution.

```sh
trailcam trust .omp/extensions/report.ts
trailcam trust .omp/extensions/package
trailcam trust .mcp.json
trailcam trust --project /absolute/path/shared-with-this-project
trailcam trust --list
trailcam trust --remove .omp/extensions/report.ts
```

Review the canonical path and SHA-256 before confirming. Trailcam reads `~/.trailcam/trusted-extensions.json` from the launch user's home, independently of agent settings, profiles, and `PI_CONFIG_DIR`. The store must not be in the project or symlinked into it. Missing, invalid or unreadable stores grant nothing. Approvals from inside a project include project sources; `--project` explicitly grants that scope for an external path. Review and approve again after edits. `TRAILCAM_EXTENSION_TRUST=off` in the launch environment restores upstream discovery; do not set it when inspecting an untrusted project.

- **File:** lowercase SHA-256 of its raw bytes, keyed by absolute canonical path. File approval does not cover dependencies or neighboring files.
- **Directory:** SHA-256 of `trailcam-directory-v1\n`, then, depth-first in UTF-16 filename order, one JSON array and newline per entry. A directory contributes `["dir", relativePath]`; a regular file contributes `["file", relativePath, fileSHA256]`. Relative paths use `/`. Hidden files and empty directories count. Internal symlinks and special files are rejected. The approval stores `directory: true` so a file hash cannot authorize a directory. Approve a whole reviewed package when its entry loads other code.
- **Hooks:** `trailcam trust` on a `hooks.yml` approves each new or changed hook in it, the scripts they name, and the settings of the shipped hooks. Each is saved separately, under the path of the file, `#` and its name.
- **Executable config:** approve the source file containing the definition. For OpenCode MCP, approve each contributing layer and each `{file:…}` input. Each change requires review, including edits from configuration commands. A discovery-blocked item cannot claim a deduplication key and hide an approved definition from another provider.

The [bundled Essence adapter](essence.md) is a static factory, not a filesystem extension. The implicit hook settings come from the trusted user home, not project config. Setting `ESSENCE_HOOKS_FILE` in the launch environment explicitly selects a file whose Bash commands you trust.

The [Item 17 operator](../../extensions/item17/README.md#upgrade-an-existing-operator) is opt-in. Its standard implementation is bundled with the CLI; its external `site.json` can name a guard to execute, so the whole selected operator directory still needs a matching approval with the right project scope. A file approval cannot stand in for that review.

## When something is not loaded

Trailcam asks about each new or changed extension, tool, MCP file, and executable project settings file in a popup, with **Approve** and **Not now**. Only you can answer, at the terminal Trailcam runs in. After Approve, restart Trailcam to load it. Not now does not ask again for the same content in this session. Hooks ask in the same way and run without a restart: see [Hooks](hooks.md#approval).

The line **Why** is the reason an agent gave when it changed the file with a file tool or a shell command. Trailcam does not check it. It also shows in a later session, but only for exactly that content. A call with a reason under 8 words goes back to the agent once, to say why. When Trailcam has no reason, the line says so, and that Trailcam did not see who changed the file. It can still have been an agent.

What you did not approve is listed above the editor. The list tells you whether the path is new or changed and shows its current SHA-256, or why it could not be fingerprinted.

```text
🫈 Not loaded: "/home/u/.trailcam/agent/extensions/item17"  (changed since you approved it)
   SHA-256 now: 3f2a916870b0b185fee07745179d424d93aa325b92606a941b7e80107f246aab7c
   Approve: trailcam trust "/home/u/.trailcam/agent/extensions/item17"
   Then restart Trailcam. Dismiss with /untrusted hide.
```

Review the source before running the suggested command. The banner shows up to five paths. Use `/untrusted hide` to dismiss it and `/untrusted` to show it again or see the remaining paths. The list is for this launch only.

## Filesystem entry points

Paths are relative to `packages/coding-agent/src`.

| Surface                                 | Path and admission point                                                                                                                                                                                                                                                                                                                                                           |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Native/legacy extension discovery       | `discovery/builtin.ts` and `discovery/omp-extension-roots.ts` collect `.omp`/`.pi`, home, and configured paths. `capability/index.ts` applies source admission before deduplication; `extensibility/extensions/loader.ts` imports through the legacy graph loader and `extensibility/module-path.ts`. Explicit paths (`--extension`, `--trusted-extension`) are not hash bypasses. |
| Plugins                                 | `extensibility/plugins/loader.ts` and `discovery/{claude-plugins,agent-plugins,omp-plugins}.ts` resolve npm/link installs, marketplaces and explicit plugin roots. Source checks cover discovered executable items and module entry checks cover direct imports. Reading a manifest or listing a plugin is not execution.                                                          |
| Custom tools and custom commands        | `.omp`/`.pi`, plugin and explicit paths go through capability discovery or the shared module import guard in `extensibility/{custom-tools,custom-commands}`. Static bundled commands and inline factories do not use a filesystem entry and need no approval.                                                                                                                |
| MCP                                     | `discovery/{builtin,mcp-json,claude,codex,opencode,omp-plugins,claude-plugins,agent-plugins}.ts` feeds the `mcps` capability. Admission checks the defining config for both stdio and remote servers. OpenCode checks each layer before merging. `mcp/oauth-reauth.ts` also checks direct file fallback in auth/test lookup.                                                       |
| Project settings                        | The `settings` capability omits known executable values (shell/interpreter/debugger paths, custom image upload commands and command-backed auth values) from unapproved project layers without changing the file or dropping ordinary preferences.                                                                                                                                 |
| Trust administration                    | `trailcam-entry.ts` dispatches `trust` before loading the upstream CLI; `trailcam/trust-store.ts` owns hashing and atomic allowlist updates.                                                                                                                                                                                                                                       |

The `hooks/pre` and `hooks/post` folders and the `--hook` option were removed in 3.0.0; use an extension instead.

## Boundary

This is entry-point admission, not isolation. Approved code can import dependencies, run subprocesses or use the agent's privileges. Review dependencies, manifest data, command arguments, URLs, and environment references. Restart after changing an approval: already-evaluated factories and live MCP connections are not revoked. Do not run against a checkout another user can write concurrently: hashing and native imports/spawns are not atomic. Explicit shell/eval commands and instructions read as text are not covered. See [DEVIATION.md](../../DEVIATION.md) for additional upstream paths not mediated here.
