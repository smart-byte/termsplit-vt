# Changelog

All notable changes to `@termsplit/terminal` are documented in this file.

## [Unreleased]

## [0.2.0] - 2027-01-02

### Added

- `Terminal` draws the images of the engine in the page (Kitty graphics), also in the scrollback and
  animated. The option `imageStorageLimit` sets the memory for them, 64 MiB by default; `0` turns them off.
- `Terminal` draws Sixel images in the same way.
- Kitty images arrive fast enough for video: a busy Apple M3 Max takes 3.3 GB of input per second in Node, for
  frames of 320x180 pixels.
- `VtTerminal` has `getGraphicsPlacements()`, `getImagePixels()`, `getImageRevision()` and `advanceImages()` for
  pages that draw images themselves, with `imageStorageLimit` in `VtTerminalConfig`.
- `Terminal` has `onNotification` (OSC 9 and OSC 777), `onProgress` (OSC 9;4) and `onWorkingDirectoryChange`
  (OSC 7). The option `clipboardProvider` lets programs write to the clipboard, read it, or both (OSC 52);
  without it they have no access, as before.
- `VtTerminal` has `takeEvent()`, `setClipboardAccess()` and `answerClipboard()` for the same.
- `Terminal` makes its scrollback take less memory once it got no new rows for five seconds: to about a third with
  characters beyond Latin-1, to less than half when every character has a color of its own. Pages that use
  `VtTerminal` call `compactScrollback()`.
- State sources can have `advanceImages()` for animated images.
- `VtTerminal.snapshot({ images: true })` keeps the images of the terminal.
- A click in the command line of a shell moves its cursor there, when the shell asks for it (OSC 133). The
  option `clickMovesCursor: false` turns it off.
- The option `kittyNotifications` takes the notifications of Kitty (OSC 99) with buttons, icons and urgency:
  `onNotification` has them as `kitty`, `onNotificationClose` tells when the program takes one back, and
  `notificationActivated()` and `notificationClosed()` answer it.
- The option `unknownSequences` with `onUnknownSequence` passes on OSC and APC sequences that the engine doesn't
  handle, for a protocol of your own. `VtTerminal` has `setReportedEvents()` for both.
- The option `windowsPty` for programs behind a pseudoconsole of Windows (ConPTY): a larger size takes no rows back
  from the scrollback, and keys such as Shift+Enter reach the programs. `VtTerminal` has `setWindowsPty()`, and
  `KeyEncoderOption` has `WIN32_INPUT`.
- `VtTerminal.resize()` takes points that move with their text, and `promptClick()` gives what to send for a
  click.

### Changed

- The engine is built with Blood 0.0.28 and optimized as a whole.
- Plain lines that scroll are written about twice as fast.
- A new size keeps the selection, and the text at the top of a view that is scrolled back. Before, another width
  cleared the selection, and the view showed other text. Streamed frames are as before.

### Fixed

- A new width no longer takes seconds when thousands of images are on rows with wide characters.
- A message (OSC 9) that begins with 5 or 12, such as `12 tests failed`, reaches `onNotification`. Before, it was
  lost, and with 12 the terminal took it for the start of a prompt.
- Clearing a line or the screen with a background color no longer colors the last cell of the line above when a
  wide character that did not fit there begins the cleared line.

## [0.1.0] - 2026-12-31

First public release, under the MIT License.

### Added

- Four entry points:
  - `@termsplit/terminal`: `Terminal`, `WebGPURenderer`, `CanvasRenderer`,
    `RenderCoordinator`, `IStateSource`, the addons `FitAddon`, `SearchAddon` and
    `LinkAddon`, search, links and text extraction. No WebAssembly.
  - `@termsplit/terminal/wasm`: the VT engine in the page: `createWasmTerminal`,
    `init`, `getEngine`, `VtEngine`, `VtTerminal`, `WasmStateSource`,
    `WasmKeyEncoder` and `createStateSource`.
  - `@termsplit/terminal/frames`: the streamed frame protocol: `FrameStateSource`,
    `ModeBits`, the binary and JSON frame decoders, the resource decoders and the
    wire types.
  - `@termsplit/terminal/surface`: `TerminalSurface` shows any number of terminals of
    `@termsplit/terminal/wasm` on one canvas, each as a view with its own place, order, clipping
    and font size. `TerminalSurfacePort` does the same for terminals in a worker. A canvas for each
    terminal stays the default; `docs/WEBGPU.md` says when one canvas pays and what it can't do.
