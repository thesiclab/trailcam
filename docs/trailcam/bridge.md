# The bridge

Talk to the running Trailcam session from another device through [Open WebUI](https://openwebui.com) or any OpenAI-compatible client.

The bridge serves a small OpenAI-compatible endpoint from the interactive terminal session:

- `GET /v1/models` lists one model.
- `POST /v1/chat/completions` sends the newest user message of the request into the session and returns the session's reply, streamed (`"stream": true`) or as one answer.

An unbound message goes into the same session as the terminal. It is queued like a message typed while the agent works, so it never interrupts; it shows in the terminal as `[bridge] <text>`. The reply is the assistant text that follows it, until the session goes idle or the next message starts. Thinking and tool calls are not sent. Earlier messages in the request are ignored: the session keeps its own history.

## Commands

| Command                  | Does                                                                                                       |
| ------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `/bridge`                | Show whether the bridge is on, its address and model name                                                  |
| `/bridge on [host:port]` | Start it and keep it on for later sessions. Makes a token the first time. Default address `127.0.0.1:8765` |
| `/bridge off`            | Stop it and keep it off                                                                                    |
| `/bridge token`          | Make a new token; the old one stops working                                                                |
| `/bridge name <name>`    | Set the model name (default `trailcam`)                                                                    |

Settings live in `bridge.json` in the agent directory (`~/.trailcam/agent/bridge.json`), mode 0600. Read the token with `jq -r .token ~/.trailcam/agent/bridge.json`. Every request needs `Authorization: Bearer <token>`.
All chats share these settings. A new name reaches a bridge that is already open in another chat only when it starts again. `/bridge off` in one chat closes the bridge in every open chat; each stays closed until you run `/bridge on` there. A new token applies to every open bridge at once: messages sent with the old token are refused, but a reply already in progress in another chat still finishes.

## Pin a client to one chat

The optional desktop voice add-on uses the same bearer token and public reply stream. No audio reaches the bridge. Leave the listener on loopback for a client on the same desktop.

1. On explicit attach, `GET /v1/session`. Example: `{"binding_id":"…","name":"trailcam","activity":"working","turn_id":"…"}`. Show the configured bridge name and the first eight characters of the binding; `/bridge` shows the same short ID in the terminal. Keep the **full** binding for requests. It identifies this live attachment target, not a transcript, file path or credential.
2. Add `"binding_id":"…"` to the usual `POST /v1/chat/completions` JSON. Bound speech starts a direct turn; it is never queued or restored to the terminal editor. If the chat is busy or holds queued input, `503` with `error.code: "turn_busy"` rejects the utterance before streaming. Stay attached, do not retry it; while `activity` is `working`, “stop” remains available. Background jobs alone do not make the chat busy. A mismatched binding is rejected, not sent to whichever chat is now open. Omitting the field keeps the original unbound OpenAI API. The voice client must never omit it, including on error.
3. Poll `GET /v1/session` for activity. `working` with an opaque `turn_id` means the chat has a turn that a stop can interrupt, including while a message is being prepared or a failed request waits to be retried; `idle` with `null` means there is none, though background jobs may still run. These fields contain no tool output, approval data or reasoning. Never reuse a stale turn ID for a later stop.
4. A finalized standalone “stop” sends `POST /v1/session/stop` with `{"binding_id":"…","turn_id":"…"}` using the turn observed for that utterance. A null turn ID is allowed and can never interrupt a turn. This endpoint stops the turn as Esc does, not through the message queue: it pauses loop mode and returns queued input to the editor. While you view a subagent, that input waits until you are back in the main chat. Between two loop rounds there is no turn, but a stop still pauses the loop and answers `interrupt_requested`. It answers within about two seconds, even if a tool is slower to stop. A `200` acknowledges exactly one outcome:
   - `{"outcome":"interrupt_requested"}`: the terminal processed the interrupt for the matching turn. This does not undo completed work or promise to kill detached jobs.
   - `{"outcome":"no_active_turn"}`: there was no interruptible foreground turn.
   - `{"outcome":"stale_turn"}`: a different turn was active; it was left alone.

Wrong credentials get `401`, malformed input `400`, a replaced binding `409` and an unavailable target `503`. Switching this chat or reopening its bridge invalidates the binding. Losing the binding during a streamed answer can close the stream without `[DONE]`. Except for the explicit `turn_busy` refusal, on an error, connection loss, or changed binding, mute and require explicit attachment again; never retry a possibly delivered utterance or interrupt. Ordinary barge-in silences local playback only. Approvals stay in the terminal or on hardware; a spoken “yes” is ordinary text, never an approval.

## Set it up

1. In the Trailcam terminal, give the model a name and start the bridge on an address the Open WebUI machine can reach:

   ```
   /bridge name Mabus
   /bridge on 192.168.1.20:8765
   ```

   Use this machine's LAN address. The default `127.0.0.1:8765` only works when Open WebUI runs on the same machine.

2. Allow that port from the Open WebUI machine only. With ufw: `sudo ufw allow from <open-webui-ip> to any port 8765 proto tcp`. The bridge speaks plain HTTP; keep it on a trusted network.
3. Copy the token: `jq -r .token ~/.trailcam/agent/bridge.json`.

## Connect Open WebUI

Checked against Open WebUI 0.14.

1. **Admin Panel → Settings → Connections**, under OpenAI API, add a connection: URL `http://<host>:<port>/v1`, API key = the token. Save.
2. The model appears in the model list. Open WebUI shows a connection model with no access rules to **admin accounts only**, so regular users don't see it. To give it to someone else, set its access under **Admin Panel → Settings → Models**.
3. **Admin Panel → Settings → System Model**: set **System Model** and **External System Model** to a local model (for example an Ollama model). Open WebUI uses this model for chat titles, tags and follow-up suggestions. Left on the default, it sends those requests to the selected chat model, and they would arrive in your session as `[bridge]` messages.
4. Pick the model in a new chat and type. The message shows in the terminal as `[bridge] <text>`; the reply comes back to Open WebUI.

Reach it from your phone or tablet the same way you reach Open WebUI: on the LAN, over a VPN such as Tailscale, or through your own reverse proxy. The bridge itself only needs to be reachable from the Open WebUI machine.
