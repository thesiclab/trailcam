# Let Trailcam improve something you can measure

`/improve` tries one change at a time toward a goal, measures each one and keeps only real gains. You approve one plan at the start. After that it works in the background until a limit, then reports.

## First run

Commit your work, then type in the main terminal:

```text
/improve make the parser tests faster
```

1. An agent works out how to measure the goal and tries the commands in a separate copy.
2. You see the plan: the measuring command, what must pass, which files may change, which stay as they are, how big a gain counts, and when it stops. Name a limit in the goal to change it, such as `/improve make the parser tests faster, at most 3 tries`.
3. Choose **Yes** to start or **No** to leave. Nothing is kept after a No.
4. Keep chatting. Each try adds one line, such as `Try 2: cached the grammar, 14% faster, kept`.
5. The report gives the score before and after, every try, the branch with the wins, and the command to measure it yourself.

`/improve stop` ends a run early. Wins that were already kept stay on the branch. One run at a time. Switching to another session or going back to an earlier message ends it too.

## What counts as a win

Trailcam decides, not the agent. It measures every change in a new copy that agents don't work in, after running the setup command there, and a change is kept only when:

- it touches only files the plan allows, and adds no links;
- the check passes; and
- the middle one of three measurements beats the last kept commit by the agreed percentage.

Anything else is discarded, including a tie, a timeout and a command that gives no number. If the unchanged code already varies as much as the gain you ask for, the run stops before any edit.

## What it leaves alone

It starts from your last commit, so uncommitted changes are not included, and your own checkout stays as it is. Wins go to a new local branch, `improve-<goal>`, one commit each. It never merges, pushes or schedules anything. The copies are removed at the end. If Trailcam is closed during a run, a copy can stay behind as a folder whose name starts with `improve-` in `~/.trailcam/wt`. Delete it when no run is going.

Ignored files such as `.env` are not in the copies. Each copy has its own branches and stashes. The commands and agents still run with your normal permissions: the copies are not a sandbox. The planning agent runs the commands once before you see the plan, for at most 10 minutes. Each try uses your model, so the limit is also your limit on cost.

For tuning an AI prompt against example cases, use `/ratchet` instead.

## When it doesn't start or finds nothing

| You see | What to do |
| --- | --- |
| `needs a Git repository` or `at least one commit` | Run it in a repository with a commit |
| `the check already fails before any change` | Fix the check first, or name another one in the goal |
| `the setup command failed` | Name the right install command in the goal |
| `does not work in a repository with submodules yet` | There is no way around this yet |
| `The plan was not usable` | Try again, or name the measuring command and the files in the goal |
| `the same code already varies by …` | Close other heavy work, or ask for a bigger gain |
| `Nothing was kept` | The report lists what was tried. Name a narrower goal or allow more tries |
