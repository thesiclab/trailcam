# Bundled data

## Snapcompact fallback font

`dejavu-sans-mono.ttf.zst` is DejaVu Sans Mono 2.37 (license:
`LICENSE.dejavu`) subset for `src/snapcompact.rs`, which uses it only when no
installed face covers a transcript (e.g. a fontless container). Regenerate
from the upstream release (`dejavu-fonts-ttf-2.37.tar.bz2`) with fontTools:

```sh
pyftsubset DejaVuSansMono.ttf --output-file=dejavu-sans-mono.ttf \
  --unicodes="U+0020-007E,U+00A0-024F,U+02B0-02FF,U+0370-03FF,U+0400-04FF,U+1E00-1EFF,U+2000-206F,U+2070-209F,U+20A0-20CF,U+2100-214F,U+2150-218F,U+2190-21FF,U+2200-22FF,U+2300-23FF,U+2400-243F,U+2500-259F,U+25A0-25FF,U+27C0-27FF,U+2900-297F,U+2980-29FF,U+2A00-2AFF,U+FFFD" \
  --no-hinting --layout-features='' --drop-tables+=GSUB,GPOS,GDEF,kern,FFTM,DSIG,gasp \
  --name-IDs=0,1,2,3,4,5,6 --notdef-outline
zstd -19 dejavu-sans-mono.ttf   # 121 KB → 66 KB
```

## utok vocabulary data

`ctok_v3.bin.zst` and `ctok_v4_7.bin.zst` are **generated** — do not
hand-edit. They are compacted from the measured vocabulary files of
[sanderland/ctok](https://github.com/sanderland/ctok) v1.0.0 (revision
`df3b59b5e645289a5eadc8e24036b99d39c333c4`), MIT licensed — see
`LICENSE.ctok`. The vocabulary data is Sander Land's measurement work
("On the biology of Claude's tokenizer",
<https://tokencontributions.substack.com/p/on-the-biology-of-claudes-tokenizer>);
the Rust implementation in `../src/utok/claude/` is this repository's own.

Upstream ships every piece with a `count_tokens` witness probe; compaction
drops that metadata, parses the public `⟨bow⟩the⟨eow⟩` key notation into the
compact C0 marker alphabet (single bytes `0x01`–`0x05`; safe because `nfc`
strips C0 controls from input), adds the glued contraction spellings, and
front-codes the sorted piece list into the version-2 binary format produced
by `../tools/gen-ctok-vocab.ts` (~4.7 MB of upstream JSON →
~254 KB front-coded → ~106 KB after zstd -19).

Regenerate the front-coded binaries, then compress them here:

```sh
cd ../tools
bun gen-ctok-vocab.ts   # fetch upstream, emit raw bins into cache/
bun pack-ctok.ts        # zstd -19 into ../data/
```

If the upstream pin moves, also regenerate
`../src/utok/claude/testdata/fixtures.json` against the same ctok release
(see the fixture doc in `../src/utok/claude/mod.rs`).

Trailcam does not ship Gemma or Gemini tokenizer data; Gemma/Gemini models are counted with o200k_base as an estimate.

The remaining `*.bin.zst` files here are the UTOK1 BPE rank tables packed by
the per-family scripts in `../tools/` (container format and per-family
split specs: `families.json` in this directory).

`qwen2.bin.zst`, `minimax.bin.zst` and `llama4.bin.zst` are packed by
`../tools/pack-hf.ts` from Apache-2.0 tokenizer releases pinned there
(notices: `packages/natives/TRAILCAM-THIRD-PARTY-NOTICES.txt`). Qwen2.5-7B-Instruct
covers Qwen 2 through 3.0 and every Xiaomi MiMo release, which publish the
same vocabulary, merges, NFC normalizer and pre-tokenizer; it splits with the
cl100k_base pattern at single-codepoint `\p{N}`. MiniMax-M1-80k covers every
MiniMax text model: Text-01 through M3.1-Flash publish the same vocabulary,
merges, NFC normalizer and pre-tokenizer. Muse Glimmer 30B covers Llama 4
and the Muse line: Llama 4 Scout/Maverick and Muse Spark Open publish the
same vocabulary, merges and pre-tokenizer under licenses that require product
attribution. Both split with the o200k_base pattern. Regenerate the fixtures
from the same files:

```sh
cd ..
bun tools/pack-hf.ts                                # fetches missing sources into tools/cache/
uv run --with tokenizers tools/gen-hf-fixtures.py   # fixtures/{qwen2,minimax,llama4}.json
```

The hosted models count with these vocabularies. On 2026-11-29, 17 texts
(code, JSON, eight scripts, emoji, decomposed accents, whitespace runs) were
sent through OpenRouter, one user message each, next to the anchor `a`. Each
text's change in `usage.prompt_tokens` from the anchor equaled its local
count change on Muse Spark 1.1, 1.3 and 1.3 Contributor, Muse Wonder and Muse
Ember (route `meta`), MiniMax M3.1 Flash (`fireworks`) and MiniMax M3
(`deepinfra/fp8`), and against Qwen 2 on MiMo V2.6 Pro and Flash (route
`xiaomi/fp8`). The o200k fallback they used before missed 8 of the 17 Muse
deltas, 11 of the 17 MiniMax deltas and 12 of the 17 MiMo deltas. The same
texts matched the existing `deepseek3` table exactly on DeepSeek V4.1 Flash
(`deepseek`), V4.1 Flash 1017 and V4 Pro (`deepinfra/fp8`); the V4.x
releases publish the V4 vocabulary unchanged. These texts are in the
fixtures.

`jev_base.bin.zst` and `jev_whole.bin.zst` are **measured**, not downloaded:
TypeSafe publishes no tokenizer for Jev, so both sets were recovered from
the live System One API's `usage.input_tokens` (jev-1.13.0, 2026-09-23,
~639k probes). `jev_whole` holds the whole-word entries (a piece that
equals one costs 1); `jev_base` holds the base tokens the merge loop may
form. Both are o200k subsets stored at their o200k ranks, with every other
slot empty. Membership came from difference probes inside non-merging
padding (e.g. `cost("世" + x + "世") - 2`), byte fragments were fitted
against per-character probes, and pieces padding cannot isolate (space
runs, newline-final punctuation, rare fragments) were settled with probes
built to flip on each one. The result reproduces all 638,573 recorded
counts (`fixtures/jev.json` pins 400 live counts). Regenerate the
blobs from the measured sets with:

```sh
cd ../tools
bun pack-jev.ts   # cache/jev-1.13.vocab.json + cache/o200k_base.tiktoken → ../data/jev_*.bin.zst
```
