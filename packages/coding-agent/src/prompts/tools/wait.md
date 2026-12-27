Wait only when you are blocked and have nothing else to do.
Blocks on background jobs/services you started, or on the answer to a question you sent this run{% if subagent %}, or on your parent's next message{% endif %}. With nothing to wait for, or when the agent you wait on is idle with nothing to wake it or is waiting on you, it returns at once.
- Never wait for another agent's progress or for messages nobody owes you. If the agent you wait on is waiting on you, answer it first.
- Result in while other jobs still run? Act on it before waiting again.
- `wait` also watches local jobs, including `cmd &`: never poll with `pgrep`, `kill -0` or `sleep`.
- An elapsed wait shows only new complete output lines: `<tail src="…" offset=N>` starts at source line N; `read` the source for skipped lines.
- External PID? Run `pidwait -p PID` once with a finite timeout. Remote state? Use its blocking watcher (e.g. `gh run watch`), else one bounded check in bash. Never ask the user to check back later.
{% if endTurn %}
- Nothing left but an expected result or reply? End your turn; its arrival wakes you. Need the result before you can answer? Use `wait`.
{% elif untilNews %}
- A wait on your own jobs/services returns only once one finishes or a message arrives.
- A wait for a reply returned with nothing new and nothing else is left? Call `wait` right away with no other tool call.
{% elif ladder %}
- A wait returned with nothing new and nothing else is left? Call `wait` right away with no other tool call: it then blocks up to {{longest}}, longer with a long-lived prompt cache.
{% else %}
- A wait returned with nothing new and nothing else is left? Call `wait` right away with no other tool call: it then blocks up to {{longest}} on your jobs/services.
{% endif %}
{% if externalHost %}Need a shell child's result before your final answer? `wait` now; it will not keep the run open.{% else %}Results and messages auto-deliver; quick unattended successes stay in `proc://`.{% endif %}
