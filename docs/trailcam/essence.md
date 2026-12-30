# Essence in Trailcam

[Essence](https://essence.mabus.ai) gives the agent a memory of who it is and how to work with its person, kept as Markdown files in a private store:

- **The portrait:** the Identity, who the agent is with this person, in the agent's own first person. An older portrait can have ten more sections; they stay as they are.
- **Stories:** moments you shared, in `stories.md`. The agent reads it when you bring up an old moment. Nothing in Trailcam writes to it.
- **Landscapes:** one per area of work, saying what is true there now.
- **Strokes:** one per procedure, how the agent does one thing.
- **Brushes:** one per ability (a login, a role, a token or a tool): what it can reach and where its key lives.
- **The sketchbook:** tasks, with the details of each one, and ideas for later, one file per month.
- **The scrapbook:** loose notes, kept only until a later chat sorts them.

Trailcam never runs an Essence installer at startup. The packaged CLI pins the separate [Essence 7.2.0 companion](https://github.com/thesiclab/essence/tree/v7.2.0), which speaks protocol v1. The historical 3.7.0 hook installer cannot serve native requests. When the companion is missing or incompatible, `/essence` explains why and ordinary chat remains available.

Essence is on by default. With a compatible companion installed, the first interactive, persistent session with a chat model sets up the profile's private store. A new store starts with the Identity that Essence ships: **Mabus**, with no personal memories. The first turn can already carry the starter Identity. Existing portraits and bindings aren't rewritten. Before you choose a model, or without a companion, there is no automatic setup.

The first notice explains what is stored and shared. Choose **Got it** to acknowledge it or **Turn Essence off** to disconnect and keep the files. Dismissing the notice without choosing leaves it available on the next launch.

### Customize the Identity

Run `/essence interview` or choose **Identity interview** in `/essence`. The optional interview asks ten questions, one per screen, without calling a model. Each question has an **Other** choice for your own words. The interview drafts a new first-person Identity; review it, **Edit** any part of it, or **Cancel** without saving. The draft keeps the line with your name, and the agent's name when it is Mabus or one you confirmed earlier, unless you edit it. **Save** replaces only the Identity and makes it available on the next eligible chat turn. If a save is refused, Trailcam says why and the editor comes back with your text. If the portrait changed while you were editing, your text does not replace that change: copy it, choose **Cancel** and open the Identity again.

Choose **Edit Identity** in `/essence` to change the text yourself. The current Identity opens in the editor. Your own headings are fine; only numbered ones such as `### 2.` are refused, because the Identity is one section. Nothing is saved until you choose **Save**. Whatever follows the Identity in the file stays as it is.

The agent never writes its Identity, and neither does learning. When you want it changed, the agent points you to these two choices. It follows a correction or a remark about tone in the chat, without comment. A rule about its own behavior it does not save: it says so, and you decide.

The one thing the agent can fill in is your name, in the line **The user's name:** at the top of the Identity (Essence with `userName: 1`). When you tell it your name, Trailcam shows you the exact name to confirm and why the agent wants to save it, and only that value changes. **Undo name change** in `/essence` takes it back during the same session, as long as the portrait has not changed since. An Identity without that line stays as it is; you can add the line with **Edit Identity**.

In a chat that carries memory, the Identity is the prompt's "Who you are". Without Essence, or while the Identity is empty, that is [one plain line](../system-prompt-customization.md#who-you-are).

To rename the agent, use **Edit Identity**.

`/essence` shows the current binding, store format and engine version. **Turn Essence off** is the off switch: it keeps all files, and `/essence` turns Essence back on with the same store. **Change store** can bind an existing store or **Start fresh** with a new store that starts with the Mabus Identity. Start fresh never replaces a store that is already there.

### Use an existing store

**Change store → Use an existing store** asks for the folder's absolute path and inspects it read-only first. Then:

- A store that already has its `.essence-store.json` marker offers **Use it and keep learning**: Essence binds it writable, with checks and the sketchbook on, exactly like the profile's own store.
- A store made by the Essence hooks (Claude Code), with no marker yet, offers **Migrate it and keep learning**. Migrating only adds the `.essence-store.json` marker; no document changes. While Essence is bound to that store, `/essence` offers **Undo migration**: it turns Essence off and removes the marker again. The companion refuses the undo once documents changed since the migration (for example after learning edited a landscape); the store then stays migrated.
- **Use it read-only** binds any compatible store for reading only, and changes nothing in it.

After either keep-learning choice, learning is on: a learning grant this profile already had for the same scope moves to the new store; otherwise the **Enable learning** dialog opens right away (provider and model, review or automatic, hook owners, confirm). Canceling it leaves learning off and says so; **/essence → Learning → Enable learning** turns it on later.

Other programs that write the folder (your own scripts) can make a learning run stop with a conflict; it retries on the next range. Turning Essence off and on again binds the same existing store, as long as it still inspects as a writable store; otherwise Essence starts the profile's own store.

## Session learning

Learning starts on its own with your chat model, applying validated proposals automatically, when that model can do tool-free synthesis. Nothing is sent to set it up. Open **/essence → Learning** to pause it, switch it to review first, choose another synthesis model, or turn it off. A changed route needs renewed consent. `trailcam import claude-code` archives a hook only when every script it names has the name or the exact content of one that Trailcam or Essence ships. Every other hook is imported, even one whose command mentions Essence.

If learning is on and you switch chat models yourself, your next typed message asks which model should propose memory updates. The separate page question, when shown, comes first: it chooses a model to look up a relevant page, not to update it. Time spent answering does not use the extension’s 30-second execution budget. The new chat model is selected for learning when eligible. Otherwise **Keep current learning choice** is selected; this keeps the previous learning model and its approved destination, without undoing your chat model switch. Escape also keeps that choice. You can pick an eligible alternative; a new destination needs confirmation. Changing the learning model keeps your review policy, hook owners and pause state. Automatic chat fallbacks do not ask, and switching chat models never turns learning on.

If Trailcam cannot queue pending text, it keeps the previous learning choice. Retry the change in the same chat under **/essence → Learning → Change learning consent**.

A synthesis model qualifies when Trailcam can build its exact request offline: an https address, or plain http to this computer or to a private LAN address you configured (10.x, 172.16–31.x, 192.168.x, 169.254.x, IPv6 unique-local or link-local, or a `.local` name). For a LAN address, Trailcam says that the slice travels unencrypted on your LAN. A key that comes from a command (an Item 17 door, a password manager, a key file read by a command) works too: it is resolved the same way as for chat, and the consented route records which header carries it, not its value, so a re-minted key keeps learning on. Routers and gateways that change requests out of sight (OpenRouter and Vercel routing, extra body fields, request-time headers, provider request hooks) are still refused.

Claude models can learn, with an API key or the Claude login Trailcam already uses. For a local Claude login on Anthropic’s own messages endpoint, new consent survives a refresh when Anthropic confirms the same account and organization for both access tokens. Trailcam checks the exact bearer locally; preview does not look up an identity online. A different account, organization or routing header requires renewed consent. Without that confirmation (including older credentials), through a credential broker or proxy, or with a literal key, consent stays tied to the credential value. A consent saved before this change stays tied to its original bearer; renew it once after a verified login or refresh to enable continuity. When no configured model qualifies, **Enable learning** names each refused provider with its reason (for example custom headers or authHeader, plain http to a non-LAN host, or an unsupported API) and says what to do next: fix that reason, or add a provider learning accepts, such as a LAN Ollama provider.

ChatGPT learning is opt-in, even when it is your chat model. Choose the built-in `openai-codex` model under **Learning → Enable learning** or **Change learning consent**. Preview builds the exact tool-free JSON locally, without a network request, login refresh or device check. Only on send does the normal ChatGPT client perform its separate device check; it can add a device token and device signals to a header, not to the message. The official endpoint, model, account, and exact login token stay bound to your choice. Learning never refreshes a login or chooses between accounts: if more than one account qualifies, select one for the chat first. A changed token needs renewed consent. Custom endpoints, headers, proxies, broker credentials and command keys are not eligible. Scrapbook sorting uses the same checks.

At compaction, session end, or a confirmed learning model change, Trailcam saves range identifiers and integrity proofs, not conversation text, in a private local queue. New visible user and final assistant text from an admitted range can be sent with selected store excerpts on idle or the next eligible launch. Tool results, attachments, hidden instructions, text that Trailcam wrote itself (such as the prompt of `/commit` or a repeat of `/loop`), workers, and pre-consent history are excluded. The synthesis model has no tools. Changing the store or scope invalidates old work.

Changing the model or renewing learning consent for the same store and scope keeps earlier ranges on hold. To send an unsent range, choose **Learning → Retry failed or interrupted range** and confirm the destination. A possibly sent range can only be checked for a recorded proposal, never sent again.

Each tool call in a range becomes one short line, such as `[tool] bash: git status`: the tool name and its main argument, at most 160 characters, with secret-shaped values masked. Tool results never go. Each run sends up to six landscapes whose triggers appear in the range, and permission to start one new landscape. Learning can then rewrite a stale line in place, add a line, or create a landscape. The portrait, Stories, strokes and brushes never change. When the texts do not fit the request limit, Trailcam drops landscapes and asks again; it never cuts a text. If not even a new landscape fits, the range ends unsent and can be retried from the menu. The companion refuses a run that breaks a guard, for example an added web address whose host is in no store document, and Trailcam shows the reason. After a change to a landscape, Trailcam shows any landscape check problems: a missing `Triggers:` line, a stale `Last updated:` date, two lines for one thread, an overlong line, or a missing brush named by `brush-rules.json`. The model's notes for other places go to `synthesis-inbox.md` in the store.

Learning needs an Essence that keeps it out of the portrait (`synthesis: 3`, newer than 5.0.0). With an older one learning does not run, and `/essence` → **Learning** says so.

Learning never treats memory the agent was handed as something new: the model sees no sentence the agent repeated from memory.

If you say “You should already know this,” Learning counts a possible missed recall instead of learning that sentence as a fact. A separate detail you give in the same message can still be learned. A correction alone needs no model call. In **/essence → Learning**, compare the last seven days with the seven before them. A topic match means nearby words you typed matched a landscape's triggers, not that the answer was definitely there. The counts are local, not a log of what you said.

When two learning ranges in a row fail or are refused, `/notify` sends one `learning-failed` note with the latest reason ([Notify](notify.md)). It needs `/notify on` and a target, and `/notify events learningFailed off` stops it.

Use **Pause** to stop capture and dispatch until you choose **Resume**, even if you change the learning consent or the store or turn learning off and on again. Use **Preview next range** to inspect the exact outbound JSON without contacting the provider or refreshing credentials (a key command still runs once, as for chat), or **Cancel queued ranges** to discard work. Retry can send unsent work; for a possibly sent request it only checks for a recorded proposal and recovers a pending automatic approval. Neither cancellation nor disconnect can recall an already sent request. Unsafe work is quarantined without changing the chat journal.

After each learning run, a small card at the top right shows its outcome and reason: **saved**, **proposed** (waits for review in **Changes**), **refused**, **failed** or **nothing to learn**. It never takes focus and goes at your next key press or after 30 seconds.

Learning works in sessions of any length: Trailcam keeps an index of each session journal it has verified and reads only what was appended since. A single journal record over 2 MiB stops learning for its range. Each failed range keeps the stage it failed in, such as `unavailable@route` or `unavailable@context`, and **Retry** can queue any range that was never sent. Learning fits each request to the model's context window and drops landscapes until it fits; for an Ollama model, set the model's `contextWindow` in `models.yml` to the `num_ctx` it runs with, because Ollama silently cuts a longer prompt.

## Ask the agent to remember something

Say it in your own words, anywhere in a message: "remember that the spare key is in the blue box", or "can you remember this for next time?". The agent saves the fact, not your whole message, on the page it is about, and tells you where. If no page fits or it is unclear what you mean, it asks. It does not save a rule about its own behavior or identity this way: it says so, and you decide.

When a message you type contains the word "remember", a small model first reads whether you want something remembered. "Do you remember when we fixed that?" is a no. On a yes, the agent gets a hidden note before it answers.

- **What is sent:** what you typed (up to 2,500 characters), without pasted blocks and attachments, and the agent's last reply (up to 900). Of a longer message, the text around the word "remember" is kept; a longer reply is cut in the middle. Known session secrets and secret-shaped values are masked first.
- **To whom:** the first role set in your own `modelRoles`: `essence-remember`, `smol`, then `default`. Without one, the chat model is used. An unavailable selection skips this request. It never goes to another company, and only to an address Trailcam can verify. For a local Ollama chat, a model in Ollama's cloud (its name ends in `:cloud` or `-cloud`) is another company. With `models.offline` on, no model there is asked. It uses the same login or key as chat and counts in the session's usage.
- **How long:** at most 3 seconds. After that, on an error or with an answer Trailcam cannot read, your message goes on without the note.
- **When:** while Essence is on with a store it can write to, whether learning is on or off. Words you type after a command that sends them on, such as `/plan` or `/queue`, count too. File commands, skills, text you did not type, helpers, unattended runs and chats with a connected collab guest are left out. With `tools.approval.essence_save: deny` no model is asked, and Trailcam tells you once that saving is blocked.

A card or a line that the agent saves is in **Changes**: with automatic learning it applies at once and can be undone there; otherwise it waits for your review.

## Working memory and stored pages

The **Memory** tab opens on **Working memory** for the current chat. **Last sent** shows the sources identified in its most recently captured request. It groups automatic memory, manual reads, conversation and fixed inputs without displaying their bodies. **Full text** means the whole source was identified; an **Excerpt**, **Summary** or **Reference** is not the whole source. **As supplied** does not promise the original was complete. Protected inputs are labeled without showing their contents. A partial record says so. If there is no captured request (including for an older resumed chat), nothing is inferred from the chat history or the store.

Sending a steering frame updates **Last sent**. Reading the automatic response that follows it does not: no new request went out. A file outline describes structure; it is a summary, not a quote from the file. Unknown media, or media that is identical across inputs after clipping, can leave the record partial because Trailcam cannot tell which source was sent.

On an unshared host chat, click a source name to read the portion supplied in that request. `v` opens the first inspectable source or advances to the next; `b` or **Back to list** closes the detail. The list shows names, not text previews. Changing chats or receiving a new request closes the detail. Hosting or joining a shared room hides the desk. Memory never reopens a file to fill in missing text.

A verified read may show a reviewed guide or an optional Essence page. A summary shows only its supplied summary text; a task-progress summary can show counts but not task names. Clipped excerpts stay clipped. Protected inputs, secret-bearing sources, and content that cannot be verified have no clickable detail.

**Next request** shows which sources are closed and who closed them, not a prediction of everything the next request will contain. Click **Close** or **Reopen**, or use `n`/`p` to select a control and Enter to apply it. One control covers all occurrences of the same source. Closing a source does not change **Last sent** or delete its stored page. Reopening makes it eligible again; it does not guarantee it will be sent. Use PgUp/PgDn to scroll.

Click a chat’s landmark or use **Shift+F7/F8** to inspect the previous or next live chat while staying on Memory. Each chat keeps its own draft, work, questions, receipt and pending controls. If you quit the workspace from Memory with other chats open, the confirmation appears above any waiting question. Cancel returns to Memory without answering the question or clearing either draft. To manage stored pages, use `/essence browse` from Chat. Browsing does not add a page to the request.

## Browse memory

In `/essence browse`, open a landscape, stroke or the current sketchbook month. Press `e` to edit, then **Ctrl+Q** to save. Cancel leaves the page alone. If another writer changed the page, copy your draft and reopen the page before editing again. Press `u` to undo your last save to that page during this browse, unless a later edit touched it. Leaving the browser keeps completed edits and drops Undo. These edits do not appear in **Changes → Undo history**. The editor sends nothing to a model; normal memory-sharing settings still govern later turns.

This needs a writable native store and a companion advertising `humanEdit: 1`, which the pinned Essence 7.2.0 provides. Older companions and read-only bindings still browse. The companion uses its existing guarded file exchange, which retains displaced files to protect concurrent writers. Identity still uses **/essence → Edit Identity**. Both the original and edited page must be nonblank and fit in a companion request (1 MiB including JSON), so Undo can restore the original. The editor preserves tabs and LF or CRLF endings; it refuses pages with mixed endings or control characters it cannot display safely.

Use `/essence browse` to open the portrait, Stories, a landscape, a stroke, a brush or a sketchbook month. Use the arrow keys to scroll a document and `n` or `p` to move between pages. `l` opens a linked description. Trailcam displays strokes and brushes as text; it never runs them.

`/essence search` (**Search memory** in `/essence`) searches the portrait, Stories, landscapes and sketchbook for a word or phrase: whole words, any case, never a pattern. Results quote each matching line exactly, grouped by file and section, with its line number. Every match is shown, so notes that disagree appear side by side. If nothing matches, it says so. Search needs Essence 3.10.0 or later and sends nothing to a provider. With Essence 3.11.1 or later, press `o` to open a match's section (a heading shared by several sections lets you choose by line), then `f` to read the whole file from that heading.

In a writable landscape, press `t` to edit its triggers, one per line. If the landscape changes while the editor is open, reopen it and edit the new version. `/essence sketch` opens the monthly archive or appends a timestamped note to the current month. Press `/` inside a month to search that month. Neither browsing nor appending sends text to a provider.

Memory reaches chat by default. Trailcam loads the portrait's identity, an optional action-rules landscape and, with a companion that supports it, the newest sketchbook notes on start, resume, session switch and compaction. It matches additional landscape triggers against the current prompt locally. At most 16 KiB of memory accompanies a main chat request, and only to the model you are chatting with when Trailcam can verify where its requests go; other models get none and you are told once. Memory follows a model switch on the next prompt. Collab guests never receive it. `/essence context` shows what was loaded, opens omitted material locally and chooses or clears the action-rules landscape. To stop sharing, turn Essence off; that cannot recall text already sent.

With an Essence companion that lists landscapes (`landscapeList: 1`), the memory also holds a list of all your landscapes from session start, made again after each compaction: one line per page with its ID and what it is about. Essence makes the list from the files, so a new page is on it and a removed one is gone. The text comes from the page's `About:` line under `Triggers:`, else its title. When the list is too long, it says how many pages were left out. It can add up to 6 KiB to a request.

With an Essence companion that has cards (`cards: 1`, 3.13.0 or later), each message brings the one landscape that matches it best, whole, and at most five cards. A card is a small part of `cards/<name>.md` with one lesson or detail. Matching compares whole words with a landscape's `Triggers:` line and a card's `Words:` line on your computer, without a model; a word that several landscapes share counts less, and without a good match nothing is added. Of a landscape over 10,000 characters only the start is sent, with a note to read the rest. Dated lines carry their age, such as "written 9 days ago". Up to 35 KiB of memory can then accompany a request. This applies to landscapes without cards too. With an older companion, matching works as described above.

With an Essence companion that returns a shortlist (`landscapeShortlist: 1`), a small model you pick can choose the landscape for a message, or none. Essence first ranks the pages by their trigger words on your computer and names up to six candidates. Trailcam then asks the model which one the message is about, and shows a page only when the model is sure. Cards are picked as before, without a model.

- **Which model:** any model you have whose address Trailcam can verify, the same rule as for chat memory: the `anthropic`, `openai-codex` and `ollama` providers. It works with any chat model that gets memory, and it uses the same login or key as chat.
- **When you are asked:** once at the first start, right after the Essence notice, and with your next message after you switch the chat model yourself. Trailcam does not ask after an automatic fallback, in an unattended run, when Essence is off, or when the chat model gets no memory. Enter accepts the selected choice: the current one, else your `smol` or `default` choice (the chat model if neither is set) when listed at the same provider and address, else off. Escape changes nothing; unanswered, the first question comes back at the next start.
- **Another company:** when a model belongs to another company than your chat model, its line says that your messages will also go there. Trailcam never picks such a model for you. With `--offline`, a model of another company is not used. For a local Ollama chat, a model in Ollama's cloud counts as one, and with `--offline` no model there is used.
- **What is sent:** your message (up to 2,500 characters), your four messages before it (up to 300 each), the agent's last reply (up to 900, and up to 700 of its open questions), and the names and one-line descriptions of the candidate pages. A longer text is cut in the middle. No page text is sent. Known session secrets and secret-shaped values are masked first.
- **How long:** at most 3 seconds. After that, or on an error, without a login or with an answer Trailcam cannot read, the ranking's own pick is used.
- **Change it:** choose **Page model** in `/essence`, or set `essence.pageModel` in your own `config.yml` (not project settings) to `provider/model-id`, such as `anthropic/claude-haiku-5-5`, or to `off` for the ranking alone. Until you choose, it is off. An old `false` means off. An old `true` means Claude Haiku 5.5, and only while your chat model is on Anthropic too, until you pick it yourself.

Each question is billed to the login of the model you picked and counted in the session's usage.

A card with a `Before:` line is shown at that moment, in the main session only: `Before: merge` before a shell command that merges a pull request, `Before: build` before the agent starts a `task` agent, and `Before: orders` before it messages a running agent. The first call is stopped once and answered with the card; the same call sent again goes through.

**Recall while working.** A request to check a message might turn into a deployment. With cards, Trailcam looks up notes again when a tool result reveals a topic, before recognized actions such as editing a file or pushing a branch, and when a tool fails. For example, an error can bring back the fix you saved last time. A new procedure card can stop an action once so the agent can read it before trying again. This is a reminder, not an approval or a guarantee.

Matching uses short, masked samples on your computer, not the page model. New matches go to the verified main chat model within the existing memory limit, only for the current turn. They do not become tool output or new entries in your conversation. As with other chat requests, a retry can use additional tokens.

An Ollama address you entered yourself (`OLLAMA_HOST`, `OLLAMA_BASE_URL`, or the `ollama` provider in `models.yml` that `/login` saves) counts as verified, plain http on your LAN included; any other provider Trailcam cannot verify still gets no memory.

On turns that carry memory, Trailcam gives the model `essence_read` to browse memory, `essence_search` to find exact quotes (Essence 3.10.0 or later; with 3.11.1, `essence_read` opens a match's section by its heading), `essence_note` to append to the sketchbook or put a loose note in the scrapbook, `essence_save` to save to landscapes, strokes and brushes, and `essence_name` to save your name. Cards and lines apply at once with automatic learning and can be reviewed and undone in **Changes**. Your name always needs your confirmation. You can block a tool with `tools.approval.<tool>: deny`. The tools refuse while a collab guest is connected or when the chat model's destination cannot be verified.

With cards, learning files each lesson as a card in the landscape it is about. Learning does not save lessons about how the agent acts with you, and it never picks your action-rules landscape by itself: that page is a target only when its own triggers match, like any other. The same lesson raises the card's `Count:`. A contradiction replaces the card, and the old one moves to `history/<name>.md` with the date. If it is unclear whether you meant a standing rule or only that moment, nothing changes and the agent is told to ask you.

Restart every open Trailcam session when you update to an Essence with cards. Once a card is learned, Essence 3.12.0 and older refuse the store's change history and can no longer learn or undo there.

With an Essence that has `memorySave: 1`, `essence_save` can also create or change a landscape, stroke or brush, and remove a landscape. It never writes to the portrait, Stories or the sketchbook.

- Trailcam always asks you before it removes a landscape, and names it. Its cards and history go with it.
- Trailcam asks you before it saves a stroke or brush with a link to a site that your store does not know yet, and names each site. A landscape with such a link is refused.
- When learning is off or set to **Review first**, Trailcam shows you each new page, or the whole lines of a change before (−) and after (+), and saves it only on a yes.
- Each of these questions has the line **Why** with the agent's own reason, which Trailcam does not check. A call with a reason under 8 words goes back to the agent once, to say why.
- Every save is in **Changes → Undo history**, where you can undo it.

After the first such save, Essence 7.0.0 and older can no longer learn or undo in that store. With an Essence that lacks `memorySave`, cards and lines still work, and the agent is told that the rest does not.

### The scrapbook

With an Essence that has `scrapbook: 1` (7.1.0 or later), the agent can put a loose note in the scrapbook with `essence_note`. When a new chat starts, Trailcam sorts the notes of finished chats in the background; the chat does not wait for it.

- **What is kept:** a fact or step that clearly belongs to one landscape, card, stroke or brush goes there. Something about a task, or an idea for later, goes in the sketchbook as an entry that starts with "Task:" or "Idea:". Sorting only adds text; it never changes or removes what a page says.
- **What is deleted:** everything else, for good and without an undo. Most notes are deleted.
- **When a note stays:** when a save fails or would need your yes, or when the model gives no usable answer. A later new chat tries again.
- **Open chats:** the notes of a chat that is open in any tab are left alone. When two chats start at once, only one of them sorts.
- **Rules for the agent:** a rule about the agent's behavior or identity is refused when the note is written, and sorting never saves one ([notes-guard](hooks.md#notes-guard)).

One line tells you how many notes were kept and where. When nothing was kept, you see nothing.

Sorting uses the model and the consent of [session learning](#session-learning): the notes, and the pages whose names or triggers appear in them, go to that model, with known secrets and secret-shaped values hidden. It runs only while learning is on and applies changes automatically. While learning is off, paused or set to **Review first**, the notes wait.

## Setup and opt-out

- To leave the Essence companion out at install time, use `npm install --global --omit=optional @thesiclab/trailcam` (omits all optional dependencies). To skip Essence even if the package is installed, launch with `TRAILCAM_NO_ESSENCE=1 trailcam`, or export `TRAILCAM_NO_ESSENCE=1` before your first launch and keep it set. Neither option removes existing data.
- The native client invokes only the package-local companion with the system Python 3. It does not search the workspace or `PATH`, install packages, or download anything. There is no automatic fallback to legacy hooks.
- The companion package and the directories leading to it must be owned by your account or root and protected against other users replacing them. Keep your home and store directories non-writable by other users. If a bound store directory is replaced, use `/essence` to inspect and bind it again or disconnect.
- `--no-extensions`, `--no-tools`, and an explicit `--trusted-extension` allowlist suppress automatic setup and loading. `disableAllHooks: true` in the hook settings disables hook execution.
- Unattended runs do not ask for consent. Private (`--no-session`) runs do not activate the built-in store or legacy adapter. Source checkouts cannot activate the native companion.

## Existing installations and trust

For the legacy hook adapter, data defaults to `~/.trailcam/essence` and the trusted settings file is `~/.trailcam/essence-hooks.json`. To select a legacy installation explicitly, use the launch environment:

```sh
ESSENCE_DIR="$HOME/essence" ESSENCE_HOOKS_FILE="$HOME/essence-hooks.json" trailcam
```

Both paths can be absolute, `~/` paths or relative to the launch directory. Project dotenv cannot select either path. Trailcam does not automatically read Claude Code settings. Remove a previous explicit `--extension` argument for a standalone adapter. An admitted copy at the old user extension path takes precedence over the builtin.

Hook settings contain executable Bash commands. The default settings file must be outside the project, non-symlinked, owned by you and not writable by other users. Selecting another file explicitly means trusting its commands. Use absolute paths to hook scripts: they run in the session's working directory. Only command hooks are supported. Neither setup nor the adapter requests the network; hooks can, including through an ordinary model follow-up. See [network defaults](network.md).

For a persisted session, `<session-file>.essence-hooks` holds the private Claude-shaped transcript for Essence's readers. It can contain prompts, tool inputs and tool results. Keep it private and remove it with its session. `--no-session` has no sidecar.

## Review and checks

Open **Changes → Learned changes** to see each proposal’s source range, model, outcome (saved, proposed or refused), what was learned and why, and the exact edits. While the chat it came from is still on this computer, the view also shows that range of the conversation, read locally; otherwise it says the source is no longer on disk. Approve or reject from the diff; Escape leaves it pending. **Undo history** previews the reverse edit. Undo refuses to overwrite later edits and never resends the original range. To retry a failed or unconfirmed synthesis, use **Retry failed learning…**, choose the range and confirm the destination.

An older version may have quarantined a range without sending it when it hit a journal limit. In **/essence → Learning → Retry failed or interrupted range** (or **Changes → Retry failed learning…**), choose the row marked **check eligibility (quarantined)**. Trailcam offers a destination confirmation only after it verifies that the original range still matches the journal and the current learning consent. Nothing is sent by the eligibility check. Trailcam checks the journal again before dispatch; changed, unavailable, or possibly sent quarantined ranges cannot be resent.

**Checks** start on. Each rule shows its reason and any examples; turn individual rules or the master switch off in this menu. A native rule can request [one correction](hooks.md#a-caught-answer) at main-session settlement. The original answer may already be on screen. The agent is told not to mention it unless you ask; **Last fired** in `/essence` shows what fired. Interrupting stops the correction; the last fired rule and its outcome appear in `/essence`.

### Built-in reply check

The **Checks** menu marks one local rule as **(built-in)**. It runs before your own rules: `unsourced-settings` asks for a source link or an unchecked label when a reply recommends permissions or access levels. Code and quotations are ignored. Use the menu or set `essence.checks.builtinOff` to a list of IDs to turn it off (default `[]`). The master switch controls both sets of rules.

### Reminder

With checks on, each message you type carries a hidden note for the agent, next to the time stamp: the rule broken last with its reason, then the IDs of every check and hook that is on. It is not shown in the transcript, and the agent is told not to mention it unless you ask. It costs no model call; Trailcam asks the companion for the list once and then reuses the list each check already fetches.

### Shipped hooks

With a companion that ships hooks (Essence `hooks: 1`), the **Checks** menu also lists rules every person gets, marked **(hook)** and on until you turn them off. Trailcam uses each one only when the companion lists it and it is on. An older companion also lists `spawn-guard`, `repo-delete`, `unfinished-work` and `restart-claim`. They are ignored: Trailcam has [its own](guards.md) of the first three, which work without Essence.

- `brush-rules`: after an edit or write to a page in the store's `landscapes/` or `brushes/` folder, the agent is told what is wrong with it: a landscape without its `Triggers:`, `Last updated:` or `Brushes:` line, a line over 600 characters that the edit wrote, or a broken rule in the store's `brush-rules.json`. `essence-brush-rules` in [`/hooks`](hooks.md) turns it off too; it runs only when both are on.

Your own rules live in `checks.json` in the store folder and are read by the companion. The file contains a `rules` array. Each rule has an `id`, a `break` pattern, a `reason`, and optionally a `fine_if_person_said` exception pattern and a list of `examples`. All of them appear in the one **Checks** list, each with its own switch: built-ins are saved in `essence.checks.builtinOff`, hooks and your own rules in the store.

```json
{
	"rules": [
		{
			"id": "unasked-recap",
			"break": "In summary",
			"fine_if_person_said": "summari[sz]e",
			"reason": "Omit the recap unless the person asked for one.",
			"examples": ["In summary, the report is ready."]
		}
	]
}
```

### Time stamp

Essence gives the model a hidden time stamp on typed messages, with the time since your last message and since your first message in the session. Set `essence.timeStamp: false` to turn it off. Set `essence.timeZone` to an IANA time zone name, such as `Europe/London`; empty (the default) uses the machine's local zone. The note also gives the UTC time.

### Reread list

Set `essence.reread` in your own settings (not project settings) to a list of text files (default `[]`). It accepts absolute paths, `~/` paths, and paths relative to the session's working directory. Essence sends them as hidden context when a session starts or resumes, after each compaction, and the first time context reaches 50% after startup or compaction. Each file contributes at most 10,000 characters, with instructions to read the rest if cut. A missing or unreadable file is noted instead.

### Long-session nudge

With a writable store, once a session has grown 6,000 KB since its last compaction (or its start), Essence asks the agent, in a hidden note with your next message, to update the landscapes it worked in and add a sketchbook note while it still holds the picture. It asks again every 3,000 KB after that; a compaction starts the count over. Set `essence.nudge.firstKb` and `essence.nudge.againKb` in `config.yml` to change the sizes; `essence.nudge.firstKb: 0` turns the nudge off and `essence.nudge.againKb: 0` asks only once.

## Moving from the Essence hooks (Claude Code)

A store the Essence hooks made, such as `~/.claude/essence`, works as it is: choose **/essence → Change store → Use an existing store**, enter its path, choose the scope, then **Migrate it and keep learning** (or **Use it and keep learning** if it already has its marker). Then remove the Essence hooks from the hook settings, so the hooks and Trailcam do not both write the store.

To start each session the way the hooks did, list the whole portrait and your action-rules landscape in `config.yml`. Each comes in up to 10,000 characters with an instruction to read the rest, at start, after each compaction and at 50% context:

```yaml
essence:
   reread:
      - ~/.claude/essence/portrait.md
      - ~/.claude/essence/landscapes/working-with-you.md
```

The memory index that `trailcam import claude-code` copies does not need `essence.reread`: Trailcam loads it itself, in the project it came from. An entry for it from 3.0.0 or 3.0.1 is skipped, so nothing is sent twice. The exception is a memory folder you chose yourself in Claude Code (`autoMemoryDirectory`): Essence still loads that entry in every project, except where Trailcam already loads the index itself. Trailcam knows that you chose the folder only from the 2.x import record in the upgrade's backup. If that record does not name the folder, or you first imported with 3.0.0 or 3.0.1 and have no such record, the entry is skipped: import again in the project that needs it. See [the Claude Code import](claude-code-import.md).

## Licenses

Essence is MIT licensed. See [the adapter's notice](../../packages/coding-agent/ESSENCE-THIRD-PARTY-NOTICES.txt) for the bundled OMP adapter (`adapters/omp/essence-hooks.ts`). The engine, hooks and synthesis code stay in the separate Essence package. The Mabus Identity a new store starts with comes from that package too.
