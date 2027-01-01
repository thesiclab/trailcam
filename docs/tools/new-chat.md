# new_chat

`new_chat({})` opens a fresh, empty chat in the same working directory, in the background. The chat on screen, its draft and its scroll position stay as they are. When the new chat is ready, it appears in the forest and on Home, and the user selects it like any other chat. The tool takes no name or first message. It does not start a helper.

The agent can call it several times in a row, also while the user looks at another chat. **Shift+F5** and `/new` still switch to the chat they open.

The tool is available to the top-level agent in a supported fullscreen live workspace, subject to the selected tools and normal `exec` approval policy (`tools.approval.new_chat`). It does not use `/new`’s single-chat replacement behavior.

“New chat is starting in the background” does not confirm a successful launch. If the new chat closes before it is ready, the chat on screen shows why. A chat that is not ready within 60 seconds, for example because it asks a question at startup, is closed with a message. See [Live chats](../trailcam/home.md#live-chats) for switching and launch limits.