- WebGPU renderer with one shared device, a bounded glyph atlas and a per-frame
  rasterization budget across panes, batched submission through
  `RenderCoordinator`, device-loss recovery and a Canvas 2D fallback.
  `prepareTerminalCanvasRead()` makes presentation canvases readable.
- The renderer draws box drawing characters, blocks, Braille, sextants and the octants of Unicode 16
  itself. Blocks end on device pixels, so neighbors join without a gap at every pixel ratio.
- Thousands of text colors at a time share the glyphs of the atlas.
- The renderer gets the rows of a terminal in the page from the engine as cells for the GPU, without
  an object for each cell.
- VT engine with Unicode 18.0.0 widths, grapheme clusters under mode 2027, OSC 4, 8, 10, 11
  and 12 colors and hyperlinks, the Kitty keyboard protocol, bracketed paste
  (mode 2004) and synchronized output (mode 2026), whose pictures appear in a `Terminal` when
  they are complete, or after a second. The engine parses OSC 52 and Kitty graphics, but the page
  does not expose them yet: no clipboard events and no image placements. OSC 133 prompt
  marks work: `jumpToPrompt` finds them on both backends.
- Frame protocol with incremental diffs, scroll snapshots, binary payloads,
  live palette changes and a conformance fixture for the bit layout.
- `screenReaderMode` option: the visible rows as text for screen readers, with
  polite announcements of new output. Off by default.
- `terminal.buffer` reads the text as xterm.js does. `getChars()`, `translateToString()` and the
  rows for screen readers return whole characters, with their combining marks or joined emoji.
- One-finger touch scrolling through the wheel path; a tap focuses the terminal and a drag does not.
- Ctrl+Shift+C and Ctrl+Insert copy the selection in Chromium, Firefox and WebKit while a selection
  exists, and Shift+Insert pastes where the browser does so. Shift+PageUp and Shift+PageDown scroll.
- Dead keys, Alt, shortcuts and the keypad, with Num Lock on or off, follow the keyboard layout.
- On Apple's systems Ctrl+V goes to the program, and Cmd with a character stays with the browser
  until a program switches on the Kitty keyboard protocol.
- A key that the handler of `attachCustomKeyEventHandler` refuses sends nothing.
- Keys follow the modes of the program: DECCKM, DECKPAM, DECBKM, 1035, 1036, xterm's
  modifyOtherKeys and the Kitty keyboard protocol. `VtTerminal.getKeyOptions()` returns them
  for `KeyEncoder.setOptions()`.
- `options.theme` can change at any time. Programs that ask for a color get the new one, and those
  that asked for it (mode 2031) hear of a change between dark and light. `VtTerminal.setColors()`
  does the same for a terminal without the widget.
- Programs can ask for sizes in pixels, and in-band size reports (mode 2048) follow the grid and the
  font. `VtTerminal.setCellSize()` sets the size of a cell for a terminal without the widget.
- A right click goes to a program that tracks the mouse and opens no menu; Shift opens it.
- Alt with a letter sends ESC before the letter while mode 1036 is on, which is the
  default in a new terminal. The text of an IME composition and its candidate window appear at the
  cursor.
- Pasted control characters that a program could act on are replaced with spaces,
  in bracketed and unbracketed paste. Unbracketed paste sends line feeds as carriage returns.
- `scrollToLine()`, `select()` and `selectLines()` count rows from the oldest scrollback row, as
  xterm.js does.
- Strict TypeScript declarations, checked under the `Bundler`, `Node16` and
  `NodeNext` module resolutions with `skipLibCheck: false`, for ESM and CJS.
