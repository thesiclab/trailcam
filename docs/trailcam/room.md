# Talk with your personal Hermes agent

Use `/room` in the main Trailcam terminal to talk to your local agent, your personal Hermes agent, or both. The room is off by default. Starting it opens a private A2A listener for this terminal session only; a project cannot turn it on. This is separate from `/bridge` and from Trailcam's subagents.

## Pair the two agents

**Use only on trusted hosts.** The tokens identify callers, not the processes listening on the two loopback ports. If a listener or forward stops, another local process could receive the next message and its token. SSH protects traffic between machines, not the ports at either end. An HTTPS `peer.url` protects the outbound connection but not the reverse loopback listener. Don't pair on a machine where untrusted users or workloads can bind these ports.

1. In Trailcam, run `/room setup`. It creates `room.json` in your Trailcam agent directory (normally `~/.trailcam/agent`) with an owner-only mode and a generated `inboundToken`. The command shows the file path, not the token. Edit the file in a private editor, not through an agent. The default aliases are `local` and `hermes`; set `localAlias` and `peerAlias` to two distinct lowercase names if you prefer. Use letters, digits, hyphens or underscores and start with a letter. `both` is reserved.
   Set the top-level `trustedLoopback` field to `true` only if you trust both hosts as described above. It defaults to `false`; `/room on` refuses to start without this explicit choice.
