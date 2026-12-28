# Treeline

A runnable mockup of a Trailcam screen for [#729](https://github.com/thesiclab/trailcam/issues/729). It is a design to try, not a part of the CLI. All data is made up: it runs no command, no model and no request, and it uses a throwaway config folder that it removes on exit.

```sh
bun packages/coding-agent/examples/screen-mockup/treeline.tsx
```

The top of the screen is one wide trail-camera photo. Every step of the job stands on it as a tree or a building, and the sasquatch stands by the step in progress. When something needs you, she turns to the camera. Changes, Item 17, Memory and Helpers use the same photo with their own things on it. Below it is the clearing: the conversation, or the page of the thing you picked.

Every key is shown at the bottom of the screen. The mouse works on everything with a name.

| File           | What it holds                                        |
| -------------- | ---------------------------------------------------- |
| `story.ts`     | The scripted job, its waits and its answers          |
| `pages.ts`     | What stands on the photo in each place, and its page |
| `horizon.ts`   | The photo, in half-block pixels                      |
| `screen.ts`    | The whole screen, painted from the model             |
| `treeline.tsx` | Keys, mouse, clock and start                         |
| `temp-home.ts` | The throwaway config folder                          |

It needs the native addon, like every source run of Trailcam. Test: `bun test packages/coding-agent/test/examples/screen-mockup.test.ts`.
