# new_chat

`new_chat({})` requests a fresh, empty chat in the same working directory using the live workspace’s **Shift+F5** action. The new chat gets focus; the original chat and its work stay open. The tool takes no name or first message. It does not start a helper.

The tool is available to the top-level agent in a supported fullscreen live workspace, subject to the selected tools and normal `exec` approval policy (`tools.approval.new_chat`). It does not use `/new`’s single-chat replacement behavior. A parked chat or a chat already switching cannot request another handoff.

“New live chat requested” acknowledges the handoff request, not a successful launch. The workspace shows the new chat when it arrives or reports a launch failure. See [Live chats](../trailcam/home.md#live-chats) for switching and launch limits.
