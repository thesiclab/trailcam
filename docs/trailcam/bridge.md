# The bridge

Talk to the running Trailcam session from another device through [Open WebUI](https://openwebui.com) or any OpenAI-compatible client.

The bridge serves a small OpenAI-compatible endpoint from the interactive terminal session:

- `GET /v1/models` lists one model.
- `POST /v1/chat/completions` sends the newest user message of the request into the session and returns the session's reply, streamed (`"stream": true`) or as one answer.

The message goes into the same session as the terminal. It is queued like a message typed while the agent works, so it never interrupts; it shows in the terminal as `[bridge] <text>`. The reply is the assistant text that follows it, until the session goes idle or the next message starts. Thinking and tool calls are not sent. Earlier messages in the request are ignored: the session keeps its own history.

## Commands

| Command                  | Does                                                                                                       |
| ------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `/bridge`                | Show whether the bridge is on, its address and model name                                                  |
| `/bridge on [host:port]` | Start it and keep it on for later sessions. Makes a token the first time. Default address `127.0.0.1:8765` |
| `/bridge off`            | Stop it and keep it off                                                                                    |
| `/bridge token`          | Make a new token; the old one stops working                                                                |
| `/bridge name <name>`    | Set the model name (default `trailcam`)                                                                    |

Settings live in `bridge.json` in the agent directory (`~/.trailcam/agent/bridge.json`), mode 0600. Read the token with `jq -r .token ~/.trailcam/agent/bridge.json`. Every request needs `Authorization: Bearer <token>`.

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
