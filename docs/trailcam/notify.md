# Notify

`/notify` sends a short notification to your phone, or to any command, when the session needs you. It is off until you turn it on. Settings are in `~/.trailcam/agent/notify.json`, saved readable only by you, because they can hold a Telegram bot token.

## Set it up

**ntfy** is the simplest. Install the ntfy app (or open `https://ntfy.sh/<topic>` in a browser), pick a hard-to-guess topic name and subscribe to it, then:

```
/notify ntfy https://ntfy.sh/<topic>
/notify on
/notify test
```

A topic on the public `ntfy.sh` server is readable by anyone who knows its name. Use a long random topic, a self-hosted server, or a protected topic.

**Telegram:** create a bot with @BotFather, send it a message, and use your chat id:

```
/notify telegram <bot token> <chat id>
```

**Command:** any program, run without a shell, with the title and the line appended as two arguments:

```
/notify command /usr/local/bin/my-notify
```

It also gets `TRAILCAM_NOTIFY_EVENT` (`long-turn`, `needs-you`, `agent-done`, `stopped-on-error`, `config-changed`, `learning-failed`, `test`), `TRAILCAM_NOTIFY_TITLE`, `TRAILCAM_NOTIFY_BODY` and, for `stopped-on-error`, `TRAILCAM_NOTIFY_REASON`. Route events with the event name, for example:

```sh
#!/bin/sh
case "$TRAILCAM_NOTIFY_EVENT" in
  stopped-on-error) my-alert --urgent "$1: $2" ;;
  *) my-alert "$1: $2" ;;
esac
```

Each configured target gets every notification. The command is stopped after 10 seconds.

## Events

| Event                                 | When                                                                                                                                                                                                                               | Title                                    | Line                                                                                              |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `long-turn` (`longTurn`)              | A turn that ran at least `minutes` (default 5) finished                                                                                                                                                                            | `Trailcam: done after 7 min`             | First line of the final reply                                                                     |
| `needs-you` (`needsYou`)              | A tool approval, an `ask` question or a plan review is waiting                                                                                                                                                                     | `Trailcam needs you`                     | The approval or the first question                                                                |
| `agent-done` (`agentDone`)            | A background agent finished, failed or was aborted                                                                                                                                                                                 | `Trailcam: agent <id> finished`          | First line of its description                                                                     |
| `stopped-on-error` (`stoppedOnError`) | The turn stopped on a provider error and is not being retried: rate limit, auth failed, billing, overloaded, server error, or another error                                                                                        | `Trailcam stopped: rate limit`           | First line of the error                                                                           |
| `config-changed` (`configChanged`)    | `config.yml`, `models.yml` or `mcp.json` in `~/.trailcam/agent`, the project's `.omp/settings.json`, or a skills folder (`~/.trailcam/agent/skills`, `.omp/skills`) changed on disk; changes within 2 seconds are one notification | `Trailcam: settings changed` (or skills) | The changed file names                                                                            |
| `learning-failed` (`learningFailed`)  | Two Essence learning ranges in a row failed or were refused; once until one succeeds                                                                                                                                               | `Trailcam: Essence learning failed`      | The latest reason, such as `The proposal was refused: scan: added text looks planted (new-host).` |

A user abort sends nothing. Changes Trailcam makes itself to `config.yml` (for example choosing a model) also count as settings changes.

## What is sent

Only the title and one line: the first non-empty line, at most 120 characters. Never the rest of a reply, tool output, file contents or your messages. Only the main interactive session sends; subagents and `trailcam -p` runs do not.

## Commands

- `/notify`: on or off, targets (ntfy host, Telegram chat id, command path; never the token or the topic), events, minutes.
- `/notify on`, `/notify off`.
- `/notify ntfy <url>`, `/notify telegram <token> <chat>`, `/notify command <path> [args...]`, `/notify clear ntfy|telegram|command`.
- `/notify minutes <N>`, `/notify events <longTurn|needsYou|agentDone|stoppedOnError|configChanged|learningFailed> on|off`.
- `/notify test`: sends `Trailcam test` to every target, even when off, and says per target whether it was sent.

A target that fails shows one warning per session; later failures are silent. Nothing is retried.
