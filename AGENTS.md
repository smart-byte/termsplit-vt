# AGENTS.md

Guidance for coding agents that work in this repository. [CONTRIBUTING.md](CONTRIBUTING.md) applies as well: it has the
tools to install, every check, and how to fuzz, measure and release.

## Project

TermSplit VT is a terminal engine. It reads what programs print, keeps the screen and the scrollback, says what changed,
and turns keys and mouse events into bytes. It does no input or output, reads no clock and never calls the application.
It follows the terminal core of Ghostty and is an alpha before 1.0.

- `blood/tsvt`: the engine, in [Blood](https://github.com/anomalyco/blood). Each file begins with what it holds.
- `blood/capi`: the C library. `c/tsvt.h` is its interface, `c/shim.c` checks the arguments.
- `blood/wasm`: the browser module, with the JavaScript around it in `js/`.
- `packages/terminal`: the npm package, with its own [CONTRIBUTING.md](packages/terminal/CONTRIBUTING.md).
- `blood/conformance`: Ghostty's unit tests in Blood. `blood/fuzz`: the fuzzer and the comparison with libghostty-vt.
- `blood/examples`, `examples`: programs, which the guides quote.
- `blood/DIFFERENCES.md`: where the engine differs from Ghostty, and why.

## Commands

```sh
cd blood
blood pkg fetch                            # once in a new checkout
blood check && blood lint tsvt
blood test tsvt -k 'part of a test name'
blood test tsvt capi wasm examples fuzz
BLOOD_NO_VERDICT_CACHE=1 blood test conformance --all-reaching
cd ..
blood/capi/c/build.sh "$PWD/out/capi"      # builds the C library, then runs its tests, fuzzer and examples
(cd packages/terminal && pnpm build:wasm && pnpm typecheck && pnpm test)
node scripts/check-public.mjs
```

- While you work, run what your change reaches. At the end, run the list of CONTRIBUTING.md and say what you left out.
- The tests of `packages/terminal` use the module in `lib/generated`, which Git ignores. Run `pnpm build:wasm` after
  each change below `blood/`, or they test the old engine.
- A failing check is caused by your change until you show that it also fails on `main`.
- Write output into `out/`, which Git ignores.
- Blood is young: look things up with `blood guide list`, `blood map --sig 'std.Vec.*'` and `blood show NAME`, and run
  `blood show --callers tsvt.NAME` before you change a function.

## Contracts

Before 1.0 a release may break its callers, but only on purpose: with `!` in the commit and a line in the change log
that says what to do. Code that was never released needs no compatibility.

- C library: add functions, and values at the end of an enum. Keep the arguments, layouts and meaning of what a release
  has. Only a struct that begins with `size` can grow, at its end.
- Snapshots: an engine restores what every earlier release saved. What an earlier release cannot read must make its
  `restore` fail, through `SNAPSHOT_VERSION` or a value that it refuses, and `blood/README.md` names it.
- Blood and npm: every `pub` item of `blood/tsvt`, and what the four entry files of `packages/terminal/lib` export.
- Streamed frames come from programs of others. The fields of `docs/FRAME-PROTOCOL.md` and the bits of
  `docs/bit-layout.json` in `packages/terminal` keep their meaning.
- The browser module belongs to the npm package and may change freely. When an export, its arguments or a layout
  changes, raise the number in `facadeStatus()`, `vt-engine.ts` and its test, so that the package refuses an old module.
- Behavior follows Ghostty, and xterm or Kitty where Ghostty leaves a case open. A difference on purpose needs a reason
  and an example in `DIFFERENCES.md`.

## Untrusted input

- What programs print is hostile until it is checked. So are snapshots, images, file names and streamed frames.
- Bound every length, count, allocation, queue and loop that they can drive, test the bound, and list it under
  "Limits against hostile programs" in `blood/README.md`.
- A size that a program names is no reason to reserve memory. Grow with the data that arrived.
- A short sequence can ask for much work. Count it with `work_add`, so that `write` stops after about 10 ms.
- A shell reads replies like typed text. Nothing that a program chose may end a reply or begin a sequence in it.
- A new way to reach the clipboard, files or the desktop stays off until the application turns it on in `Host`.

## Ask first

- Before you break one of the contracts above.
- Before you add, remove or upgrade a dependency, or Blood. The engine and the npm package have none at run time.
- Before you add code or data under another license.
- Before you edit a workflow, and before you tag, publish, release or start a workflow.

## Changes

- Correctness comes first, reviewer fatigue second.
- Keep the diff minimal: no drive-by renames, reformatting, reworded comments or typo fixes. Blood has no formatter:
  write like the file around you.
- Prefer the design that removes code, and delete what a change leaves unused. Add no function, parameter, option or
  feature without a caller in the same change.
- Keep one source of truth. Search for an existing helper, type or constant before you add one.
- A feature of the engine reaches the C library and the npm package, or `docs/support.md` says where it is missing.
- Never edit `blood/tsvt/unicode_tables.blood` or `packages/terminal/lib/generated`: change the generator or the source.
- The guides quote programs word for word. Change the program first, then the guide.
- A new file below `blood/` needs an entry in `provenance.json` that names the Ghostty files it follows.

## Performance

- Profile before you optimize. "Measuring speed" in CONTRIBUTING.md has the commands.
- Compare counts of instructions, which repeat within 0.1 %. On a busy computer, times differ by half from run to run.
- Any change of the engine can slow down inputs that it has nothing to do with, because helpers in hot loops lose their
  inlining. Compare all inputs in the modes `stream` and `capture`, and explain each that needs over 2 % more.
- Keep a small helper in a hot loop with `@inline(always)`, and a rare branch out of it with `@inline(never)`.
- Every access to a slice is checked. In a hot loop, read from one window of a fixed size: `input[at..at + 64]`.
- Look at the memory for a terminal (`memory-per-terminal.test.ts`) and the size of the browser module as well.
- A claim names the input, the computer, the numbers before and after, and what was not measured.

## Tests

- A bug gets a failing test before its fix. Take the fix out once to see that the test fails without it.
- Never skip, ignore or weaken a failing or flaky test. Fix the cause, or report it with a reproduction.
- `blood test` passed when its last line has `failed=0` and `refused=0`, with as many `picked` as you expect. Refused
  tests did not compile, so they checked nothing. `cached` ones passed before with the same code.
- A test that returns early passes. Where a value is missing, write `else { return assert false }`, not `?? return`.
- Tests are not optimized, so they say nothing about time. The fuzzer has the limits of time.
- `blood/conformance/coverage.tsv` has a row for each test of Ghostty. Translate those that a feature makes possible,
  with the values that Ghostty expects, and correct the rows and the counts in the README.
- Teach a new sequence or call to the fuzzer (`gen.blood`, `gen_proto.blood`, `exec.blood`), and a new difference to
  `compare.c`. Put a fault into the new code once to see that a campaign finds it.
- A plan that failed becomes a line of "the regression plans pass" in `fuzz_tests.blood`, together with the repair.
- Only the nightly workflow runs the comparison with libghostty-vt and the fuzzer with low limits or a sanitizer. Run
  them yourself after a new sequence or a change of printing, editing, resizing, replies or limits.

## Comments

- Comment only what the code cannot say: the reason for a choice that surprises, an invariant, a limit, a specification.
  State one fact in plain words. When in doubt, leave it out.
- A comment makes sense to a reader who has only this repository: no task, plan, review, date, person, number of a pull
  request or list of callers, and not how the code was before.
- Public items, and all of `tsvt.h`, say when to call them and what `None`, `false` or an error means.
- When behavior changes, correct all that describes it: comments, guides, tables and the change log.
- Leave no code commented out and no markers for later work. Open an issue.

## Privacy

- No local paths, credentials, mail addresses, recordings of real sessions or, outside of credits, names of people.
- Plans, notes, raw results and the settings of your tools stay out of the repository.
- Read your diff: `check-public.mjs` finds paths, markers and mail addresses, but no names or dates.
- Report a vulnerability as [SECURITY.md](SECURITY.md) says, not in an issue.

## Commits and pull requests

- Write conventional, imperative subjects of up to 72 characters, such as `fix(vt): keep the color of the line above`.
  The scope is `vt` for the engine and its interfaces, `terminal` for the npm package, or `fuzz`. A commit that changes
  more than one of them has none.
- The body says why, and describes only what the commit holds.
- Write for readers who never saw your session: no prompts, iterations, "as requested" or attribution lines of tools.
- What a user notices gets an entry under `## [Unreleased]`: in `blood/CHANGELOG.md` for the engine, the C library and
  the browser module, and in `packages/terminal/CHANGELOG.md` when it also shows in the npm package.
- A pull request has one purpose. It says what changed, why, how it was tested, and what was not.

## Writing Blood

Trust the compiler where it names the right form, as for `if let`, `let mut`, `as` and `+` on text. `blood guide traps`
lists more. These cost time again and again:

- All files of a package share one namespace, tests included. Give the helpers of a test a prefix, as in `snap_save`.
- Write `pub` on what belongs to the interface and `priv` on the rest. Types and methods that only other files
  of the package need, such as `StyleTable.intern`, have neither: `priv` would hide the method there.
- Arithmetic that overflows stops the program, in releases too. `@overflow(wrap)` changes that for its own function, not
  for what that calls. Conversions always drop what does not fit: `257u64.to_u8()` is 1. Check sizes from outside first.
- To write into a part of a slice, pass `mut out[a..b]` to a function. `let part = out[a..b]` is read-only, and the copy
  that the compiler suggests leaves `out` as it was.
- `Vec.get`, `Vec.find` and `Map.get` copy the value. In hot code use an index, `get_view` or `find_index`.

## This file

Add a rule only when agents got something wrong more than once and the rule is specific. Don't edit this file as part of
other work: suggest the change when you hand over your work.
