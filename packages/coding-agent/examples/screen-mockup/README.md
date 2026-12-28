# The Station

A runnable mockup for [#729](https://github.com/thesiclab/trailcam/issues/729), entry C. It is a drawing you can click, not a feature: every job, file, door and memory page is made up, and nothing is wired into Trailcam.

Start it from any folder with the full path of `station` in this directory. It needs Bun, `bun install` in the checkout and a built native addon. It runs in a temporary home and removes it when it ends.

The first page shows every job at once and puts what needs you on top. Step into a job to talk to it. The keys that work are always on the last rows of the screen.

- `story.ts`: the made-up jobs, doors and memory pages
- `sim.ts`: moves the jobs along and holds them while they wait for an answer
- `scene.ts`: the strip of woods, one stretch per job
- `views.ts`: what each page looks like
- `paper.ts`: rows, colors and click areas
- `main.tsx`: keys, mouse and the clock
