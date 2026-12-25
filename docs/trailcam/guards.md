# Built-in guards

The guards run in the main session and in every agent it starts. Turn `secret-guard` or `config-guard` off and on with `/hooks`, or in [`hooks.yml`](hooks.md). Both start on.

- **Tool input:** Trailcam blocks tool calls that contain recognizable credentials. Read secrets from the secret store inside the command that needs them instead of putting them in the call. Its switch is `secret-guard`.
- **Config protection:** Trailcam blocks writes and edits to common lint, formatter, type-checker, and commit-hook configs. It also checks shell commands for common ways of writing those files. Reading them is allowed, and CI workflows are not protected. Its switch is `config-guard`.
- **Tool output:** Trailcam replaces recognizable credentials in text results with `[redacted:<kind>]`. Hashes and ordinary text remain readable. Text parts over 2,000,000 characters are not scanned.
- **Spawned agents:** Set `subagents.model` in Tasks settings to `provider/model-id` or `provider/model-id:level`. It applies to `task`, batch tasks, and eval's `agent()` and `workpool()`. Leave `model` and `effort` out of calls and change the setting to pick a different model. A blank setting (the default) leaves normal model selection in place.

The credential and shell checks recognize specific shapes and commands. They are not a substitute for keeping secrets out of tool inputs and outputs or controlling access to files.

[`build-rules`](hooks.md#build-rules) is a shipped hook that starts off. It asks for a real issue before a build and a separate review before it ships.
