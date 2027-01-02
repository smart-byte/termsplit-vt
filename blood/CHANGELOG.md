# Changelog

All notable changes to TermSplit VT for Blood are documented in this file. The engine packages are
`tsvt` (Blood), `tsvt-c` (C library, `capi/`), `tsvt-wasm` (browser module, `wasm/`) and
`tsvt-examples`. The npm package `@termsplit/terminal` has its own changelog in `packages/terminal`.

## [Unreleased]

## [0.2.0] - 2027-01-02

### Added

- `Terminal.images_above` lists images in the scrollback, too, for a renderer that scrolls back, and
  `Terminal.all_placeholder_images` those of placeholder cells on the whole screen at once.
- The browser module passes on images and their animations: `imagePlacements`, `imageInfo`, `imagePixels` and
  `advanceImages`. Images are off unless `WasmTerminal` is created with memory for them.
- The browser module passes on notifications, progress, the working directory and clipboard requests (OSC 52):
  `takeEvent`, `setClipboard` and `answerClipboard`.
- `Host.clipboard_query` turns on `Event.ClipboardQuery` (OSC 52) without offering programs the Kitty
  clipboard protocol, as `clipboard_read` does.
- `Terminal.compact_scrollback`, `tsvt_compact_scrollback` in the C library and `compactScrollback` in the browser
  module make the scrollback take less memory, for an application to call when there is no output: 10,000 rows
  of mixed Unicode text shrink from 5.1 to 1.5 MB, and rows with a color for every character from 3.9 to
  1.6 MB.
- Snapshots can hold images: `Terminal.snapshot(mut out, true)`, `tsvt_snapshot_with_images` and
  `WasmTerminal.snapshot(true)`. `Terminal.images_bytes` tells how much memory they take.
- Images in files and shared memory: with `Host.image_files` (`TSVT_CAN_READ_IMAGE_FILES` in the C library) the
  terminal asks for the bytes with `Event.ImageFile`, and `answer_image_file` takes them. Without it they are
  refused as before. The engine itself opens no files.
- `Terminal.resize_with_points` and `tsvt_resize_with_points` keep a selection, or the place of a view, on its
  text when a resize rewraps it; `resize` of the browser module takes the points, too.
- `Terminal.prompt_above` and `prompt_below` find the prompts of the shell (OSC 133) for a view that jumps, and
  `prompt_click_encode` writes what moves the cursor of the shell to a click. The C library has
  `tsvt_prompt_above`, `tsvt_prompt_below` and `tsvt_prompt_click_encode`, the browser module `promptClick`.
- Notifications of Kitty (OSC 99) with buttons, icons, urgency and answers: `Host.notifications` turns on
  `Event.KittyNotification` and `Event.CloseNotification`, and `Terminal.notification_activated` and
  `notification_closed` answer the program. The C library has `tsvt_set_notifications`,
  `tsvt_notification_activated` and `tsvt_notification_closed`, the browser module `setEvents`,
  `notificationActivated` and `notificationClosed`. Without it they are ignored as before.
- `Host.unknown_bytes` turns on `Event.UnknownSequence` for OSC and APC sequences that the engine does not
  handle: `tsvt_set_unknown_sequences` in the C library, `setEvents` in the browser module.
- Sixel images, with the modes 80 (Sixel display) and 8452, the sizes and colors that XTSMGRAPHICS reports, and `4` in
  the answer to DA1. They come with the other images, and are on when the application takes images and has set the
  size of a cell.
- For Windows: `KeyOptions.win32_input` sends keys as the records of a Windows console (`tsvt_key_encode_win32` in the
  C library), and without `Host.resize_pulls_scrollback` (`tsvt_set_resize_pulls_scrollback`) a resize takes no rows
  back from the scrollback, which a pseudoconsole (ConPTY) cannot follow. Mode 9001, with which a console asks for the
  records, is stored and reported. The browser module has both as `setWindowsPty`.

### Changed

- The engine is built with Blood 0.0.28.
- The C library and the browser module are built with `--lto full`. The default splits a program into pieces
  that are optimized apart, which costs speed.
- Uncompressed images sent through the Kitty graphics protocol arrive four times as fast: a busy Apple M3 Max
  takes 5.7 GB of input per second instead of 1.4, and 3.3 with the browser module in Node, for RGBA frames of
  320x180 pixels in parts of 4,096 characters. Compressed pixels need 23 % fewer instructions, and PNG files 5 %.
- Plain lines that scroll need up to half as many instructions, and in writes of 64 KiB a sixth when most of them
  are never seen.
- The browser module checks its memory before every 64 KiB of a write instead of every 4 KiB, as long as it holds
  less than 1 GiB.
- `Terminal.write` and `tsvt_write` also stop early after about 10 ms of sequences that are slow for their
  length, such as copies of the whole screen or of large images. Before, 64 KiB of them could take over 20
  seconds. Callers that pass the unused rest again, as they had to before, need no change.
- Colors and links that were chosen to collide in a hash table no longer make every further one slow.

### Fixed

- A new width no longer takes seconds when thousands of images are on rows with wide characters: it compared every
  cell of such a row with every image.
- The VT form and `replay` keep the byte DEL in hyperlinks, titles and directories. A link that had nothing
  else was lost in the copy.
- Copying rectangles (DECCRA) whose cells have many background colors no longer adds to the colors that a terminal
  keeps without limit.
- A message (OSC 9) that begins with 5 or 12, such as `12 tests failed`, is a notification. Before, it was lost, and
  with 12 the terminal took it for the start of a prompt.
- Clearing a line or the screen (EL, ED) with a background color no longer colors the last cell of the line above
  when a wide character that did not fit there begins the cleared line.

## [0.1.0] - 2026-12-31

First public version, under the MIT License. `provenance.json` gives the origin of every file.

### Added

- `tsvt`: the terminal engine. Parser, screen with scrollback and reflow, colors and palettes,
  Unicode 18.0.0 widths and grapheme clusters, mode 2027, shell marks (OSC 133), hyperlinks (OSC 8),
  clipboard (OSC 52 and OSC 5522), Kitty drag and drop (OSC 72), Kitty graphics with PNG and
  animation, Kitty keyboard and multiple-cursor protocols, the Glyph Protocol, status and resume reports of
  programs (OSC 7501 and OSC 7577), rectangle operations, selection and search, snapshots, and the encoders
  for keys, mouse, paste and focus.
- `tsvt-c`: the C library, with `tsvt.h`, a static and a shared library, and tests under
  AddressSanitizer and UndefinedBehaviorSanitizer.
- `tsvt-wasm`: the browser module, which `@termsplit/terminal` ships.
- `tsvt-examples`: eleven programs, each run by a test that checks its output: a first program, first text on
  a screen, a stream fed in pieces, drawing with damage, a new size, colors, images, input encoders, selection
  and search, snapshot and restore, and a `/bin/sh` script on a pseudo-terminal.
- Documentation: the embedding guide `blood/README.md`, the notices in `THIRD_PARTY_NOTICES.md` and
  the origin of every file in `provenance.json`.
