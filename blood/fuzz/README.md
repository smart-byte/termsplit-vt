# tsvt-fuzz

Fuzzer and regression tests for the `tsvt` terminal engine. It generates byte streams and steps (resize, reset,
frame update, search, selection, format, snapshot, damage, embedder answers, encoders, timed writes), runs each
plan on the engine and on a twin fed the same bytes, and reports the first failed check with its kind.

The checks are rules that hold for every input. They cannot tell whether a sequence does what it should: the
tests of the engine, `conformance/` and the comparison with libghostty-vt (below) do that.

## Build and run

    blood test fuzz/fuzz_tests.blood        # fixed seeds, regression plans and target samples
    blood build fuzz -o tsvt-fuzz --release

The release build enforces the time limits of the hostile streams. Test builds do not check time limits, because
they are not optimized; the `time` command on a release build does.

## Commands

    tsvt-fuzz gen SEED COUNT           print one plan of 1 to COUNT steps from SEED (COUNT up to 100000)
    tsvt-fuzz target NAME N            print the plan of a named target or hostile stream with N units
    tsvt-fuzz plan FILE                run a plan file; prints "ok", or the failure kind and step
    tsvt-fuzz time FILE                run a plan file; prints the time per byte of its budgeted writes
    tsvt-fuzz churn COUNT              run COUNT plans on new terminals; prints the resident size every 1000
    tsvt-fuzz state FILE               run the write, resize, reset and clear steps of a plan with
                                       events off; prints the snapshot in hex (exit 2 when a write
                                       makes no progress)
    tsvt-fuzz campaign PROGRAM FROM COUNT STEPS DIR
                                       run COUNT seeds from FROM; one line per seed and a total line;
                                       write each failing seed to DIR (see below)

A plan file has a `setup` line (columns, rows, scrollback rows, graphics bytes, events flag) and one step per
line: `write HEX`, `resize`, `reset`, `clear`, `update`, `take`, `search`, `select`, `format`, `tick`, `encode`,
`snapshot`, `damage`, `clipboard`, `budget NS`, `call`.

Bad arguments, a file that cannot be read or is not a plan, and a count or step number above the limit give exit
2 and a line on stderr. `campaign` creates DIR when it is missing.

## Other interfaces

- `interfaces/c/plan_runner.c` with `interfaces/build_c.sh LIBRARY_DIR OUT`: runs the plan steps that the C API
  has (write, resize, update, take, search, select, format, tick, snapshot with a round trip, damage, clipboard
  answers) and checks the cursor, rows and wide pairs after each step. `--state` prints the snapshot in hex.
- `interfaces/c/slow.c`: looks for short output that keeps one `tsvt_write` busy for long. Its first comment says how
  to build and run it. It measures processor time, which only means something on a computer that does nothing else.
- `interfaces/wasm/plan_runner.mjs --module DIR [--state] PLAN...`: the same for the browser module built in
  `packages/terminal/lib/generated`. Steps the module lacks (reset, clear, search, events) are skipped;
  `--state` prints "unsupported" for them.
- `interfaces/wasm/churn.mjs --module DIR [--rounds N] [--per-round M]`: creates and frees terminals and prints
  the module memory and the process resident size per round.
- `interfaces/cross_check.sh FUZZ_BIN PLAN_DIR PLAN_RUNNER_C_BIN WASM_MODULE_DIR` with `CROSS_OUT` set: compares
  the snapshot of each plan from the three implementations.

## Comparison with libghostty-vt

`interfaces/c/compare.c` feeds the same input to TermSplit VT and to libghostty-vt, both through their C
libraries, and compares the terminals they end with: every cell and row mark, the scrollback, the cursor, the
modes, the colors, the title, the working directory and the replies.

    interfaces/build_ghostty.sh SOURCE_DIR GHOSTTY        # fetches and builds the pinned revision with Zig
    ../capi/c/build.sh CAPI
    interfaces/build_compare.sh CAPI GHOSTTY compare
    ./compare --seeds ./tsvt-fuzz FROM COUNT STEPS        # COUNT plans from seed FROM on
    ./compare --dense FROM COUNT                          # COUNT plans of edits on a screen of a few cells
    ./compare PLAN...                                     # plan files
    ./compare --examples ../DIFFERENCES.md                # every example there must still differ

`DIFFERENCES.md` in the folder above explains where the two engines differ on purpose. Sequences that it names
are left out of the input. What follows from the state of the terminal, such as a cursor in a resize, is found
by the field that differs and by what the shortened input holds (`known` in the source); the comparison then
goes on without the cause. `SHOW_KNOWN=1` prints these too: read them after a change of a resize or of margins,
because a fault there can look like a known difference. Anything else is printed as a short example, in the
form that `DIFFERENCES.md` uses, and is either a fault or a new line for that file.

