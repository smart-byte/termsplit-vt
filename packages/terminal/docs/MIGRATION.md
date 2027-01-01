# Migration guide & stability policy

## Migrating from `ghostty-web`

`@termsplit/terminal` is derived from `coder/ghostty-web` and was then
rewritten around the TermSplit VT engine, a WebGPU renderer,
and the pluggable `IStateSource` seam.

| `ghostty-web`                                  | `@termsplit/terminal`                                                                      |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `import { init, Terminal } from "ghostty-web"` | `import { createWasmTerminal, init, getEngine, Terminal } from "@termsplit/terminal/wasm"` |
| `Ghostty.load()`                               | `VtEngine.load()`                                                                          |
| `getGhostty()`                                 | `getEngine()`                                                                              |
| `GhosttyTerminal`                              | `VtTerminal`                                                                               |
| `GhosttyCell`                                  | `TerminalCell`                                                                             |
| `new Terminal({ ghostty })`                    | `new Terminal({ engine })` (or `await createWasmTerminal(...)`)                            |
| `CanvasRenderer` only                          | `renderer: "webgpu"` (automatic Canvas 2D fallback) or `renderer: "canvas"`                |

Key behavioral upgrades over `ghostty-web`:

- **TermSplit VT engine**: a Blood engine compiled to `wasm32-unknown-unknown`, with Unicode 18.0.0 width and grapheme clustering (mode 2027), typed `Bell`/`TitleChanged` effects, OSC 12 cursor color overrides, and native snapshots.
- **Explicit backend selection**: `new Terminal(...)` requires either `{ engine }` (WASM) or `{ state }` (custom `IStateSource` or `FrameStateSource` from `@termsplit/terminal/frames`).
- **Separate `.wasm` asset**: the WASM binary is a file next to the JS bundle, so the browser can compile it while it downloads.

The rows that `scrollToLine`, `select` and `selectLines` take are buffer rows: row 0 is the oldest row of the
scrollback, not the top of the screen.

## Migrating from `xterm.js`

`@termsplit/terminal` preserves xterm.js-familiar lifecycle and addon patterns:

- `term.open(element)`, `term.write(data)`, `term.resize(cols, rows)`, `term.dispose()`
- `term.onData`, `term.onResize`, `term.onTitleChange`, `term.onBell`, `term.onSelectionChange`
- `term.buffer.active.getLine(y)`, `term.loadAddon(new FitAddon())`, `SearchAddon`, `LinkAddon`, `term.registerLinkProvider(...)`

Key differences from `xterm.js`:

1. **Async WASM initialization**: use `await createWasmTerminal(opts)` (or `await init()` then `new Terminal({ engine: getEngine(), ...opts })`).
2. **Synchronous `write()`**: `term.write(bytes)` parses the bytes in WebAssembly before it returns; rendering is coalesced per animation frame. Call `open()` first: before it, `write()` throws instead of keeping the text.
3. **WebGPU instead of WebGL addon**: enable GPU rendering via `renderer: "webgpu"` (no separate WebGL addon package needed).
4. **Built-in default addons**: `open()` loads `SearchAddon` and `LinkAddon`, so do not load them again. `disableDefaultAddons: ["search", "links"]` leaves them out.
5. **Search**: the methods are on the terminal, not on the addon: `term.search.findNext(text, options)`, `findPrevious` and `clearDecorations`.
6. **Links**: a Ctrl-click (Cmd-click on macOS) calls the handler that you pass as `urlLinks: { activateHandler }`. `createBrowserLinkHandler()` returns one that opens a new tab, as `WebLinksAddon` does.
7. **No serialize addon**: the widget cannot write its state as escape sequences. The engine can save and restore it in a binary form: `VtTerminal.snapshot()` and `restoreSnapshot()`, for a terminal made with `getEngine().createTerminal()`.
8. **Keys**: Ctrl+Shift with a letter reaches the program as `CSI … u`, for example `CSI 97;6u` for Ctrl+Shift+A. xterm.js
   sends nothing for it. Ctrl+Shift+V pastes on Windows and Linux, and Ctrl+Shift+C copies while something is selected;
   neither reaches the program.
9. **Members that do not exist**: `markers`, `modes`, `parser`, `dimensions`, `refresh`, `registerMarker`,
   `registerDecoration`, `registerCharacterJoiner`, `deregisterCharacterJoiner`, `clearTextureAtlas`, `onLineFeed`,
   `onWriteParsed`, `onDimensionsChange`, and `onBinary` (mouse reports in the oldest formats come through `onData`, see
   the README). `unicode.activeVersion` cannot be changed: the engine always uses Unicode 18.0.0.
10. **Options**: `cols`, `rows`, `allowTransparency`, `convertEol`, `cursorBlink`, `cursorStyle`, `disableStdin`,
    `fontFamily`, `fontSize`, `lineHeight`, `screenReaderMode`, `scrollback`, `smoothScrollDuration` and `theme` exist
    under the same names. JavaScript code that sets any other option of xterm.js gets no error, and the option does
    nothing: `fontWeight`, `letterSpacing`, `minimumContrastRatio`, `macOptionIsMeta`, `rightClickSelectsWord`,
    `wordSeparator`, `tabStopWidth`, `windowOptions`, `linkHandler` and others.
11. **Images**: Kitty graphics need no addon; `imageStorageLimit` sets the memory for them. Sixel and the image
    protocol of iTerm2 are not supported.
12. **Clipboard access by programs (OSC 52)**: needs no addon. Give the provider of `@xterm/addon-clipboard` as the option
    `clipboardProvider`; without it programs have no access. The addon uses the clipboard of the browser when it gets
    no provider.
13. **External VT / frame streaming**: if your VT runs on a server or native host, import `Terminal` from `@termsplit/terminal` and `FrameStateSource` from `@termsplit/terminal/frames` to ship zero WASM to the browser.
14. **`clear()`**: erases the whole screen, the prompt line included, and keeps the scrollback. xterm.js keeps the prompt
    line and drops the scrollback.
15. **`onKey`**: gives the `key` of the DOM event, such as `ArrowUp` or `Shift`, and also fires for keys that only
    press a modifier. xterm.js gives the characters that it sent.
16. **`findNext()` and `findPrevious()`**: highlight the match and scroll to it, but select nothing, so `getSelection()`
    stays empty.
17. **`scrollback`**: `open()` reads the option. Changing it later has no effect.
18. **`buffer.normal` and `buffer.alternate`**: only the active buffer can be read. The other one is empty, with length 0.

## Versioning & compatibility policy (`0.x`)

- Before `1.0`, any release may break the API and the wire formats. Pin the
  exact version, and read `CHANGELOG.md` before you update.
- The frame decoder refuses frames with another `FRAME_SCHEMA_VERSION`, so they
  are never misread.
