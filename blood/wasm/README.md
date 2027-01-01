# Browser module

The WebAssembly module of the TermSplit VT engine. The TypeScript package
`@termsplit/terminal` loads it. The module exports one terminal type, a group
of terminals that share one call, and a key encoder.

## Files

- `facade.blood`: the exported `tsvt_*` functions and their checks.
- `browser.blood`: one terminal with its events, titles, bells and replies.
- `images.blood`: images (Kitty graphics and Sixel), their pixels and animations.
- `group.blood`, `pack.blood`: packing of cells and rows for
  many terminals in one call.
- `view.blood`, `tiles.blood`: the rows of one terminal as cells for the WebGPU
  renderer, and the glyph tiles that they refer to. The page draws a tile when
  the module asks for it.
- `surface.blood`: the same cells for any number of terminals in one buffer, for
  one canvas with all of them.
- `js/termsplit_vt_wasm.js` and `js/termsplit_vt_wasm.d.ts`: the JavaScript
  glue and its types. `build.sh` copies them next to the module.

## Toolchain

- Blood 0.0.28, pinned in `../workspace.blood`. Run `blood` inside this
  folder or in `blood/`; the workspace pin selects the version.
- clang 22 and wasm-ld 22 from LLVM 22: set `BLOOD_CC` and `BLOOD_WASM_LD`.
- Binaryen 132 `wasm-opt`: set `WASM_OPT`. Without it, `build.sh` looks for
  `node_modules/.bin/wasm-opt` in `packages/terminal` and in the repository,
  then on the `PATH`.
- `build.sh` checks all of these before it builds, and names the tool and the
  version that are missing or different.

## Build

```bash
(cd blood && blood pkg fetch) # once
blood/wasm/build.sh OUTPUT_DIR
```

The output is `termsplit_vt_wasm_bg.wasm`, `termsplit_vt_wasm.js` and
`termsplit_vt_wasm.d.ts`. On one machine the same sources give
the same bytes in any folder. On another one the module can be a few bytes
longer or shorter.

In `packages/terminal`:

- `pnpm build:wasm` writes the three files to `lib/generated`.
- `pnpm verify:wasm` builds into a temporary folder and compares the result
  with `lib/generated`. It names the missing program or version when a tool
  is absent.

## Tests

```bash
cd blood
BLOOD_NO_VERDICT_CACHE=1 blood test wasm --all-reaching
```

Run from `blood/`, where the target name `wasm` is a package of the
workspace. `BLOOD_NO_VERDICT_CACHE=1` makes every test run: without it a
repeat run reports the tests as cached and runs none. Run `blood check` in
`blood/` first.
