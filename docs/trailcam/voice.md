# Voice

Type `/voice` in a chat, talk, and hear the answer. Type `/voice` again to turn it off.

Voice is an optional add-on for a Linux desktop, in its own repository: [trailcam-voice](https://github.com/thesiclab/trailcam-voice). Without it, `/voice` only tells you how to get it.

## Install

```sh
pipx install git+https://github.com/thesiclab/trailcam-voice
trailcam-voice setup
```

`setup` downloads the speech models. The repository is private for now, so you need access to it.

## First use

1. Open the chat you want to talk to and type `/voice`.
2. Pick your headset. The add-on remembers which headset it is, even when the system gives it another number.
3. Wait for `Listening` and the headset's name in the status line, then talk.

The microphone stays open until you turn voice off. Voice stays with its chat when you look at another tab. If that chat itself changes (a new, cleared, resumed, forked or branched chat, or a move in the tree), voice turns off and says so.

## Commands

| Command         | Does                                       |
| --------------- | ------------------------------------------ |
| `/voice`        | Turn voice on or off                       |
| `/voice on`     | Turn it on                                 |
| `/voice off`    | Turn it off and close the microphone       |
| `/voice device` | Forget the saved headset and pick it again |

`/voice` works in the main chat of the terminal only, not in helper chats, for collab guests or in `trailcam -p`.

While an approval waits for your answer, Trailcam refuses `/voice off` too. The microphone stays open until you answer the approval and type `/voice off` again.

## What the status line says

| Status                  | Means                                                              |
| ----------------------- | ------------------------------------------------------------------ |
| `Voice starting`        | The add-on is starting, or waits for you to pick a headset         |
| `Listening · <headset>` | The microphone is open                                             |
| `Speaking · <headset>`  | You hear a reply. Talk over it to silence it                       |
| `Voice muted`           | Nothing is heard, for example because the headset is not connected |

Voice never switches to another microphone by itself.

## What your words do

- What you say is sent to the chat as a message. It shows as `[bridge] <text>`.
- Talking over a reply silences the reply. The work goes on.
- "Stop" on its own silences the reply and stops the work, as **Esc** does.
- If the chat is busy, your words are not sent, and you are told so.
- During long work you hear a short update after 30 seconds, then at most once a minute.
- Your voice never approves anything. Approvals stay on screen or on the YubiKey.

## Privacy

With the default local speech models, the sound of your voice stays on this machine. The text of what you said goes to the chat, and so to the chat's model, like a typed message.

Trailcam talks to the add-on over a private connection on this machine only. Its token is new each time, is kept in memory and is never saved. It does not use your `/bridge` settings, and a `/bridge` that is on keeps working. The add-on does not get your provider keys from Trailcam.

## When it does not work

- **`/voice` says the add-on is missing.** Run `trailcam-voice devices` in a new terminal. If the command is not found, install the add-on, or run `pipx ensurepath`. Then start Trailcam again, so that it sees the new `PATH`.
- **Voice stays muted.** Connect the headset, or pick another with `/voice device`.
- **The headset is not in the list.** `trailcam-voice devices` shows what the add-on can see.
- **The speech models are missing.** Run `trailcam-voice setup` again.
- **Voice turned itself off.** The message says why. Type `/voice` to start again. Nothing you said is sent twice.

## Undo

`/voice off` closes the microphone. To remove the add-on:

```sh
trailcam-voice forget
pipx uninstall trailcam-voice
```

The downloaded models stay in `~/.local/share/trailcam-voice`. Delete that folder to free the space.
