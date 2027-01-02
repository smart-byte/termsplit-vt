# Contributing

Thank you for reading the code. This repository holds the terminal engine in Blood (`blood/`), its C
library, its browser module and the npm package that uses it (`packages/terminal`), and the
examples.

[AGENTS.md](AGENTS.md) has the rules for changes, tests, comments and commits, and says what a release
promises to its users. It is written for coding agents, but its rules hold for everybody.

## Tools

- Blood 0.0.28, the compiler that `blood/workspace.blood` pins. Install the release archive for your
  machine from the [Blood releases](https://github.com/anomalyco/blood/releases), check it against
  `SHA256SUMS.txt`, and unpack it into one folder. On Linux, `host` is `linux-arm64` or `linux-x86_64`, and
  `sha256sum` replaces `shasum -a 256`:

  ```sh
  ver=0.0.28
  host=macos-arm64
  archive="blood-$ver-$host.tar.gz"
  base="https://github.com/anomalyco/blood/releases/download/v$ver"
  curl -fsSLO "$base/$archive"
  curl -fsSLO "$base/SHA256SUMS.txt"
  grep "  $archive\$" SHA256SUMS.txt | shasum -a 256 -c -
  mkdir -p "$HOME/.local/blood" && tar -xzf "$archive" -C "$HOME/.local/blood"
  export PATH="$HOME/.local/blood:$PATH"
  blood --version
  ```

  The archive holds `blood` and its `std-store`, which must stay together.
- `git` on the `PATH`: `blood pkg fetch` clones the packages that `blood/package.lock` names.
- A C compiler with AddressSanitizer and UndefinedBehaviorSanitizer (`clang`) for the C library.
- For the browser module only: a `clang` of LLVM 22 with the wasm32 backend and the `wasm-ld` of the same
  LLVM 22. They are not looked up on the `PATH`; `pnpm build:wasm` reads them from two variables:

  ```sh
  export BLOOD_CC=/path/to/llvm-22/bin/clang BLOOD_WASM_LD=/path/to/llvm-22/bin/wasm-ld
  ```
- Node.js 22.12 or newer and pnpm 10.28.2 for `packages/terminal`.

## Unicode tables

`blood/tsvt/unicode_tables.blood` is generated from the Unicode 18.0.0 data
(https://www.unicode.org/Public/18.0.0/ucd/). The generator reads four entries of that folder: the file
`DerivedCoreProperties.txt` at its root, and the folders `extracted/`, `auxiliary/` and `emoji/`. Copy those
four into one folder, and regenerate with

```sh
node scripts/gen-vt-unicode-tables.mjs --ucd DIR_WITH_UCD_18 --blood-out blood/tsvt/unicode_tables.blood
```

Without `--blood-out` the generator writes the same file into `blood/tsvt`. Running it on the four entries
gives the committed file byte for byte; a change of the table needs the same check.

## Checks before a change

```sh
cd blood
blood pkg fetch
blood check
for package in tsvt capi wasm examples fuzz conformance; do blood lint "$package"; done
blood test tsvt capi wasm examples fuzz
BLOOD_NO_VERDICT_CACHE=1 blood test conformance --all-reaching
for file in examples/*.blood; do
  name="$(basename "$file" .blood)"
  case "$name" in *_tests | package) ;; *) blood run "tsvt_examples.$name.main" > /dev/null ;; esac
done
cd ..
blood/capi/c/build.sh "$PWD/out/capi" && "$PWD/out/capi/tsvt_test"
clang -std=c11 -I blood/capi/c examples/first-c/first.c out/capi/libtsvt.a -lpthread -ldl -lm -o out/first_c && out/first_c
cd packages/terminal
pnpm install --frozen-lockfile
pnpm build:wasm && pnpm typecheck && pnpm test && pnpm build && pnpm test:package
cd ../..
packages/terminal/node_modules/.bin/tsc -p examples/first-npm/tsconfig.json
node --no-warnings --experimental-strip-types examples/first-wasm/first.ts
node scripts/check-public.mjs
```

Run every check above before you send a change. CI runs them too.
`blood test tsvt capi wasm examples fuzz` in `blood/` runs the tests of the engine, its interfaces, the
examples and the fuzzing package, and `blood test conformance --all-reaching` runs Ghostty's unit tests against
the engine, see `blood/conformance/README.md`. `blood lint` also prints advice; it fails only for what it
counts as a finding. `scripts/check-public.mjs` checks the links, the snippets in the documents (they must be
copied from the files of `blood/examples`), the notices, the provenance of the files and the workflows, and it
compares `blood/conformance/coverage.tsv` with the tests.

The examples run as programs: `blood run tsvt_examples.NAME.main` in `blood/`, for every name in
`blood/examples`. Their output is checked by `blood/examples/examples_tests.blood`. The first programs are
checked too: `examples/first-c` (built against the C library), `examples/first-npm` (the web page program of the root
README, type-checked against the built package) and
`examples/first-wasm/first.ts`, which runs in Node after `pnpm build:wasm`.

The browser module has the size that the root README quotes when you measure it the same way:
`gzip -9 -c packages/terminal/lib/generated/termsplit_vt_wasm_bg.wasm | wc -c` after `pnpm build:wasm`.

## Measuring speed

[termsplit-vt-bench](https://github.com/smart-byte/termsplit-vt-bench) has 26 inputs from other projects. In a
clone of it, this command builds the engine of a checkout and writes the speed for every input to
`before/summary.md`. It needs Python 3.9 or newer, `blood` and a C compiler:

```sh
TS_VT_SOURCE=/path/to/termsplit-vt/blood python3 benchmarks/vt/run.py --full --engines tsvt --out before
```

To compare two checkouts, count instructions: the time of a run depends on what else the computer does. The
run above leaves its program in `target`. Build that in the way the releases are built, do the same for the
other checkout, and run both with the same input. This is one input on macOS; `benchmarks/vt/manifest.json`
has the size, the history and the pieces of each one:

```sh
suite=$PWD/target/termsplit-vt/external
(cd "$suite/tsvt-src/bench" && blood build --lto full -o "$suite/before")
/usr/bin/time -l "$suite/before" --corpus="$suite/inputs/kitty_csi.input" --columns=120 --rows=80 \
  --history=bounded-10000 --chunk-bytes=1024 --iterations=200
```

The line to compare is `instructions retired`. With `--frame-every-bytes=16384` the program also copies the
changed rows after every 16 KiB, as the mode `capture` of the suite does. On Linux, `perf stat -e
instructions:u` counts them. When an input got slower for no visible reason, build both with `--symbols` and
compare what `nm` lists: a function that only one of them has was inlined in the other.

## Fuzzing

`blood/fuzz/README.md` describes the fuzzers, their checks and what to do with a plan that failed.

- `blood/capi/c/build.sh` builds the C fuzzer `blood/capi/c/fuzz.c` with AddressSanitizer and
  UndefinedBehaviorSanitizer and runs it for `FUZZ_ITERATIONS` iterations (20,000 by default).
- `blood/fuzz` is the package `tsvt-fuzz`. It feeds the engine random output and calls its API at random,
  and checks the invariants after every call. This runs the seeds 1 to 1000 with at most 200 calls each:

  ```sh
  (cd blood && blood build fuzz -o ../out/tsvt-fuzz)
  out/tsvt-fuzz campaign "$PWD/out/tsvt-fuzz" 1 1000 200 out/fuzz
  ```

  A failing seed is written to `out/fuzz/seed-N.min.plan` and as a test to `out/fuzz/seed-N.test.blood`.
  Report a failure with that plan and the commit of the engine; the plan alone reproduces the run.
- The comparison feeds the same input to libghostty-vt and compares the terminals. It needs Zig 0.17.0 and the C
  library in `out/capi`:

  ```sh
  blood/fuzz/interfaces/build_ghostty.sh out/ghostty-source out/ghostty
  blood/fuzz/interfaces/build_compare.sh out/capi out/ghostty out/compare
  out/compare --examples blood/DIFFERENCES.md
  out/compare --seeds out/tsvt-fuzz 1 1000 60
  out/compare --dense 1 50000
  ```

  A change of `blood/DIFFERENCES.md` needs it: every example there has to differ.
- `blood/fuzz/interfaces/c/slow.c` looks for short output that keeps the engine busy for long. Run it after a
  change that adds a sequence or makes one do more.
- `.github/workflows/nightly.yml` runs campaigns and the comparison every night with new seeds, also with a
  sanitizer and with a copy of the engine that has low limits (`blood/fuzz/tools/tiny_engine.py`).

The examples in `examples/doom-*` are under GPL-2.0 in part. A change to one of those files keeps its
license; `THIRD_PARTY_NOTICES.md` lists them.

## Making a release

1. Set the version in `blood/capi/c/tsvt.h` (three numbers), in every `package.blood`, in
   `blood/wasm/js/termsplit_vt_wasm.js`, in `packages/terminal/package.json`, in `blood/README.md` and in the
   install commands of `README.md` and `packages/terminal/README.md`.
   `git grep -nF 0.2.0`, with the version before, shows whether one was missed. In both change logs, turn
   `## [Unreleased]` into the new version with its date, and add an empty `## [Unreleased]` above it.
2. Run every check above, and wait for CI on that commit.
3. Tag the commit `vX.Y.Z` and push the tag. `.github/workflows/release.yml` runs the checks again, builds the
   archives of the C library and the npm package, and creates a draft release with them, `SHA256SUMS` and the
   entry of the change log.
4. Write an introduction above the entry of the change log in the draft, with the state of the project and how to
   install each file. Download the files and try them. Then publish the release, and the npm package from the file
   of the draft: `npm publish ./termsplit-terminal-X.Y.Z.tgz`.

The archives can also be built on an arm64 Mac with Docker running. The Linux libraries are compiled on the
Mac, then linked and tested in containers. Two runs on one Mac give the same bytes for a commit:

```sh
BLOOD_LLVM_BIN=/path/to/llvm-22/bin blood/capi/c/release.sh "$PWD/out/release"
```

## Adding a sequence or a protocol

1. Find the behavior in the Ghostty source, and in the xterm or Kitty documents for the cases that
   Ghostty leaves open. Name the documents in the change.
2. Write the test first. It must fail before the change and pass after it. Keep the test.
3. Implement the behavior in the file that handles that protocol: the first comment of each file in
   `blood/tsvt` says what it does. Bound every length, count and allocation that a program can drive.
4. If the code adapts Ghostty code or a table, add the source to `blood/provenance.json` and, when a new
   license applies, to `THIRD_PARTY_NOTICES.md`.
5. If the application has to see it, add it to the C library (`blood/capi`), to the browser module
   (`blood/wasm`) and to the npm package, each with a test.
6. Teach it to the fuzzer, and run the comparison with libghostty-vt.
7. Bring the documents up to date: `docs/support.md`, the events and the limits in `blood/README.md`,
   `blood/DIFFERENCES.md` where it differs from Ghostty, and the change logs.

## Reporting a wrong behavior

Open an issue with:

- the bytes that were written, as a hexadecimal dump or as an escaped string, and the size of the
  terminal, its scrollback limit and the events and replies that followed;
- what the terminal showed, and what the reference terminal showed, with its name and version;
- the reference document for the behavior, if you have one.

A reproduction with `Terminal.new`, `write` and a read of the rows, as in `examples/`, is the best
report. A report with a snapshot that reproduces the state is welcome too, after removing private text.

Security reports go to the address in [SECURITY.md](SECURITY.md), not to the issue tracker.
