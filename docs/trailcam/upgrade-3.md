# Upgrading from Trailcam 2.x

Trailcam 3.0.0 keeps hooks in [`hooks.yml`](hooks.md) and reads nothing from Claude Code's folder. The first start of 3.x moves a 2.x setup, once, and says what no longer works. It asks nothing, so it also works with `-p`. `trailcam upgrade-2x` shows everything it did.

```sh
trailcam upgrade-2x                 # show again what moved and what did not
trailcam upgrade-2x --undo          # put everything back, after a y/N
trailcam upgrade-2x --again         # upgrade again after an undo
trailcam upgrade-2x --dismiss       # stop listing what did not move
trailcam upgrade-2x --dismiss 3,5   # stop listing only items 3 and 5
trailcam upgrade-2x --move-essence  # move the Essence store out of Claude Code's folder, after a y/N
```

Every file it may change is saved first, in `upgrade-3.0` in the agent folder (`~/.trailcam/agent` for the default profile). If a step fails, everything is put back, Trailcam starts as usual, and the next start tries again. A `hooks.yml` with a mistake is left as it is: fix the line in the notice first.

## What moves

| 2.x                                                             | 3.0.0                                                                                                      |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Your Claude Code import                                         | Copies, as [the import](claude-code-import.md) makes them now. What you already have in Trailcam wins      |
| `.ts` and `.js` files in `hooks/pre` and `hooks/post`           | Entries in `hooks.yml`. The files stay where they are                                                      |
| `~/.trailcam/essence-hooks.json`                                | Entries in `hooks.yml`                                                                                     |
| Hooks that Trailcam has itself                                  | A copy in `hooks-archive`                                                                                  |
| `guards.configProtection`                                       | `config-guard` in `hooks.yml`                                                                              |
| `repo-delete.json` and switched-off guards in the Essence store | `repo-delete-guard` and `spawn-guard` in `hooks.yml`                                                       |
| Owners in the old ticket script's `ticket-guard.json`           | `repos` of `ticket-guard`                                                                                  |

A hook stays approved only if it was approved in 2.x and neither it nor its scripts changed since. Trailcam asks about the others, and about the moved settings of its own hooks, in the [approval popup](hooks.md#approval). **Look at copied scripts before you approve them:** a script can need files that were not found.

## What does not move

The first start names these with the reason: every lost `deny` and `ask` rule, and up to five others. Each later start says how many are left. An item goes away when you fix or remove its file or entry. `--dismiss` stops the list, also for items that stay, such as lost rules. With numbers from `trailcam upgrade-2x` it drops only those items. The others keep their numbers. What 2.x did not use either is only in `trailcam upgrade-2x`.

- Hooks in a repository's old folders. Trailcam never changes a repository.
- Hooks in plugins. The plugin needs an update from its author.
- What an import did for one project only: its hooks, model, approvals, restricted folders, agents and tool servers. Lost `deny` and `ask` rules are listed apart, because they no longer protect you.
- Other checks in an old ticket script. Only the pull request part is built in.

If you upgraded with 3.0.0 or 3.0.1, a skipped skill, command or agent goes away when you remove it from Claude Code's folder, or when Trailcam has its own with that name. Some other items only go away with `--dismiss`, also after you fix them: tool servers, tool approvals, what an import did for one project, and an old ticket script with two copies, for example.

## The Essence store

A store inside Claude Code's folder stays there until you run `trailcam upgrade-2x --move-essence`. It copies the store to `~/.trailcam-essence/<profile>/essence-store`, compares every file, switches to the copy and renames the old folder to `essence-moved-<date>`. A script that still uses the old folder then fails instead of writing to an old copy. A store that is already in the new place is renamed and kept; the two are never merged. Learning ranges that still wait are cancelled, and the question says how many.

## Undo

`--undo` puts the saved files back, removes the copies, takes back the approvals the upgrade gave, and uses the old Essence store again. It first lists the files you changed after the upgrade. Your versions are kept beside the backup, and a newer Essence store is renamed and kept. An approval that was replaced is asked for again.

After an undo, Trailcam 3 loads none of the 2.x hooks, skills and instructions, and each start says so. It never upgrades again by itself: run `trailcam upgrade-2x --again`. If the undo was done with 3.0.0 or 3.0.1, Trailcam asks again about the hooks that came from Claude Code.
