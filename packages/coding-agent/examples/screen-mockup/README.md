# Singletrack

A mockup of a new Trailcam screen ([#729](https://github.com/thesiclab/trailcam/issues/729)). Everything it shows is made up: no model, no network, no real sessions. It is not part of the shipped CLI.

Start it from any folder:

```sh
packages/coding-agent/examples/screen-mockup/start
```

`--light` or `--dark` picks the theme; without either it follows the terminal. The keys are on the bottom row, and all of them are on the **Keys** page.

| File        | What it holds                                                  |
| ----------- | -------------------------------------------------------------- |
| `story.ts`  | The sample job: steps, files, the question and the approval    |
| `pages.ts`  | Changes, Item 17, Memory, Helpers and Keys                     |
| `lines.ts`  | The one building block: a line that opens in place             |
| `screen.ts` | What is open, picked and scrolled, and how the screen is drawn |
| `app.tsx`   | The surface, the keys and the mouse                            |
| `main.ts`   | Runs it in this terminal                                       |

The mockup needs `bun install` and the native addon, like any source checkout.
