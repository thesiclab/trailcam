# Notice

This repository is a fork of [Oh My Pi](https://github.com/can1357/oh-my-pi) (`omp`), maintained by
[thesiclab](https://github.com/thesiclab). It is not affiliated with or endorsed by the Oh My Pi authors.
"Oh My Pi" and "omp" are names of the upstream project.

Oh My Pi is itself a fork of [Pi](https://github.com/badlogic/pi-mono) by Mario Zechner.

## Licenses

- The upstream code is under the MIT License. See [LICENSE](LICENSE). Copyright (c) 2025 Mario Zechner,
  (c) 2025-2026 Can Bölük, (c) 2026 Stencil Labs, Inc.
- Each package and crate keeps its own LICENSE file. Third-party notices stay where upstream put them:
   - [packages/coding-agent/THIRD-PARTY-NOTICES.txt](packages/coding-agent/THIRD-PARTY-NOTICES.txt)
   - [packages/natives/THIRD-PARTY-NOTICES.txt](packages/natives/THIRD-PARTY-NOTICES.txt)
   - [python/robomp/THIRD-PARTY-NOTICES.txt](python/robomp/THIRD-PARTY-NOTICES.txt)
   - [crates/shell/NOTICE](crates/shell/NOTICE)
   - [packages/coding-agent/src/markit/NOTICE](packages/coding-agent/src/markit/NOTICE)
- Trailcam bundles the [MIT Essence adapter](packages/coding-agent/ESSENCE-THIRD-PARTY-NOTICES.txt). The rest of [Essence](https://github.com/thesiclab/essence) is a separate package, also MIT licensed.
- [Trailcam's native notices](packages/natives/TRAILCAM-THIRD-PARTY-NOTICES.txt) cover the native addon this fork ships. The tarball includes them as `NATIVES-THIRD-PARTY-NOTICES.txt`, alongside the upstream CLI notices and `ESSENCE-THIRD-PARTY-NOTICES.txt`.

Trailcam does not ship Gemma or Gemini tokenizer data; Gemma/Gemini models are counted with o200k_base as an estimate.

## Rule for changes in this fork

Keep upstream notice files intact at their original paths. Maintain separate distribution notices for fork additions and for native dependencies this fork changes or removes.
