# conformance

Ghostty's unit tests, translated to Blood and run against the public interface of TermSplit VT (`tsvt`).
Each test keeps the name and the expectations of the Ghostty test it comes from. Where the engine behaves as
[DIFFERENCES.md](../DIFFERENCES.md) describes, the expectation is the engine's value and the row says so.

## Running

From the workspace that holds `tsvt` and this package:

```sh
blood check
blood lint conformance
blood test conformance --all-reaching
```

The full run of 2,197 tests passes. `blood test` skips tests that passed before and did not change; with
`BLOOD_NO_VERDICT_CACHE=1` it runs them all again.

`coverage.tsv` lists every Ghostty test with its state, its reason and the name of the Blood test. The check
script in the repository compares this file with the tests in the package.

## The four states

Every Ghostty test has exactly one state.

- `same`: the Blood test makes the same checks with the same expected values as the Ghostty test, and passes.
  Example: `input/key_encode.zig`, `KittySequence: backspace`.
- `differs`: the Blood test has the engine's value, and the reason names a section and an entry of
  [DIFFERENCES.md](../DIFFERENCES.md). Example: `terminal/Terminal.zig`, `Terminal: index`, reason
  "DIFFERENCES.md, What the application is told: Terminal.update after a write".
- `internal`: the Ghostty test checks a private structure of Ghostty (a page, a cell layout, an allocator) that the
  public interface does not expose. A visible part of such a test may still be translated, and then the
  reason says so. Example: `terminal/Screen.zig`, `Screen: select untracked`.
- `absent`: the feature is not in the engine, or the public interface has no way to ask for it. Example:
  `input/key.zig`, `ctrlOrSuper`. The C library (`blood/capi`) is not called by this package, so a row
  that only checks a C function is `absent`, with the C ABI as the reason. Example: `terminal/c/terminal.zig`,
  `c/terminal: resize`.

A row whose Blood test covers only part of the Ghostty test takes the state of the part that is missing:
`internal` when that part checks a private structure, `absent` when it is a public feature that `tsvt` does not
offer. The reason says what is translated. A row is `same` only when every check of the Ghostty test is
translated.

## Numbers

Counts per Ghostty file. The sum column is the number of Ghostty test declarations in the file. The package
lists every test declaration of the 171 files under `src/terminal` and `src/input` of Ghostty that have one:
4,018 test declarations, one row each in `coverage.tsv`. A declaration with a quoted name keeps that name, and
one named by an identifier (`test isSafe {`) keeps the identifier. An unnamed block is called
`unnamed test block, line N`, with the line in the Ghostty file. The other directories of Ghostty
(application, renderer, fonts, platform, command line) are not in the package.

