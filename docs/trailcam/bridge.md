# The bridge

Talk to the running Trailcam session from another device through [Open WebUI](https://openwebui.com) or any OpenAI-compatible client.

The bridge serves a small OpenAI-compatible endpoint from the interactive terminal session:

- `GET /v1/models` lists one model.
- `POST /v1/chat/completions` sends the newest user message of the request into the session and returns the session's reply, streamed (`"stream": true`) or as one answer.

The message goes into the same session as the terminal. It is queued like a message typed while the agent works, so it never interrupts; it shows in the terminal as `[bridge] <text>`. The reply is the assistant text that follows it, until the session goes idle or the next message starts. Thinking and tool calls are not sent. Earlier messages in the request are ignored: the session keeps its own history.

## Commands

| Command | Does |
| --- | --- |
| `/bridge` | Show whether the bridge is on, its address and model name |
| `/bridge on [host:port]` | Start it and keep it on for later sessions. Makes a token the first time. Default address `127.0.0.1:8765` |
| `/bridge off` | Stop it and keep it off |
| `/bridge token` | Make a new token; the old one stops working |
| `/bridge name <name>` | Set the model name (default `trailcam`) |

Settings live in `bridge.json` in the agent directory (`~/.trailcam/agent/bridge.json`), mode 0600. Read the token with `jq -r .token ~/.trailcam/agent/bridge.json`. Every request needs `Authorization: Bearer <token>`.

To reach it from another machine, listen on the LAN address (for example `/bridge on 192.168.1.20:8765`) or `0.0.0.0:8765`, and open that TCP port in the firewall for the client machine only. The bridge speaks plain HTTP; keep it on a trusted network.

## Open WebUI

1. Admin Panel → Settings → Connections → OpenAI API → add a connection: URL `http://<host>:<port>/v1`, key = the token.
2. The model (named by `/bridge name`) appears in the model list. Make it private under Admin Panel → Settings → Models if other accounts share the instance.
3. Admin Panel → Settings → Interface: set the external task model to another model, or turn off title, tag and follow-up generation. Otherwise Open WebUI sends those background requests to the session too.
