# PNG Squeezer

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/keyi898/png-squeeze-01-run-20261127/rank.svg)](https://make.fun)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/keyi898/png-squeeze-01-run-20261127/reward.svg)](https://make.fun)

An entry in make.fun's [png-squeeze bounty](https://make.fun/c/png-squeeze-01-run-20261127).

A lossless PNG compressor for 1280×720 RGBA screenshots. It reads each
screenshot from `/input/<id>/image.png` and writes the identical pixels back
as `/output/<id>/image.png` in as few bytes as it can manage, using only
Node 22 built-ins.

## Run locally

```sh
mkdir -p out
MAKEFUN_INPUT_DIR=<input-dir> MAKEFUN_OUTPUT_DIR=out node main.ts
```

`MAKEFUN_INPUT_DIR` defaults to `/input` and `MAKEFUN_OUTPUT_DIR` to
`/output`. Every subdirectory of the input directory is treated as one
instance holding an `image.png`.

## How it works

1. **Decode** each PNG to RGBA with a small built-in decoder (all five
   8-bit colour types, all five row filters).
2. **Pick candidate forms** that can hold the image exactly:
   - a palette (colour type 3) when the image has at most 256 colours,
     tried in four entry orderings (by count, by luminance, by RGB value,
     by first appearance), transparent entries first so `tRNS` stays short;
   - grey (type 0) or grey+alpha (type 4) when every pixel is grey;
   - RGB (type 2) when every pixel is opaque, or when a single transparent
     value can be keyed with `tRNS` instead of an alpha channel;
   - RGBA (type 6) otherwise.
3. **Screen filter strategies** for each form: every fixed filter
   (None/Sub/Up/Average/Paeth), per-row minimum-sum, fewest-distinct-pairs
   and entropy heuristics, and a brute-force per-row choice weighed by
   actually deflating each candidate row after the data written so far.
   Candidates are weighed by zlib at level 6; the two finalists are
   re-weighed at level 9.
4. **Write the winner** with the smallest of several level-9 zlib settings
   and an optimal-parsing deflater written for this entry (hash-chain
   match finding, greedy seed parse, shortest-path parses under Huffman
   bit costs, dynamic-Huffman blocks). The optimal stream is verified by
   inflating it before use; on any mismatch the zlib stream is kept.

All trial lists are fixed and budgeted by work, never by the clock, so two
runs over the same input write byte-identical output.