| Ghostty file | same | differs | internal | absent | sum |
| --- | ---: | ---: | ---: | ---: | ---: |
| `input/Binding.zig` | 0 | 0 | 0 | 85 | 85 |
| `input/KeymapDarwin.zig` | 0 | 0 | 1 | 1 | 2 |
| `input/command.zig` | 0 | 0 | 0 | 1 | 1 |
| `input/function_keys.zig` | 0 | 0 | 1 | 0 | 1 |
| `input/key.zig` | 0 | 0 | 1 | 3 | 4 |
| `input/key_encode.zig` | 101 | 1 | 2 | 14 | 118 |
| `input/key_mods.zig` | 0 | 0 | 2 | 22 | 24 |
| `input/keycodes.zig` | 0 | 0 | 2 | 0 | 2 |
| `input/kitty.zig` | 0 | 0 | 1 | 0 | 1 |
| `input/mouse.zig` | 0 | 0 | 1 | 0 | 1 |
| `input/mouse_encode.zig` | 24 | 0 | 0 | 0 | 24 |
| `input/paste.zig` | 10 | 0 | 4 | 3 | 17 |
| `terminal/PageList.zig` | 59 | 5 | 192 | 69 | 325 |
| `terminal/Parser.zig` | 0 | 0 | 26 | 0 | 26 |
| `terminal/Screen.zig` | 149 | 7 | 58 | 24 | 238 |
| `terminal/ScreenSet.zig` | 0 | 0 | 2 | 0 | 2 |
| `terminal/Selection.zig` | 18 | 0 | 1 | 1 | 20 |
| `terminal/SelectionGesture.zig` | 28 | 0 | 5 | 4 | 37 |
| `terminal/StringMap.zig` | 0 | 0 | 0 | 3 | 3 |
| `terminal/Tabstops.zig` | 1 | 0 | 6 | 0 | 7 |
| `terminal/Terminal.zig` | 418 | 26 | 66 | 14 | 524 |
| `terminal/UTF8Decoder.zig` | 3 | 0 | 0 | 0 | 3 |
| `terminal/apc.zig` | 14 | 0 | 4 | 4 | 22 |
| `terminal/apc/glyph.zig` | 0 | 0 | 1 | 0 | 1 |
| `terminal/apc/glyph/Glossary.zig` | 10 | 1 | 0 | 0 | 11 |
| `terminal/apc/glyph/execute.zig` | 12 | 0 | 0 | 0 | 12 |
| `terminal/apc/glyph/request.zig` | 11 | 0 | 8 | 0 | 19 |
| `terminal/apc/glyph/response.zig` | 4 | 0 | 8 | 0 | 12 |
| `terminal/bitmap_allocator.zig` | 0 | 0 | 26 | 0 | 26 |
| `terminal/build_options.zig` | 0 | 0 | 1 | 1 | 2 |
| `terminal/c/abi/check.zig` | 0 | 0 | 10 | 0 | 10 |
| `terminal/c/abi_test.zig` | 0 | 0 | 2 | 0 | 2 |
| `terminal/c/allocator.zig` | 0 | 0 | 6 | 0 | 6 |
| `terminal/c/build_info.zig` | 0 | 0 | 1 | 12 | 13 |
| `terminal/c/cell.zig` | 0 | 0 | 8 | 0 | 8 |
| `terminal/c/color.zig` | 0 | 0 | 1 | 22 | 23 |
| `terminal/c/color_scheme.zig` | 0 | 0 | 3 | 2 | 5 |
| `terminal/c/focus.zig` | 0 | 0 | 2 | 2 | 4 |
| `terminal/c/formatter.zig` | 0 | 0 | 4 | 13 | 17 |
| `terminal/c/grid_ref.zig` | 0 | 0 | 8 | 3 | 11 |
| `terminal/c/grid_ref_tracked.zig` | 0 | 0 | 0 | 4 | 4 |
| `terminal/c/io.zig` | 0 | 0 | 11 | 0 | 11 |
| `terminal/c/key_encode.zig` | 0 | 0 | 7 | 1 | 8 |
| `terminal/c/key_event.zig` | 0 | 0 | 5 | 1 | 6 |
| `terminal/c/kitty_graphics.zig` | 0 | 0 | 4 | 41 | 45 |
| `terminal/c/main.zig` | 0 | 0 | 7 | 0 | 7 |
| `terminal/c/modes.zig` | 0 | 0 | 0 | 7 | 7 |
| `terminal/c/mouse_encode.zig` | 0 | 0 | 7 | 3 | 10 |
| `terminal/c/mouse_event.zig` | 0 | 0 | 5 | 0 | 5 |
| `terminal/c/osc.zig` | 0 | 0 | 0 | 6 | 6 |
| `terminal/c/paste.zig` | 0 | 1 | 4 | 12 | 17 |
| `terminal/c/render.zig` | 0 | 0 | 29 | 34 | 63 |
| `terminal/c/row.zig` | 0 | 0 | 4 | 2 | 6 |
| `terminal/c/search.zig` | 0 | 0 | 8 | 10 | 18 |
| `terminal/c/selection_gesture.zig` | 0 | 0 | 0 | 19 | 19 |
| `terminal/c/sgr.zig` | 0 | 0 | 0 | 3 | 3 |
| `terminal/c/size_report.zig` | 0 | 0 | 3 | 2 | 5 |
| `terminal/c/snapshot.zig` | 0 | 0 | 5 | 3 | 8 |
| `terminal/c/style.zig` | 0 | 0 | 3 | 0 | 3 |
| `terminal/c/sys.zig` | 0 | 0 | 5 | 5 | 10 |
| `terminal/c/terminal.zig` | 0 | 1 | 42 | 105 | 148 |
| `terminal/c/types.zig` | 0 | 0 | 11 | 0 | 11 |
| `terminal/c/unicode.zig` | 0 | 0 | 2 | 6 | 8 |
| `terminal/c/version_test.zig` | 0 | 0 | 3 | 0 | 3 |
| `terminal/charsets.zig` | 0 | 0 | 1 | 0 | 1 |
| `terminal/clipboard.zig` | 0 | 0 | 1 | 0 | 1 |
| `terminal/color.zig` | 6 | 0 | 22 | 1 | 29 |
| `terminal/compress.zig` | 0 | 0 | 1 | 0 | 1 |
| `terminal/compress/Page.zig` | 0 | 0 | 0 | 4 | 4 |
| `terminal/compress/lz4.zig` | 0 | 0 | 1 | 12 | 13 |
| `terminal/compress/lz4_differential.zig` | 0 | 0 | 0 | 2 | 2 |
| `terminal/dcs.zig` | 10 | 0 | 1 | 1 | 12 |
| `terminal/device_attributes.zig` | 7 | 0 | 0 | 0 | 7 |
| `terminal/device_status.zig` | 5 | 0 | 1 | 0 | 6 |
| `terminal/dnd.zig` | 0 | 0 | 1 | 0 | 1 |
| `terminal/focus.zig` | 2 | 0 | 0 | 0 | 2 |
| `terminal/formatter.zig` | 40 | 2 | 4 | 81 | 127 |
| `terminal/fraction.zig` | 0 | 0 | 1 | 0 | 1 |
| `terminal/hash_map.zig` | 0 | 0 | 27 | 0 | 27 |
| `terminal/kitty.zig` | 0 | 0 | 1 | 0 | 1 |
| `terminal/kitty/clipboard.zig` | 0 | 0 | 1 | 0 | 1 |
| `terminal/kitty/clipboard_command.zig` | 16 | 0 | 3 | 0 | 19 |
| `terminal/kitty/clipboard_grants.zig` | 3 | 0 | 0 | 5 | 8 |
| `terminal/kitty/clipboard_response.zig` | 10 | 0 | 1 | 4 | 15 |
| `terminal/kitty/clipboard_write.zig` | 13 | 0 | 8 | 0 | 21 |
| `terminal/kitty/color.zig` | 1 | 0 | 1 | 0 | 2 |
| `terminal/kitty/dnd.zig` | 0 | 0 | 1 | 0 | 1 |
| `terminal/kitty/dnd_command.zig` | 0 | 0 | 11 | 0 | 11 |
| `terminal/kitty/dnd_response.zig` | 0 | 0 | 6 | 0 | 6 |
| `terminal/kitty/dnd_test.zig` | 18 | 2 | 3 | 40 | 63 |
| `terminal/kitty/graphics.zig` | 0 | 0 | 1 | 0 | 1 |
| `terminal/kitty/graphics_animation.zig` | 0 | 0 | 1 | 0 | 1 |
| `terminal/kitty/graphics_command.zig` | 7 | 0 | 31 | 0 | 38 |
| `terminal/kitty/graphics_exec.zig` | 53 | 6 | 16 | 2 | 77 |
| `terminal/kitty/graphics_image.zig` | 15 | 18 | 10 | 0 | 43 |
| `terminal/kitty/graphics_pixel.zig` | 0 | 0 | 6 | 0 | 6 |
| `terminal/kitty/graphics_storage.zig` | 26 | 1 | 50 | 4 | 81 |
| `terminal/kitty/graphics_unicode.zig` | 5 | 0 | 1 | 0 | 6 |
| `terminal/kitty/key.zig` | 3 | 0 | 2 | 0 | 5 |
| `terminal/kitty/windows.zig` | 0 | 0 | 6 | 0 | 6 |
| `terminal/lib.zig` | 0 | 0 | 1 | 0 | 1 |
| `terminal/main.zig` | 0 | 0 | 1 | 0 | 1 |
| `terminal/mem.zig` | 0 | 0 | 4 | 0 | 4 |
| `terminal/modes.zig` | 10 | 0 | 9 | 1 | 20 |
| `terminal/mouse.zig` | 1 | 0 | 2 | 0 | 3 |
| `terminal/osc.zig` | 1 | 0 | 7 | 0 | 8 |
| `terminal/osc/encoding.zig` | 0 | 0 | 1 | 0 | 1 |
| `terminal/osc/kitty_metadata.zig` | 0 | 0 | 1 | 1 | 2 |
| `terminal/osc/parsers.zig` | 0 | 0 | 1 | 0 | 1 |
| `terminal/osc/parsers/change_window_icon.zig` | 0 | 0 | 0 | 1 | 1 |
| `terminal/osc/parsers/change_window_title.zig` | 6 | 1 | 0 | 0 | 7 |
| `terminal/osc/parsers/clipboard_operation.zig` | 5 | 0 | 0 | 0 | 5 |
| `terminal/osc/parsers/color.zig` | 7 | 0 | 0 | 6 | 13 |
| `terminal/osc/parsers/hierarchical_context.zig` | 0 | 0 | 0 | 20 | 20 |
| `terminal/osc/parsers/hyperlink.zig` | 8 | 0 | 0 | 0 | 8 |
| `terminal/osc/parsers/iterm2.zig` | 18 | 0 | 0 | 1 | 19 |
| `terminal/osc/parsers/kitty_clipboard_protocol.zig` | 9 | 0 | 18 | 0 | 27 |
| `terminal/osc/parsers/kitty_color.zig` | 1 | 0 | 4 | 0 | 5 |
| `terminal/osc/parsers/kitty_desktop_notification.zig` | 50 | 0 | 3 | 5 | 58 |
| `terminal/osc/parsers/kitty_dnd_protocol.zig` | 1 | 0 | 4 | 0 | 5 |
| `terminal/osc/parsers/kitty_text_sizing.zig` | 0 | 0 | 0 | 9 | 9 |
| `terminal/osc/parsers/mouse_shape.zig` | 1 | 0 | 0 | 0 | 1 |
| `terminal/osc/parsers/osc9.zig` | 37 | 0 | 0 | 25 | 62 |
| `terminal/osc/parsers/program_status.zig` | 17 | 0 | 0 | 0 | 17 |
| `terminal/osc/parsers/report_pwd.zig` | 2 | 0 | 0 | 0 | 2 |
| `terminal/osc/parsers/rxvt_extension.zig` | 1 | 0 | 0 | 0 | 1 |
| `terminal/osc/parsers/semantic_prompt.zig` | 58 | 0 | 1 | 6 | 65 |
| `terminal/osc/parsers/unknown.zig` | 5 | 0 | 8 | 0 | 13 |
| `terminal/page.zig` | 3 | 0 | 66 | 0 | 69 |
| `terminal/parse_table.zig` | 3 | 0 | 1 | 0 | 4 |
| `terminal/paste.zig` | 0 | 0 | 1 | 0 | 1 |
| `terminal/ref_counted_set.zig` | 0 | 0 | 7 | 0 | 7 |
| `terminal/render.zig` | 31 | 3 | 11 | 18 | 63 |
| `terminal/search.zig` | 0 | 0 | 1 | 0 | 1 |
| `terminal/search/Thread.zig` | 0 | 0 | 1 | 0 | 1 |
| `terminal/search/active.zig` | 2 | 0 | 0 | 0 | 2 |
| `terminal/search/pagelist.zig` | 1 | 0 | 3 | 6 | 10 |
| `terminal/search/screen.zig` | 14 | 1 | 8 | 1 | 24 |
| `terminal/search/sliding_window.zig` | 14 | 0 | 12 | 0 | 26 |
| `terminal/search/terminal.zig` | 3 | 0 | 1 | 3 | 7 |
| `terminal/search/viewport.zig` | 3 | 0 | 3 | 0 | 6 |
| `terminal/sgr.zig` | 26 | 0 | 5 | 0 | 31 |
| `terminal/size.zig` | 0 | 0 | 5 | 0 | 5 |
| `terminal/size_report.zig` | 5 | 0 | 0 | 1 | 6 |
| `terminal/snapshot/checkpoint.zig` | 0 | 0 | 4 | 0 | 4 |
| `terminal/snapshot/continuation.zig` | 0 | 0 | 6 | 0 | 6 |
| `terminal/snapshot/envelope.zig` | 0 | 0 | 3 | 0 | 3 |
| `terminal/snapshot/grid.zig` | 0 | 0 | 15 | 0 | 15 |
| `terminal/snapshot/history.zig` | 0 | 0 | 5 | 0 | 5 |
| `terminal/snapshot/hyperlink.zig` | 0 | 0 | 8 | 0 | 8 |
| `terminal/snapshot/io.zig` | 0 | 0 | 1 | 0 | 1 |
| `terminal/snapshot/kitty.zig` | 0 | 0 | 23 | 0 | 23 |
| `terminal/snapshot/main.zig` | 0 | 0 | 1 | 0 | 1 |
| `terminal/snapshot/page.zig` | 0 | 0 | 24 | 0 | 24 |
| `terminal/snapshot/record.zig` | 0 | 0 | 11 | 0 | 11 |
| `terminal/snapshot/screen.zig` | 0 | 0 | 23 | 0 | 23 |
| `terminal/snapshot/snapshot.zig` | 5 | 0 | 10 | 7 | 22 |
| `terminal/snapshot/style.zig` | 0 | 0 | 7 | 0 | 7 |
| `terminal/snapshot/terminal.zig` | 0 | 0 | 12 | 0 | 12 |
| `terminal/stream.zig` | 40 | 8 | 8 | 41 | 97 |
| `terminal/stream_continuation.zig` | 0 | 0 | 5 | 6 | 11 |
| `terminal/stream_terminal.zig` | 103 | 10 | 21 | 24 | 158 |
| `terminal/style.zig` | 32 | 0 | 5 | 4 | 41 |
| `terminal/sys.zig` | 0 | 0 | 1 | 0 | 1 |
| `terminal/tmux.zig` | 0 | 0 | 1 | 0 | 1 |
| `terminal/tmux/control.zig` | 0 | 0 | 0 | 33 | 33 |
| `terminal/tmux/layout.zig` | 0 | 0 | 0 | 44 | 44 |
| `terminal/tmux/output.zig` | 0 | 0 | 0 | 46 | 46 |
| `terminal/tmux/viewer.zig` | 0 | 0 | 0 | 19 | 19 |
| `terminal/x11_color.zig` | 0 | 0 | 1 | 1 | 2 |
| `terminal/xt_checksum.zig` | 0 | 0 | 3 | 9 | 12 |
| **sum** | **1625** | **94** | **1238** | **1061** | **4018** |

## What this does not prove

- That `tsvt` matches Ghostty in the part of an `internal` or `absent` row that is not translated.
- That the C library matches Ghostty's C API: result codes, sized option structs, null pointers and the
  multi-call iterators. The Blood tests call the engine, never the C library.
- That the engine matches Ghostty in cases that Ghostty's tests do not cover.
- That a test with the same name checks the same things as the Ghostty test in every detail. The reason column
  names the places where a test checks less.
- That the translation is free of mistakes that a Ghostty expectation and an engine value would share.
- Speed. The run measures correctness only.