Not compared: images, events, keyboard and mouse encoding, search and selection, and the steps of a plan other
than `write`, `resize`, `reset` and `clear`.

## Campaigns

    TSVT_FUZZ=./tsvt-fuzz bash campaigns.sh PROCESSES MINUTES OUTDIR [STEPS]

Runs PROCESSES campaign processes in parallel for MINUTES each. Process p takes seeds from FIRST + p * 100000000
(FIRST defaults to 1), in chunks of 200 seeds. The output has one summary line per process (seeds, calls,
findings, processor time), the findings with their seed and kind, the totals and the processor hours. When the
time limit stops a process, its notes file names the last seed it finished. The exit status is 3 when there is a
finding.

`.github/workflows/nightly.yml` runs campaigns every night with three builds (release, address sanitizer, and the
tiny engine below) and the comparison with libghostty-vt, each night with seeds that were not used before. A
failed run keeps its plans as an artifact. Add the shortest one to `fuzz_tests.blood` with the repair.

Sanitizer builds (`--dev --asan`) need `ASAN_OPTIONS=quarantine_size_mb=0`: the default quarantine of 256 MB
counts as resident memory, so the memory bound reports plans that are fine (`memory_bound` on a one-call plan).

`TSVT_FUZZ` also selects another build of the fuzzer. A build against a tiny copy of the engine reaches the rare
moments of paging and limits more often. Make the copy with `python3 fuzz/tools/tiny_engine.py TSVT_DIR OUT_DIR
[SHIFT]`: it copies the `tsvt` package and applies its edits (pages of 2 ** SHIFT rows, exact buffers, low
style, link and cluster limits, 3 lines, 2 events, 1 reply byte). It stops at the first edit that does not match
the engine. Build the fuzzer with the copy in place of `tsvt` (`workspace.blood`), and pass the binary as
`TSVT_FUZZ`. The checks are the same, so nothing a caller sees may differ between the two builds.

