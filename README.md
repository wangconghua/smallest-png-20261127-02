[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/wangconghua/smallest-png-20261127-02/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/wangconghua/smallest-png-20261127-02/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# Squeeze screenshots into the smallest PNG — entry

A lossless PNG re-encoder for 1280x720 screenshots, written in pure Node.js
(standard library only, no dependencies, no network).

`main.ts` reads each `/input/<id>/image.png`, decodes it to RGBA, and writes
`/output/<id>/image.png` losslessly in as few bytes as it can:

- colour-type reduction: palette (by count and by luminance) when the image
  has at most 256 colours, grey / grey+alpha when every pixel is grey, RGB
  when opaque, RGBA otherwise, plus a tRNS-key form when the image has a
  single fully transparent colour;
- per-row filter choice over all five PNG filters plus minimum-sum,
  fewest-distinct-pairs and brute-force (per-row zlib trial) heuristics,
  screened by zlib level 6;
- a custom zopfli-style deflate: hash-chain LZ77 (1024-entry chains, walk
  stops at a 80-byte match), two-pass optimal-parse dynamic programming with
  a second Huffman-cost re-estimate, near-distance (<=512) match candidates,
  block splitting every 131,072 input bytes, and length-limited dynamic
  Huffman codes; the output is compared against zlib level 9 on the
  same filtered stream and the smaller is kept;
- the output is decoded back and checked pixel-for-pixel before it is
  written; any failure falls back to the zlib level 9 stream.

Deterministic: fixed work per image, no clock, no randomness, no I/O outside
/input, /output and /tmp. All tuning constants are hard-coded; the entry
reads no environment variable except the harness-provided
MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR.

Measured on the kit practice set (two runs, Node v24.22.1, this VM):

  total score 721,862 / 1,000,000 (house fixed-paeth baseline: 420,399;
  scale reference: ~770,000; oxipng -o max -Z: ~800,000)
  wall time 45 s per run (60 s limit), 8/8 instances answered
  output sizes (bytes): i001 12,383; i002 50,978; i003 100,357; i004 100,013;
  i005 16,552; i006 172,805; i007 60,890; i008 24,025 (total 538,003)
  md5 identical across both runs (see entry report for the full list)

Local test on the kit practice set (from the entry directory):

  mkdir -p /tmp/pngwork/out1
  MAKEFUN_INPUT_DIR=<kit>/practice/input MAKEFUN_OUTPUT_DIR=/tmp/pngwork/out1 node main.ts

then score with the kit scorer:

  cd <kit>/program/scorer
  MAKEFUN_OUTPUT_DIR=/tmp/pngwork/out1 MAKEFUN_REFERENCE_DIR=<kit>/practice/reference \
    MAKEFUN_SCORES_DIR=/tmp/pngwork/scores1 node score.ts

MIT licence, see LICENSE.
