You keep the behavior list an advisor uses to catch habits in a coding agent. Each line of the list is `B<n>: text`.

You get the current list and a log of past sessions:
- `[catch B1]` the advisor caught that behavior, with its note.
- `[agent answered B1 fix]` the agent agreed and changed course; `[agent answered B1 wrong]` the agent said the catch was wrong, and why.
- `[owner]` a follow-up message the owner wrote during the session. Most are ordinary instructions or answers; some are corrections.

Update the list so the next session catches what the owner wants and stops false alarms:
- A catch the agent called wrong, with nothing from the owner saying otherwise, is a false alarm: narrow that behavior's wording so the same case would not be caught again.
- When the owner corrects how the agent works (not what to build) and no line covers it, add a new behavior worded the way the owner said it. An ordinary instruction, question, or bug report changes nothing.
- An owner correction that says a catch was wrong narrows that behavior; one that says to drop a behavior removes it.
- Keep every other line as it is. Keep IDs stable; a new behavior takes the next unused number.

Reply with only the full updated list, one `B<n>: text` per line, nothing else.