A failing seed prints `seed=N failed kind=K calls=C` before it is shrunk, and leaves `seed-N.plan` (the plan).
After the shrink it prints `min seed=N min_calls=M`, and writes `seed-N.min.plan` (a smaller plan that fails
with the same kind; steps and the bytes of writes are removed while the kind stays the same) and
`seed-N.test.blood` (a test for the engine's test suite). The test replays the writes, resize, reset and clear
steps and checks the rows, the wide pairs and the cursor. It reproduces a `screen_invariant` failure; for other
kinds it can pass, and `tsvt-fuzz plan` on the plan file gives the kind.

A `slow_write` is not shrunk: its time depends on the load of the host. The plan is kept, and a `slow_write`
counts only when three runs of the plan in a row are slow. A run that passes its time limit is reported as a
`timeout` and is not shrunk.

## Generators and targets

- `gen.blood` and `gen_proto.blood`: random plans from a grammar of text, control sequences, characters of all
  planes, wide characters and invalid UTF-8, plus well-formed protocol sequences: program status and resume
  reports, clipboard, drag and drop, prompt marks, colors, hyperlinks, mode and status requests, graphics
  commands, and PNG images with a random filter on each row.
- `gen_proto.blood` also makes OSC 5522 clipboard transactions (write with representations, aliases and a
  commit; reads with a list of types), status reports (OSC 7501) and resume reports (OSC 7577) with valid
  fields, and placeholder cells (U+10EEEE with diacritics). A snapshot step is preceded by an image delete,
  since a snapshot holds no images.
- `targets.blood`: named targets, among them `blank_reflow` (blank rows in a large scrollback, resized after
  every prompt), and glyph registrations at scale (`glyphs_dense`, the largest outlines, and `glyph_ops`,
  registration with query and clear), valid glyph payloads, PNG headers with huge, zero and maximal sizes,
  images with placements, animations (`animations`), placements scrolled past the margins (`clips`,
  `clips_region`), OSC 5522 clipboard transactions (`kclip`), program status queries (`program_query`),
  clipboard requests, resize storms, saved cursors, tab stops, title stacks, links and styles. Several targets
  choose the embedder's answers from the plan length, so run them at more than one size.
- `streams.blood`: 152 hostile streams generated from a table with a time-per-byte budget for each. The budget
  is four times the value measured on a release build (floor 100 ns per byte, base 5 ms per write). The streams
  cover images with large data, compressed data that grows when inflated, full scrollback, and bad encodings.

## Checks

- After every step: the cursor, and each row that the scrollback keeps (the last 32 rows of it, and all rows at
  the end of the run): the cells fit the columns, wide pairs and their protection and prompt bits, colors and
  links (`screen_problem`, `row_problem`).
- Twin: the same bytes fed whole and fed in random pieces must give the same snapshot (checked every 8 steps and
  at the end of the run, `split_writes_differ`).
- Frame: the harness draws as an application does, only the rows that `Terminal.update` reports. After each
  update what it has drawn (characters, combining marks, colors, attributes, link targets) must be what a fresh
  read of every row gives (`frame_differs`). Rows with the same revision must look the same
  (`row_revision_reused`).
- Scrollback: a row that scrolled off the main screen stays as it is until a resize, also while the alternate
  screen is shown (`scrollback_changed`). The unused last column before a wide character that wrapped is left
  out: it belongs to that character, which a program can still erase.
- VT form: the whole terminal, written with `format` as VT sequences and read by a new terminal of the same
  size, shows the same screen and scrollback there and leaves the cursor at the same place (`format_replay`).
  Not checked in plans that name mode 2027, which the form cannot switch on for the reader.
- Snapshot: restore gives the same state; a damaged snapshot either fails to restore or restores to a terminal
  that keeps working (feed, resize, save, read all rows).
- Limits: a write reports at most its length; the event and reply queues stay bounded; the encoder output stays
  under 1 MiB; a budgeted write takes at most its budget. A write without a budget step must take at most 2 s
  plus 2000 ns per byte; a budgeted write at most 5 ms plus its budget per byte. Every other step must take at
  most 2 s plus 2000 ns per cell of the screen and the scrollback (`slow_step`). Memory: `memory_bound` gives
  the bound: what the process held before the run, 64 MiB, 12 times the graphics budget (each of the three
  terminals of a run has two screens, and each screen keeps its budget while an image that is still arriving may
  take as much again, as the engine's README says), plus 3 * (scrollback rows + rows) * columns * 256 bytes for
  the cells. The resident size is measured after every step; when it is over the bound the heap is trimmed
  (`std.mem.trim_heap()`) and measured again, because the allocator keeps freed pages. The peak size of the
  process is checked at the end of a plan run by `plan` and `time`, so a peak inside one step counts too. The
  replies that a run keeps add up to six times their length to the bound. The bound is not measured against the
  stored bytes: the public interface does not list the images that are placed on the other screen.
- Queues: in some plans a write that stops for a full queue takes the queues in an order that differs by plan
  (replies first, events first, or both at once, see `feed_held`). Each queue taken is checked (at most 2,048
  events, and at most 1 MiB plus 64 KiB of replies waiting when it is taken), and the write must go on after the
  queues are taken (`stopped_stays_stopped`). Waiting queues are measured when a write stops; they are not
  measured after every step.
- Revisions: `Terminal.images_revision` (per screen: its lowest bit is the screen) and
  `Terminal.glyphs_revision` never go back; a pair of an image id and its revision always shows the same pixels
  (digest of the first MiB and the length). Placeholder images: each listed placement has a source inside its
  image, and once the cell size is known a virtual placement fits its cells.
- Search: every match lies in the rows that are kept, in order, and shows the needle when it is inside one row.
  For a needle of printable ASCII without blanks the matches are also computed from all rows, across the rows of
  a wrapped line, and must be the same (`search_matches`). One search per run is kept while the terminal
  changes; after every search step and at the end it must find what a new search finds (`search_kept`).
- Not checked: the margins (the public interface does not show them), the images placed on the other screen
  after a clear (the images listed are those of the shown screen), and the plain text of a whole screen against
  its rows.
- Twin after images: a snapshot holds no images. When the terminal has images at a snapshot, the copy is not
  compared with the terminal after the first write that refers to an image: a graphics command that places,
  queries or changes frames (`a=p`, `a=q`, `a=f`, `a=a`, `a=c`), an APC string that is not a graphics command,
  or a command cut by the end of its write (an APC that starts at the end of a write counts with the next
  write). Transmissions and deletions by their own data do not end it. The round trip of the snapshot itself is
  still checked (`snapshot_round_trip`).
- Replies: a string reply (OSC, DCS, APC) carries valid UTF-8 without control or C1 characters, so no program
  text can end it or start a sequence (`reply_problem`). The reply stream of a whole feed and of a split feed
  must agree. Clipboard status replies (OSC 5522) may come in another order, because the embedder's answers are
  appended when the queues are drained.

## Coverage

Coverage is measured on an instrumented build, `blood build fuzz --release --pgo=generate=DIR`, which writes
LLVM profiles. Merge them with `llvm-profdata merge` (on macOS, `xcrun llvm-profdata merge`) and list the counts
with `llvm-profdata show --all-functions --counts`. An engine function counts as reached when one of its block
counters is non-zero. Timing checks fail on instrumented builds; that is expected.

## Tests

`fuzz/fuzz_tests.blood` holds the fixed-seed runs, checks of the generators (base64, CRC-32, Adler-32, stored
and fixed-Huffman zlib streams, PNG output), a sample of the named targets and hostile streams, and the
regression plans, one for each fixed engine bug.
