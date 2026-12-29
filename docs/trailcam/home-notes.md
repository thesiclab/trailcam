# Deviations

- `--link` symlinks asset files only, not the entire OMP directory. Linking mutable config or state would let normal Trailcam writes modify `~/.omp`; these files are copied instead. External symlinks are skipped rather than traversed so a copy cannot import unrelated files from outside the OMP home.
- The fork retains the legacy upstream build/installer infrastructure. The source and bundled CLI expose the `trailcam` command. Publishing the public `trailcam` npm package and validating its registry install were not possible in this offline checkout; self-update uses the specified manual command instead.
