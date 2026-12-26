# Contributing to @termsplit/terminal

Thanks for contributing! `@termsplit/terminal` is a fork of
[`coder/ghostty-web`](https://github.com/coder/ghostty-web). It has a WebGPU
renderer, a Canvas 2D renderer and the pluggable `IStateSource` seam, and its
VT engine is TermSplit VT, written in Blood and compiled to WebAssembly.

## Development setup

Requirements: Node.js 22.12 or later and pnpm 10.28.2. Building the module
(`build:wasm`, `build:all`, `verify:wasm`) also needs the Blood compiler in the
version that `blood/workspace.blood` pins (run `blood --version` inside `blood/`
to check it), `clang` and `wasm-ld` of LLVM 22, and Binaryen, which comes with the
dev dependencies.

Run the commands in `packages/terminal`:

```sh
export BLOOD_CC=/path/to/llvm-22/bin/clang BLOOD_WASM_LD=/path/to/llvm-22/bin/wasm-ld
(cd ../../blood && blood pkg fetch) # once
pnpm install
pnpm build:wasm    # WebAssembly module, which all others need
pnpm test          # Vitest (happy-dom)
pnpm typecheck     # tsc --noEmit
pnpm build:all     # the module again, library, strict .d.ts/.d.cts
pnpm verify:wasm   # rebuilds the module and compares it byte for byte
pnpm test:package  # packs the package, or takes the tarball that it gets, and checks it as a consumer
```

`build:wasm` runs `blood/wasm/build.sh`. The script finds `blood` on `PATH` and
`wasm-opt` through `WASM_OPT` (default: the Binaryen dev dependency). It does not
look for `clang` and `wasm-ld`: set `BLOOD_CC` and `BLOOD_WASM_LD` on every system.
With Homebrew they are `/opt/homebrew/opt/llvm@22/bin/clang` and
`/opt/homebrew/opt/lld@22/bin/wasm-ld`.

The module that the build writes to `lib/generated` is not part of the repository.
Run `build:wasm` once before `typecheck`, `test` or `build:all`, and again after
each change to the Blood sources. Without it, `lib/vt-engine.ts` does not compile.

## Architecture rules

- **Keep `@termsplit/terminal` (`.`) and `@termsplit/terminal/frames` (`./frames`)
  completely free of WebAssembly imports.** Only `@termsplit/terminal/wasm` (`./wasm`)
  may import `lib/vt-engine.ts` or `lib/generated/termsplit_vt_wasm*`.
- **Keep published `.d.ts`/`.d.cts` files free of ambient `@webgpu/types` and
  internal WebAssembly bindings.** Public WebGPU types and config live in
  `lib/webgpu-config.ts`, and the module's handles stay private inside `lib/vt-engine.ts`.
- **Strict console policy in tests:** unexpected `console.error` and
  `console.warn` fail tests (`__tests__/strict-console.ts`). Declare intentional
  negative-path logs with `expectConsoleError(...)` or `expectConsoleWarning(...)`.
- **Samples in the documents are tests.** Every TypeScript block in `README.md`
  and `docs/` is type-checked and run by the test suite.

## Building the WebAssembly module

The module is built from `blood/wasm` on top of the engine in `blood/tsvt`:

```sh
pnpm build:wasm
pnpm verify:wasm
```

`verify:wasm` rebuilds the module in a temporary folder and compares the result with
`lib/generated`. `test:package` checks the packed module for debug names and
producer metadata.

## Provenance

The renderer and the frame protocol were seeded from `coder/ghostty-web` `v0.4.0`
(`9e4e126d89ac3537d2b2ebec075849851566de9f`). The VT engine's numeric key, color and attribute
values follow libghostty-vt. See [`LICENSE`](./LICENSE) and [`NOTICE`](./NOTICE).
