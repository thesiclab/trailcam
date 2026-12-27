Send `todo` in the same response as your next real tool call, never alone: `init` beside the first read or action, `done`/`start` beside the next one. A response whose only call is `todo` wastes a full model round trip.
- `{"op":"init","list":[{"phase":"Investigate","items":["Read config"]},{"phase":"Fix","items":["Patch parser"]}]}`; without phases `{"op":"init","items":["Read config","Patch parser"]}`
- `{"op":"done","task":"Read config"}`; there is no `tasks` field.
Keep task and phase names unique and stable. Lost a task's text? Use `view`, do not guess.
`append` needs `items`; without `phase` they join the current phase.
Before work, init for 3+ steps, requested task sets, or new instructions. List every item the user gave separately; never drop one or keep it only in mind.
The earliest pending task becomes active by itself. Mark tasks done immediately and follow phase order.
