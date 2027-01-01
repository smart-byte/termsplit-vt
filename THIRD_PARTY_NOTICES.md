# Third-party notices

TermSplit VT for Blood is released under the MIT License (see [LICENSE](LICENSE)). It adapts and
includes the following third-party material. Each license text is in [licenses/](blood/licenses/). The
paths below are those of the source repository,
[smart-byte/termsplit-vt](https://github.com/smart-byte/termsplit-vt); its `blood/provenance.json`
lists for each file the files of others that it follows.

## Ghostty (MIT)

The engine began as a port of the terminal core of [ghostty-org/ghostty](https://github.com/ghostty-org/ghostty).
Behavior, code and tables are still adapted from it: parser and dispatch rules, character sets, color and X11 name
parsing, key and mouse encoding, selection, rewrapping, Kitty graphics and keyboard protocols, OSC handling, DCS and
XTGETTCAP capability tables, Unicode properties, and the Glyph Protocol.

- Copyright (c) 2024 Mitchell Hashimoto, Ghostty contributors
- License text: [licenses/Ghostty-MIT.txt](blood/licenses/Ghostty-MIT.txt)

## Ghostty tests (MIT)

The test files of `blood/conformance/` are translations of the unit tests of Ghostty's `src/terminal` and
`src/input` (revision 44d45fd828674ec65077366c9aa725a7e4741c71). Each test keeps the name and the expectations of
its Ghostty test where the engine agrees; the rows of `coverage.tsv` name the Ghostty file and test of each one.
Some tests of `blood/tsvt/` repeat cases of Ghostty's tests too.

Ghostty checked the bytes that its drag and drop tests expect (`src/terminal/kitty/dnd_test.zig`) against Kitty's
`kitty_tests/dnd.py` (GPL-3.0), and names that file as the source of most of its drag source cases. Ghostty
publishes its tests under the MIT License. Ours are translated from Ghostty's file, not from Kitty's.

- Copyright (c) 2024 Mitchell Hashimoto, Ghostty contributors
- License text: [licenses/Ghostty-MIT.txt](blood/licenses/Ghostty-MIT.txt)

## foot (MIT)

Ghostty's key tables are based on `keymap.h` and `kitty-keymap.h` of [foot](https://codeberg.org/dnkl/foot).
The key encoder in `blood/tsvt/input.blood` follows those tables of Ghostty.

- Copyright (c) 2019 Daniel Eklöf
- License text: [licenses/foot-MIT.txt](blood/licenses/foot-MIT.txt)

## Unicode Character Database, Unicode 18.0.0 (Unicode License v3)

`blood/tsvt/unicode_tables.blood` is generated from the Unicode Character Database files
`DerivedGeneralCategory`, `DerivedEastAsianWidth`, `GraphemeBreakProperty`, `DerivedCoreProperties`,
`emoji-data` and `emoji-variation-sequences`, by `scripts/gen-vt-unicode-tables.mjs`. The files are the
Unicode 18.0.0 data at https://www.unicode.org/Public/18.0.0/ucd/.

- Copyright (c) 1991-2026 Unicode, Inc.
- License text: [licenses/Unicode-License-v3.txt](blood/licenses/Unicode-License-v3.txt)

## uucode (MIT)

The rules that derive the width and grapheme-break classes from the Unicode data, and those that decide
where a grapheme cluster ends, follow [uucode](https://github.com/jacobsandlund/uucode) 0.2.0 and
Ghostty's `uucode_config.zig`.

- Copyright (c) 2026 Jacob Sandlund
- License text: [licenses/uucode-MIT.txt](blood/licenses/uucode-MIT.txt)

## X11 color names (X11 license)

The 782 color names and their RGB values in `blood/tsvt/color.blood` come from the `rgb.txt` table of
X.Org's `app/rgb`.

- Copyright 1985, 1989, 1998 The Open Group
- Copyright (c) 1994, 2008, Oracle and/or its affiliates.
- License text: [licenses/X11-rgb.txt](blood/licenses/X11-rgb.txt)

## Blood (MIT)

The C library (`blood/capi`) and the browser module (`blood/wasm`) contain compiled code of the standard
library of [Blood](https://github.com/anomalyco/blood) 0.0.28: its runtime, containers, functions for bytes,
text, hashes and numbers, and the inflate decoder, which reads the PNG and zlib data of Kitty graphics.

- Copyright (c) 2026 Anomaly
- License text: [licenses/Blood-MIT.txt](blood/licenses/Blood-MIT.txt)

## libdeflate (MIT) and Zstandard (BSD) in the Blood standard library

Blood's standard library also has an encoder for deflate, re-implemented from libdeflate's
`deflate_compress.c` (MIT) and from Zstandard's optimal parser (BSD). The engine calls only the decoder, so its
builds do not contain the encoder. These notices are for the source of the standard library and for programs
that use the encoder.

- libdeflate: Copyright 2016 Eric Biggers, Copyright 2024 Google LLC;
  [licenses/libdeflate-MIT.txt](blood/licenses/libdeflate-MIT.txt)
- Zstandard: Copyright (c) Meta Platforms, Inc. and affiliates;
  [licenses/Zstandard-BSD.txt](blood/licenses/Zstandard-BSD.txt)

## Kitty graphics protocol: diacritics (data)

The table of row and column diacritics in `blood/tsvt/images.blood` is the list of 297 combining
characters that the Kitty graphics protocol defines for Unicode placeholders. The list is copied as
data, which carries no license of its own. No code of Kitty is copied. Ghostty's
`src/terminal/kitty/graphics_unicode.zig` holds the same list under the MIT License (see the Ghostty
section above).

- Source of the protocol: <https://sw.kovidgoyal.net/kitty/graphics-protocol/>

## Startup objects in the shared libraries for Linux

The toolchain links small startup objects into every shared library for Linux: `crtbeginS.o` and `crtendS.o` of
GCC, under the GPL-3.0 with the [GCC Runtime Library Exception](https://www.gnu.org/licenses/gcc-exception-3.1.html),
and `crti.o` and `crtn.o` of the C library (glibc: LGPL-2.1 with an exception for linking; musl: MIT). They put no
conditions on the library or on programs that use it.

- License text of musl: [licenses/musl-COPYRIGHT.txt](blood/licenses/musl-COPYRIGHT.txt)

## coder/ghostty-web (MIT)

`packages/terminal` is derived from [coder/ghostty-web](https://github.com/coder/ghostty-web) v0.4.0 (commit
9e4e126d89ac3537d2b2ebec075849851566de9f). [packages/terminal/NOTICE](packages/terminal/NOTICE) holds the
notices of the npm package. Two of its files that are not from there are adapted from Ghostty (MIT, see above):
`lib/sprite-glyphs.ts` from `src/font/sprite/draw`, and `lib/font-metrics.ts` from `src/font/Metrics.zig`.

- Copyright (c) 2025 Coder
- License text: [packages/terminal/LICENSE](packages/terminal/LICENSE)

## Files under other licenses

These files are not under the MIT License of this repository:

| Path | License | What it is |
| --- | --- | --- |
| `examples/doom-linux/patches/` | [GPL-2.0](examples/doom-linux/licenses/GPL-2.0.txt) | Patches to the Linux kernel |
| `examples/doom-pty/doom.c`, `examples/doom-pty/test/doom-test.c` | [GPL-2.0-or-later](examples/doom-linux/licenses/GPL-2.0.txt) | Platform layer for doomgeneric, and the test that includes it |
| `examples/doom-web/doom/doomgeneric_web.c` | [GPL-2.0-or-later](examples/doom-linux/licenses/GPL-2.0.txt) | Platform layer for doomgeneric in the browser |
| `examples/doom-linux/toolchain/wasm-cc` | [MIT](examples/doom-linux/licenses/linux-wasm-MIT.txt), Copyright (c) 2026 The linux-wasm authors | Compiler driver, copied from [linux-wasm/distro](https://github.com/linux-wasm/distro) |
| `examples/doom-web/fonts/Geist-latin-variable.woff2` | [SIL Open Font License 1.1](examples/doom-web/fonts/LICENSE-Geist.txt), Copyright 2024 The Geist Project Authors | The [Geist](https://github.com/vercel/geist-font) font 1.800, Latin subset, from the npm package `@fontsource-variable/geist` 5.2.9 |
| `docs/64000-terminals.png`, `examples/doom-web/scene.png` | [BSD-3-Clause](examples/doom-linux/licenses/Freedoom-COPYING.txt) for the game art, Copyright (c) 2001-2024 Contributors to the Freedoom project | Picture of the demo, which plays Freedoom |

The Doom examples also download and build parts that are not stored in this repository: the Linux kernel, musl,
BusyBox, doomgeneric, and the game data of Freedoom.
[examples/doom-linux/LICENSES.md](examples/doom-linux/LICENSES.md) names their licenses, versions and addresses.

DOOM is a registered trademark of id Software LLC. This project has no connection with id Software.
