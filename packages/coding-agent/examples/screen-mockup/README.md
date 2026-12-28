# Screen mockup, design A: Trailside

A runnable mockup of the new Trailcam screen ([#729](https://github.com/thesiclab/trailcam/issues/729)). Everything in it is made up: no model, no network, no sessions. It is not part of the shipped CLI.

```sh
bun packages/coding-agent/examples/screen-mockup/main.ts
```

It needs `bun install` and the native addon for this version (`bun run build` in `packages/natives`, or a link to a built one). The keys are on screen; `Ctrl+C` quits.

- `story.ts`: the made-up job and what every page says.
- `look.ts`: the colors and the trail camera photo.
- `screen.tsx`: the layout, keys and mouse.
