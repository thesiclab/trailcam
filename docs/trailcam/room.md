# Talk with your personal Hermes agent

Use `/room` in the main Trailcam terminal to talk to your local agent, your personal Hermes agent, or both. The room is off by default. Starting it opens a private A2A listener for this terminal session only; a project cannot turn it on. This is separate from `/bridge` and from Trailcam's subagents.

## Pair the two agents

**Use only on trusted hosts.** The reverse A2A bearer authenticates the caller, not the Trailcam listener. Don't pair on a host where an untrusted process could take over a stopped listener or forward.

1. Ask the Item 17 host operator to configure the room door for the intended Hermes peer. The door holds the outbound bearer in its sealed credential store and adds it only on the upstream request. Trailcam sends a bearerless `POST` to `http://127.0.0.1:15181/hermes-room/a2a`.
2. In Trailcam, run `/room setup`. It creates `room.json` in your Trailcam agent directory (normally `~/.trailcam/agent`), with mode `0600`. Choose distinct lowercase aliases starting with a letter (`both` is reserved). Set `trustedLoopback` to `true` only on trusted hosts.
3. Arrange a separate, high-entropy bearer for calls from Hermes to Trailcam. Set `inboundTokenSha256` in `room.json` to its lowercase SHA-256 digest, not the bearer. Point the operator-managed reverse route at the Trailcam loopback listener (default `127.0.0.1:8766`). Don't put either bearer in an agent-readable file or environment variable, a URL, chat, or a shell command. Existing configurations with `inboundToken` or `peer.token` must be migrated before the room can start.
4. Run `/room on`, then `/room status`. From the Trailcam composer, try `@hermes What is one good question to ask when comparing two designs?`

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

If setup fails, check the config file mode, the inbound digest, and the loopback listener port. If Hermes can't answer, ask the host operator to check the Item 17 room door and its enrolled upstream. If Desktop can't reach Trailcam, check `/room status` and the reverse route.

## What crosses the room

Trailcam sends only text from explicitly peer-addressed turns and their bounded follow-up. Local reply rows marked **room only** come from the selected model with the configured alias, but not its normal system prompt, private chat history, files, tools, memory or approvals. Incoming peer text is displayed as peer text, never a local user message, and cannot invoke a Trailcam command or approve a tool call. Room rows belong to the terminal's transcript (and are saved when session saving is enabled), but do not enter ordinary local model context. Don't share sensitive text: both ends process the text they receive, and Hermes may retain it or use its own configured tools and policies. The room does not grant either agent the other's tools, memory or credentials.

Hermes setup references: [A2A configuration](https://hermesagent.com/docs/user-guide/messaging/a2a#configuration-reference), [named peer configuration](https://hermesagent.com/docs/user-guide/messaging/a2a#outbound-calling-other-agents), and [Desktop launch policy](https://github.com/NousResearch/hermes-agent/blob/8da18da/gateway/session_policy.py).
