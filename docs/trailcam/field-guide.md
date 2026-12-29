# Trailcam 6 field guide

**Need to get back to work?** Click **Chat** to get back to the conversation in this window. To pick up a different conversation, click **Home** first. **Typing a new prompt on Home starts a new job**, even if a saved chat is highlighted.

[Start the day](#start-the-day) · [Try it](#try-it-without-changing-a-project) · [Find a tab](#what-the-six-tabs-show) · [Follow a job](#follow-a-job) · [Answer a request](#answer-a-request) · [Recover](#when-something-looks-wrong) · [Key reference](#key-reference)

## Start the day

1. Open a terminal in your project folder. Run `trailcam`. On a new install, follow the startup questions. If you need a provider, use `/login` or follow the [provider guide](../providers.md). [Installation instructions](../../README.md#install) are in the README.
2. **Continue yesterday's work:** on Home, leave the input empty. Click the chat you want, or use **↑/↓** and **Enter**. For an older chat, type `/resume` and choose it from the list. From a shell, `trailcam --resume` opens the picker directly.
3. **Or start fresh:** type a request on Home and press **Enter**. Chat opens. If you launched with a prompt or resumed a chat, you may already be there.
4. Check the folder and branch in the bottom row before asking for changes. If you resumed a busy conversation, look at what is still running before sending the job a second time.

A useful first message after a handoff:

> Read only. What were we doing, what is still running, and what decision do you need from me? Distinguish what you checked from what you remember.

**Three keys to keep:** **F4** goes between Home and Chat. **F6** brings back tool details or gets them out of the way. **F9** goes back to live output after you inspect an earlier call. You can also click a tab by name. The hints under the input change with the page.

## Try it without changing a project

### Practice without a model

In an idle chat, type `/tutorial` and press **Enter**. Count tracks in the sample field log. Press **F6** to see how the tool details move. Try the practice approval: it grants no access. Choose **Skip Chapter** to move ahead, or **Skip Tour** or **Esc** to leave. This exercise does not change your project, chat history or memory.

### Follow one real request

This part uses your selected model. Pick a non-sensitive practice project with a README. Start on Home and send:

> Read README.md and tell me the first command a new contributor should run. Quote the heading where you found it. Do not run the command or change any files.

1. **Watch the trail.** A step groups the tool calls in one reply. If the model reads the file, look for that read in Chat. The bar below the woods tells you what is happening and how much context is left.
2. **Check the evidence.** Click the read call. Look for the heading in the details. If your window is narrow, press **F6** to see the details and again to return. Press **F9** to follow new activity.
3. **Check the result.** Click **Changes**. A new chat that only read a file should have no changed files. This page covers work recorded in this chat, not every change already in your checkout.
4. **Find your way back.** Click **Chat**. Ask a follow-up there, such as “What does that command do?” Press **F4** to see Home, then **F4** again to return to the conversation.

## What the six tabs show

Click any tab or use **F2** for the next one and **Shift+F2** for the previous one. These are views inside one terminal window. A helper, a saved chat and a second terminal window are different things.

| Tab | Go here when you want to… | What to do next |
| --- | --- | --- |
| **Home** | Find a conversation or start a job | Look under **Needs you**, **Running**, **Open in another window** or **Resting**. Select a row with an empty input to resume it. |
| **Chat** | Talk to the agent or check its work | Read the conversation on the left. Select a step or call to inspect the details. |
| **Changes** | Find the files this chat touched | Pick a tree or use **F7/F8** to move between files. Read what happened to each file. |
| **Item 17** | See what access is available or waiting | Pick the window, Sas Mode, a door or a job. The tab shows state; selecting an item does not grant access. |
| **Memory** | Check what the agent remembers | Browse the pages here. Use `/essence` for edits or `/essence context` to see what was loaded. |
| **Helpers** | Find out what a background agent is doing | Pick a helper, then press **Enter** or click to see its chat. An empty page is normal if nobody was asked to help. |

On the other tabs, the input still talks to the current chat. For instance, typing on **Memory** is not editing a memory page. **Home is the exception**: sending a prompt there starts a job.

## Follow a job

**To see what happened earlier:** click a step in the woods or press **Shift+F7/F8** in Chat. That limits the details to the calls from that step. To inspect one call, click its row or use **F7/F8**. When it is pinned, **Shift+PgUp/PgDn** scrolls its output without moving the conversation. Press **F9** when you are done. If a **Reference** action appears, **F10** lets you refer to that call in your message.

**To read while work continues:** point at the pane you want to scroll and use the wheel. If the details seem frozen, check whether you pinned a call before concluding the agent stopped. The bottom key hints show which actions make sense right now.

**To check a second job:** go Home. A chat marked **Open in another window** belongs to that window. Go there to answer it. Without shared status, Home may know only that it is open. If switching away from running work brings up a confirmation, read it before leaving. You do not have to switch conversations to inspect a helper: open **Helpers** instead.

## Answer a request

A question asks for information. An approval asks for permission. Read the request above the input before pressing a key.

- **You were already typing:** keep finishing your draft. While the typing guard is active, immediate keystrokes stay in the draft and Enter does not answer the new question. Pause for half a second, then type the answer. Check which field contains the text before submitting. After answering, check the original draft before sending it.
- **You need more detail:** follow the scroll hint on the card. On a long approval, use **Ctrl+O** or the page keys shown. **See the changes**, when offered, opens Changes without approving anything. Return to the request to decide.
- **You are ready:** click the intended answer or use the key shown beside it. If the request is unfamiliar, decline it and ask for an explanation. Do not approve a different request just to clear the queue.
- **An external approval is waiting:** the Item 17 tab shows what needs you. A chat answer is not a hardware touch or phone approval. Match the requested action with the request on your device.

### Item 17 operator shortcuts

These require the [operator extension](../../extensions/item17/README.md). You do not need to turn on Sas Mode to navigate Trailcam.

| Goal | Command in Trailcam |
| --- | --- |
| Check the overview, doors or installed jobs | `/item17`, `/item17 doors`, `/item17 jobs` |
| Inspect approvals or request the normal window | `/approvals` to inspect; `/window` or **Ctrl+Alt+W** to request |
| Inspect Sas Mode or request activation | `/sas` to inspect; `/sas on` to request |
| Renew an active lease or turn it off | `/sas renew` or **Ctrl+Alt+R** to renew; `/sas off` to end it |

A request is not confirmation. Check the returned status and time. **Unknown** means Trailcam could not read the state. The jobs list describes installed jobs, not their most recent run. See [Item 17](item17.md) for setup and operating details.

## When something looks wrong

| Symptom | First move |
| --- | --- |
| I see a list of jobs instead of my messages. | You are on Home. Press **F4** for the current chat. For another chat, select its row with the input empty. |
| I typed a prompt on Home by mistake. | If you have not submitted it, do not press Enter. Save the text somewhere safe, clear the input using the displayed hint, and open the intended chat. If you sent it, check **Running** before trying again. |
| The tool pane replaced Chat or vanished. | Below **140 columns**, **F6** switches between views. At **140 or more**, it hides or shows the side pane. Widen the terminal if you want both. |
| The woods disappeared. | **F3** toggles the picture for this session. Below **22 rows** it stays hidden. Make the window taller. |
| The keys do something else on my laptop. | Click the tab or a clickable hint. If your keyboard uses the function row for media controls, try holding **Fn** with the function key. |
| I missed a notice while on another tab. | Open **Chat** and read the latest messages. A later notice can replace the one in the status row. |
| A typed answer is missing. | Look in the draft before retyping. Pause and answer in the question field. If you are inspecting old output, **F9** returns to live details. |
| I cannot find yesterday's conversation. | Try `/resume` from the original project and profile. If another window owns the chat, return to that window. |
| The tabs never appeared. | Check `trailcam --version` in the shell. The tabs need the fullscreen split layout. A saved single-pane or inline setting can override it. See [display settings](home.md#default-look). |
| The program will not start or a feature is missing. | Run `trailcam doctor` from the shell, or `/doctor` in a working chat. [Doctor](doctor.md) checks without making changes. Keep the exact error and version; do not reinstall or erase a profile to diagnose a layout problem. |

### Work in one pane for a session

If you just need to finish the job and the tabs are getting in the way, **F6** is the quickest way to hide the side pane on a wide screen. To start without the tab layout at all, save this in a new file called `one-pane.yml` outside your project:

```yaml
display:
  splitToolDetails: false
```

From your project directory, run `trailcam --config /full/path/to/one-pane.yml --resume`, substituting the actual path. Choose your chat. This overlay applies only to that process. Launch normally next time to use your usual settings. It does not downgrade Trailcam.

### Leave a clean handoff

Before closing a busy window, check **Home** for waiting requests, **Helpers** for unfinished work and **Changes** for files to review. In the correct **Chat**, ask:

> Summarize what changed, which checks actually ran, what still needs me, and the first safe step to resume. Don't change anything else.

Wait for the reply. Note the chat title and project. Next time, use `trailcam --resume` from that project.

## Key reference

| Key | Action |
| --- | --- |
| **F2 / Shift+F2** | Next / previous tab |
| **F3** | Hide or show the woods |
| **F4** | Home and back to Chat |
| **F6** | Switch views on narrow screens; toggle details on wide screens |
| **F7 / F8** | Previous / next call in Chat, or previous / next item on a page |
| **Shift+F7 / Shift+F8** | Previous / next step in Chat |
| **Shift+PgUp / Shift+PgDn** | Scroll a pinned call |
| **F9** | Follow live output again |
| **F10** | Reference the selected call when offered |

For more: [Memory and learning](essence.md) · [Notifications](notify.md) · [Project Manager](project-manager.md) · [Updates and imports](home.md).
