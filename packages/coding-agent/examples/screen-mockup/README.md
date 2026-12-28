# Treeline

A runnable mockup of a Trailcam screen for [#729](https://github.com/thesiclab/trailcam/issues/729). It is a design to try, not a part of the CLI. All data is made up: it runs no command, no model and no request, and it uses a throwaway config folder that it removes on exit.

```sh
bun packages/coding-agent/examples/screen-mockup/treeline.tsx        # five jobs, starts at home
bun packages/coding-agent/examples/screen-mockup/treeline.tsx --one  # one job, opens it directly
```

The top of the screen is one wide trail-camera photo. At home every job is a stand of trees, one tree for each step. Inside a job every step stands on the trail by itself, and Changes, Item 17, Memory and Helpers use the same photo with their own things on it. When something needs you, the sasquatch turns to the camera.

Under the photo is a plain page: black in the dark theme, white in the light one, in the colors of thesiclab.ai. Home lists what needs you first, then what runs, then what rests. Amber means "needs you" and nothing else.

Inside a job, a window of 140 columns or more splits the page under the bar: the chat with what waits and the input on the left, every tool call as it happens on the right. Pick a step to see only its calls; go past the newest step to follow live again. F6 shows or hides the right side. In a narrower window a picked step opens in place of the chat.

One key press answers one job. The answer keys rest for 0.7 seconds after each press, and a new question takes no answer in its first 0.7 seconds. The keys are grey while they rest.

Every key is shown at the bottom of the screen. The mouse works on everything with a name.

| File           | What it holds                                        |
| -------------- | ---------------------------------------------------- |
| `job.ts`       | How a job plays, waits and takes an answer           |
| `story.ts`     | The made-up jobs and their tool calls                |
| `pages.ts`     | What stands on the photo in each place, and its page |
| `horizon.ts`   | The photo, in half-block pixels                      |
| `lab.ts`       | The colors under the photo                           |
| `screen.ts`    | The whole screen, painted from the model             |
| `treeline.tsx` | Keys, mouse, clock and start                         |
| `temp-home.ts` | The throwaway config folder                          |

It needs the native addon, like every source run of Trailcam. Test: `bun test packages/coding-agent/test/examples/screen-mockup.test.ts`.
