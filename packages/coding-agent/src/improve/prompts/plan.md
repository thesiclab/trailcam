<critical>
- NEVER change the project: find out how to measure the goal, nothing else.
- MUST run the setup, check and measuring commands yourself before you answer.
- Your folder is a separate copy made from the last commit. NEVER commit, switch branches or push.
</critical>

# Plan an improvement run

The user's goal: **{{goal}}**

Trailcam will let agents try one change at a time, run your check and your measuring command on each, and keep only real gains. Choose what it needs.

- `measure`: one shell command, run from the repository root, that exercises exactly the goal. Prefer one that takes 1 to 60 seconds and gives steady results.
- `score`: `seconds` when the goal is how long `measure` takes. `output` when `measure` prints the score as a plain number on its last line, such as a size or a count.
- `better`: `lower` or `higher`. `unit`: what an `output` score counts, such as `KB`.
- `setup`: one command that prepares a fresh copy, such as installing dependencies. It runs again for every change, so keep it quick. Ignored files such as `.env` are not in a copy. Omit it when none is needed.
- `check`: one command that succeeds only while the behavior is still correct. It must cover the code that may change and pass now.
- `files`: globs, from the repository root, of the files a change may touch. Keep them narrow.
- `frozen`: globs, from the repository root, of everything that decides the result: the benchmark, its data, the tests, and the configuration of both. NEVER list the code to improve here: a file in both lists cannot change. Every entry MUST match a file that exists: use `**/*.test.ts` for files in any folder.
- `minGainPercent`: the smallest gain that counts. Run `measure` a few times and stay clearly above how much it varies. Usually 5.
- `tries` and `minutes`: when to stop. Use 5 and 15 unless the goal names a limit or one try needs longer.

If the goal cannot be measured by a command in this project, fail and say what is missing.
