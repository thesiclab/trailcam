# Essence in Trailcam

[Essence](https://essence.mabus.ai) gives the agent a memory of who it is and how to work with its person, kept as Markdown files in a private store:

- **The portrait:** who the agent is with this person. Its first section, the Identity, is in the agent's own first person.
- **Landscapes:** one per area of work, saying what is true there now.
- **Strokes:** one per procedure, how the agent does one thing.
- **Brushes:** one per ability (a login, a role, a token or a tool): what it can reach and where its key lives.
- **The sketchbook:** the agent's running notes, one file per month.

Trailcam never runs an Essence installer at startup. The packaged CLI pins the separate [Essence 3.9.1 companion](https://github.com/thesiclab/essence/tree/v3.9.1), which speaks protocol v1. The historical 3.7.0 hook installer cannot serve native requests. When the companion is missing or incompatible, `/essence` explains why and ordinary chat remains available.

Essence is on by default. With a compatible companion installed, the first interactive, persistent session that has a chat model creates this profile's private store, turns on chat context, learning and native checks, and tells you once that Essence is on. Before you log in or choose a model, nothing happens. Without a companion, nothing happens and nothing is shown.

The notice also offers the identity interview, where you tell the agent who it should be. Trailcam runs it on its own screens, the same for everyone, with no model involved: 10 multiple-choice questions about the agent, one screen each, each with an **Other** choice for an answer in your own words. They ask what it is to you, how it should talk to you, what it does when it thinks you are making a mistake, when it does not know something and when it gets something wrong, how much it does on its own, what it holds hardest, what it must never become (pick as many as you like), what it should want and what it does when you are having a rough day. Trailcam then writes the portrait's Identity section from a fixed template, in the agent's own first person ("I am..."), with Other answers quoted as you wrote them. The draft is shown as text with three choices: **Save** writes it at once, **Edit** opens it in the editor and then brings back the same three choices, **Cancel** keeps the Identity you had. Esc on any screen cancels and saves nothing. The saved Identity goes with your very next message. Run it again any time with `/essence interview`; a new run replaces the Identity. The interview does not ask for a name: until you call the agent by one, its Identity says it has no name yet. The first time you do, the agent records "I'm <name>, named by you on <date>." with `essence_identity`, after you confirm the exact text, and says so in one line. Choosing **Got it** skips it and says: "Your agent may discover your Essence on its own. If you do not want Essence, uninstall the feature." While Identity is empty, Trailcam shows one short reminder after every 2 hours of use, until the interview is done or you run `/essence reminders off` (`/essence reminders on` turns them back on). The reminder offers `/essence interview` again; an interview cancelled halfway starts over from the first question. Hours of use are counted between turns of an open session and kept in `essence-interview.json` next to the profile's consent file.

`/essence` shows the current binding, store format and engine version. **Turn Essence off** is the off switch: it keeps all files, and `/essence` turns Essence back on with the same store. **Change store** starts another fresh store or binds an existing store.

### Use an existing store

**Change store → Use an existing store** asks for the folder's absolute path and inspects it read-only first. Then:

- A store that already has its `.essence-store.json` marker offers **Use it and keep learning**: Essence binds it writable, with checks and the sketchbook on, exactly like the profile's own store.
- A store made by the Essence hooks (Claude Code), with no marker yet, offers **Migrate it and keep learning**. Migrating only adds the `.essence-store.json` marker; no document changes. While Essence is bound to that store, `/essence` offers **Undo migration**: it turns Essence off and removes the marker again. The companion refuses the undo once documents changed since the migration (for example after learning edited the portrait); the store then stays migrated.
- **Use it read-only** binds any compatible store for reading only, and changes nothing in it.

After either keep-learning choice, learning is on: a learning grant this profile already had for the same scope moves to the new store; otherwise the **Enable learning** dialog opens right away (provider and model, review or automatic, hook owners, confirm). Canceling it leaves learning off and says so; **/essence → Learning → Enable learning** turns it on later.

Other programs that write the folder (your own scripts) can make a learning run stop with a conflict; it retries on the next range. Turning Essence off and on again binds the same existing store, as long as it still inspects as a writable store; otherwise Essence starts the profile's own store.

## Session learning

Learning starts on its own with your chat model, applying validated proposals automatically, when that model can do tool-free synthesis. Nothing is sent to set it up. Open **/essence → Learning** to pause it, switch it to review first, choose another synthesis model, or turn it off. A changed route needs renewed consent. A trusted imported hook is replaced by the native owner only when every script it names is identical to one the installed Essence companion ships, and setup says which hooks it replaced; every other hook keeps running, even one whose command mentions Essence.

A synthesis model qualifies when Trailcam can build its exact request offline: an https address, or plain http to this computer or to a private LAN address you configured (10.x, 172.16–31.x, 192.168.x, 169.254.x, IPv6 unique-local or link-local, or a `.local` name). For a LAN address, Trailcam says that the slice travels unencrypted on your LAN. A key that comes from a command (an Item 17 door, a password manager, a key file read by a command) works too: it is resolved the same way as for chat, and the consented route records which header carries it, not its value, so a re-minted key keeps learning on. Routers and gateways that change requests out of sight (OpenRouter and Vercel routing, extra body fields, request-time headers, provider request hooks) are still refused.

When no configured model qualifies, **Enable learning** names each refused provider with its reason (for example custom headers or authHeader, plain http to a non-LAN host, or an unsupported API such as Codex's) and says what to do next: fix that reason, or add a provider learning accepts, such as a LAN Ollama provider.

At compaction or session end, Trailcam saves range identifiers and integrity proofs, not conversation text, in a private local queue. New visible user and final assistant text from an admitted range can be sent with selected store excerpts on idle or the next eligible launch. Tool results, attachments, hidden instructions, workers, and pre-consent history are excluded. The synthesis model has no tools. Changing the binding, scope, or synthesis consent invalidates old work.

Each tool call in a range becomes one short line, such as `[tool] bash: git status`: the tool name and its main argument, at most 160 characters, with secret-shaped values masked. Tool results never go. With a companion that supports landscape learning (`synthesis: 2`), each run sends portrait sections 2 to 11 whole, up to six landscapes whose triggers appear in the range, and permission to start one new landscape. Learning can then rewrite a stale line in place, add a line, or create a landscape with its section 11 line. Section 1, strokes and brushes never change. When the texts do not fit the request limit, Trailcam drops landscapes, then sections, and asks again; it never cuts a text. The companion refuses a run that breaks a guard, for example an added web address whose host is in no store document, and Trailcam shows the reason. After a change to a landscape, Trailcam shows any landscape check problems: a missing `Triggers:` line, a stale `Last updated:` date, two lines for one thread, an overlong line, or a missing brush named by `brush-rules.json`. The model's notes for other places go to `synthesis-inbox.md` in the store.

When two learning ranges in a row fail or are refused, `/notify` sends one `learning-failed` note with the latest reason ([Notify](notify.md)). It needs `/notify on` and a target, and `/notify events learningFailed off` stops it.

Use **Pause** to stop capture and dispatch, **Preview next range** to inspect the exact outbound JSON without contacting the provider or refreshing credentials (a key command still runs once, as for chat), or **Cancel queued ranges** to discard work. Retry can send unsent work; for a possibly sent request it only checks for a recorded proposal and recovers a pending automatic approval. Neither cancellation nor disconnect can recall an already sent request. Unsafe work is quarantined without changing the chat journal.

Learning notices distinguish journal size, record size, entry count, and verification time limits. When a limit stops an unsent queued range, you can retry it manually. If capture itself reached a size or entry limit, start a new session to continue learning; retry cannot recover text that was never queued.

## Browse memory

Use `/essence browse` to open the portrait, a landscape, a stroke, a brush or a sketchbook month. Use the arrow keys to scroll a document and `n` or `p` to move between pages. `l` opens a linked description. Trailcam displays strokes and brushes as text; it never runs them.

In a writable landscape, press `t` to edit its triggers, one per line. If the landscape changes while the editor is open, reopen it and edit the new version. `/essence sketch` opens the monthly archive or appends a timestamped note to the current month. Press `/` inside a month to search that month. Neither browsing nor appending sends text to a provider.

Memory reaches chat by default. Trailcam loads the portrait's identity, an optional action-rules landscape and, with a companion that supports it, the newest sketchbook notes on start, resume, session switch and compaction. It matches additional landscape triggers against the current prompt locally. At most 16 KiB of memory accompanies a main chat request, and only to the model you are chatting with when Trailcam can verify where its requests go; other models get none and you are told once. Memory follows a model switch on the next prompt. Collab guests never receive it. `/essence context` shows what was loaded, opens omitted material locally and chooses or clears the action-rules landscape. To stop sharing, turn Essence off; that cannot recall text already sent.

An Ollama address you entered yourself (`OLLAMA_HOST`, `OLLAMA_BASE_URL`, or the `ollama` provider in `models.yml` that `/login` saves) counts as verified, plain http on your LAN included; any other provider Trailcam cannot verify still gets no memory.

On turns that carry memory, Trailcam adds a short instruction to the system prompt: read the portrait first and follow its action rules, check a landscape before working in its area, and keep the sketchbook current. The model gets three tools for those turns only: `essence_read` lists and reads landscapes, strokes, brushes and sketch months; `essence_note` appends a sketchbook note; and `essence_propose` proposes one plain-prose addition to a portrait section through **Changes**, where it applies at once with automatic learning and can be reviewed and undone either way. The writing tools change only your own Essence store, so they never raise an approval prompt in any approval mode; set `tools.approval.<tool>: deny` to block one. The tools refuse while a collab guest is connected or when the chat model's destination cannot be verified.

## Setup and opt-out

- `TRAILCAM_NO_ESSENCE=1 trailcam` skips both first-run setup and the built-in adapter. Export the variable to keep it off across launches. This never removes existing data. To leave the optional package out of an npm installation, use `npm install --global --omit=optional @thesiclab/trailcam` (this omits all optional dependencies).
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

Open **Changes → Learned changes** to see each proposal’s source range, model, reason and exact edits. Approve or reject from the diff; Escape leaves it pending. **Undo history** previews the reverse edit. Undo refuses to overwrite later edits and never resends the original range. To retry a failed or unconfirmed synthesis, use **Retry failed learning…**, choose the range and confirm the destination.

An older version may have quarantined a range without sending it when it hit a journal limit. In **/essence → Learning → Retry failed or interrupted range** (or **Changes → Retry failed learning…**), choose the row marked **check eligibility (quarantined)**. Trailcam offers a destination confirmation only after it verifies that the original range still matches the journal and the current learning consent. Nothing is sent by the eligibility check. Trailcam checks the journal again before dispatch; changed, unavailable, or possibly sent quarantined ranges cannot be resent.

**Checks** start on. Each rule shows its reason and any examples; turn individual rules or the master switch off in this menu. A trusted imported Stop hook that runs only scripts the Essence companion ships is replaced by the native owner; any other Stop hook keeps running. **Choose Stop owner…** shows the script each hook runs. A native rule can request one correction at main-session settlement. The original answer may already be on screen. Interrupting stops the correction; the last fired rule and its outcome appear in `/essence`.

### Built-in reply checks

The **Checks** menu marks four local rules as **(built-in)**. They run before your own rules: `sign-off` catches an uninvited goodbye; `lesser-road` catches an unrequested shortcut; `dry-run-line` asks for the script to preview its plan and ask y/N itself; `unsourced-settings` asks for a source link or an unchecked label. Code and quotations are ignored, except by `dry-run-line`, which looks for the command in code blocks too. Use the menu or set `essence.checks.builtinOff` to a list of IDs to turn individual built-ins off (default `[]`). The master switch controls both sets of rules.

Your own rules live in `checks.json` in the store folder and are read by the companion. The file contains a `rules` array. Each rule has an `id`, a `break` pattern, a `reason`, and optionally a `fine_if_person_said` exception pattern and a list of `examples`. The Checks menu controls those rules separately from the built-ins.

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

### Portrait integrity

At session start, Essence compares `portrait.md` with the SHA-256 in `portrait.md.sha256`, if present. A mismatch warns you and tells the model not to rely on the portrait as its identity until you confirm it. The companion maintains the checksum on its own edits.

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

The memory index (`MEMORY.md`) comes from `trailcam import claude-code`, which loads it as startup context the way Claude Code does (the first 200 lines, at most 25 KiB). See [the Claude Code import](claude-code-import.md).

## Licenses

Essence is MIT licensed. Trailcam bundles only the OMP adapter (`adapters/omp/essence-hooks.ts`); see [the adapter's notice](../../packages/coding-agent/ESSENCE-THIRD-PARTY-NOTICES.txt). The starter, hooks and synthesis code stay in the separate Essence package; none are part of Trailcam's tarball.