2. In your personal Hermes profile, enable the [A2A messaging platform](https://hermesagent.com/docs/user-guide/messaging/a2a#enable). For the default profile, run `hermes gateway setup` and select A2A. Use that profile's private `.env` file (normally `~/.hermes/.env`, mode `0600` on Unix) for the following values. Generate a **different** strong bearer token in your password manager for `A2A_PEER_TOKENS` (64 random hex characters, for example); put the same value in Trailcam's `peer.token`. Copy Trailcam's generated `inboundToken` into `TRAILCAM_A2A_TOKEN`. If you already have named peers, add `trailcam` to the existing settings rather than replacing them.

   ```dotenv
   A2A_HOST=127.0.0.1
   A2A_PORT=9900
   A2A_PEER_TOKENS=trailcam:PASTE_HERMES_INBOUND_TOKEN_HERE
   A2A_TRUSTED_PEERS=trailcam
   TRAILCAM_A2A_TOKEN=PASTE_TRAILCAM_INBOUND_TOKEN_HERE
   ```

   Use only loopback and keep the files out of projects. Don't paste either token into a shell command, chat, or `/room` command. On Unix, keep `room.json` at mode `0600` after editing.
3. For calls **from Desktop to Trailcam**, add the entry below to your personal Hermes profile's `config.yaml` (normally `~/.hermes/config.yaml`). This registers a named A2A peer for your existing agent; don't create, enroll or switch to a specialist agent. Leave the variable reference in YAML as written. The URL uses Trailcam's default `listenPort` (`8766`); change it if you changed the port.

   ```yaml
   a2a_agents:
     trailcam:
       url: "http://127.0.0.1:8766"
       auth:
         type: bearer
         token: "${TRAILCAM_A2A_TOKEN}"
       timeout: 120
   ```

   Run `hermes tools enable a2a --platform cli`. Desktop uses the profile's CLI toolset for its chats. For a named profile, put `-p PROFILE` after `hermes` in the Hermes commands. You don't need the A2A toolset enabled on the inbound `a2a` platform.

   - **Desktop-managed gateway:** Launch or reopen [Hermes Desktop](https://hermesagent.com/docs/user-guide/desktop) after configuring A2A. With the stock Hermes Desktop v1.0.6 default profile, Desktop starts its own gateway; no separate gateway process is needed.
   - **Separately managed gateway:** For a running gateway service, run `hermes gateway restart` so it reads the new settings. If you run the gateway in the foreground, stop and start it as usual.

   Open a new Desktop chat with your personal agent.
4. In `room.json`, leave `peer.url` at `http://127.0.0.1:9900` if the Hermes gateway is reachable there; keep the `peer.token` from step 2. In Trailcam, run `/room on`, then `/room status` to see the active room, aliases, and listener address. From the Trailcam composer, try `@hermes What is one good question to ask when comparing two designs?` In your personal Hermes Desktop chat, try: **Use `a2a_call` with the named peer `trailcam` and ask: What is one useful constraint to clarify at the start of a design?** The request appears as an attributed Hermes message in Trailcam; Trailcam's selected model answers in the terminal and returns that answer to Hermes. Use the named peer, not a raw URL, so Hermes attaches the configured bearer token.

If the processes are on different machines, keep both listeners on loopback. For example, from the Trailcam machine, an SSH connection to the Hermes machine can forward both ports (`hermes-host` is your SSH host name):

```sh
ssh -N -o ExitOnForwardFailure=yes \
  -L 127.0.0.1:9900:127.0.0.1:9900 \
  -R 127.0.0.1:8766:127.0.0.1:8766 hermes-host
```

Keep that connection open while the room is in use, using the same Trailcam port at both ends. Run it where the backends actually run, not necessarily on the machine showing the Desktop window. Don't publish either listener to the internet. If you already have a private HTTPS route to Hermes, `peer.url` can use that A2A endpoint instead of forwarded loopback HTTP.

## Use the room

| In the main Trailcam composer | Who replies |
| --- | --- |
| `What should I check next?` | The local agent, as in normal chat |
| `@local Check the build log` | The local agent only, with its usual tools and approvals |
| `@hermes What do you think of this idea?` | Your paired Hermes agent only |
| `@both Compare these two options: …` | Both agents, with separately attributed replies |

Use the alias at the start of the message, followed by a space. The room sends literal text only. Remove attachments and composer chips (including file references and collapsed paste chips) before sharing. Ordinary local chat, file mentions, pastes and commands keep their usual behavior.

A shared `@both` message goes to your normal local agent with its own context, tools and approvals, and separately to Hermes. Trailcam does not relay that normal local reply. It may relay one explicitly attributed question and answer using the local agent's text-only room context. Hermes can ask the first question; if it doesn't, the local room agent may ask one. Further replies are final. If one side fails, the other reply stays visible. Wait for the current room exchange to finish before starting another.

`@hermes` and `@both` have separate histories. They remember recent shared text as you ask follow-ups, and Trailcam starts a new Hermes context at the turn limit, carrying only a short recap of that route's room dialogue. Trailcam also keeps short histories for the eight most recent inbound A2A context IDs. To continue an inbound exchange from Desktop, ask Hermes to use the `context_id` returned by its previous `a2a_call`.

- `/room` or `/room status`: see if the room is on and whether an exchange is running.
- `/room cancel`: cancel the current A2A exchange without turning off pairing. Escape also cancels it when not already used by a local turn or dialog. This does not cancel the normal local reply to `@both`, and Hermes may still finish work it already accepted.
- `/room reset`: cancel the exchange and forget the room's dialogue on Trailcam's side, without removing visible rows or changing the pairing. It does not delete past conversations on Hermes.
- `/room off`: cancel the exchange and close the listener. Changing sessions/branches, reloading or exiting also closes it. Run `/room on` in the session you want to pair. The pairing file is kept for next time.

If setup fails, check the file mode, the two distinct tokens and the port. If Hermes can't answer, check that its A2A gateway is running and that `peer.url` and `peer.token` match Hermes. If Desktop can't reach Trailcam, check `/room status`, the named `a2a_agents` entry, and whether the Desktop profile exposes `a2a_call` in a new chat.

## What crosses the room

Trailcam sends only text from explicitly peer-addressed turns and their bounded follow-up. Local reply rows marked **room only** come from the selected model with the configured alias, but not its normal system prompt, private chat history, files, tools, memory or approvals. Incoming peer text is displayed as peer text, never a local user message, and cannot invoke a Trailcam command or approve a tool call. Room rows belong to the terminal's transcript (and are saved when session saving is enabled), but do not enter ordinary local model context. Don't share sensitive text: both ends process the text they receive, and Hermes may retain it or use its own configured tools and policies. The room does not grant either agent the other's tools, memory or credentials.

Hermes setup references: [A2A configuration](https://hermesagent.com/docs/user-guide/messaging/a2a#configuration-reference), [named peer configuration](https://hermesagent.com/docs/user-guide/messaging/a2a#outbound-calling-other-agents), and [Desktop launch policy](https://github.com/NousResearch/hermes-agent/blob/8da18da/gateway/session_policy.py).
