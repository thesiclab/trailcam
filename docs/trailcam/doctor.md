# Doctor

Run `trailcam doctor` in a terminal or `/doctor` in a Trailcam session. Each check reports `OK`, `PROBLEM`, or `OFF`. `OFF` means an optional feature is not on. Each problem includes a fix you can run yourself. The CLI exits with status `1` if it finds any problems, or `0` otherwise.

Doctor is read-only. It never changes settings, approves files, installs software, or starts a service.

- **Version:** Compares your release with the npm `latest` tag, including prerelease versions.
- **Installs:** Checks that only one `trailcam` is on `PATH`. With more than one, it names the copy your shell runs and gives the command that removes each other copy.
- **Default model:** Checks the provider for the default model. For Ollama, it checks the configured server address. For other providers, it checks for local authentication without refreshing credentials or sending a model request.
- **Essence:** Checks whether the installed companion is safe to run and whether Essence is on for this profile. It does not start the companion.
- **Extension trust:** Looks for new or changed extension, custom tool, and MCP sources. It checks approvals without loading their code.
- **Bridge, kiosk, and inbox:** Checks the bridge address and token, the kiosk directory, and the inbox folders and owners. It never connects to the bridge.
- **Item 17:** Asks `item17 status` whether the host services are installed when the optional operator extension is not configured. Otherwise checks the configured extension, its trust approval, `site.json`, and the access map (`access.md`) when `site.json` has `access`. `/doctor` also shows whether Item 17 was loaded in this session.

Doctor makes at most two network requests: one to the public npm registry and, if the default provider is Ollama, one to its `/api/tags` endpoint. Each request times out after 1.5 seconds.
