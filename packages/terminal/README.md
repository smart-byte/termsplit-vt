# @termsplit/terminal

> [!WARNING]
> **This is an early alpha and will change a lot, with no backward compatibility
> before 1.0.** Expect bugs, and pin the exact version.

A terminal widget for the browser with WebGPU and Canvas 2D renderers. The VT
engine runs in the page as WebAssembly, or the widget renders frames streamed
from another VT engine and ships no WebAssembly at all.

The engine, TermSplit VT, is written in the Blood programming language and
compiled to `wasm32-unknown-unknown`.

Four entry points let you pay only for what you use:

| Entry point                   | Ships WebAssembly?           | Exports                                                                                                                                                                 |
| ----------------------------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@termsplit/terminal`         | No                           | `Terminal`, `WebGPURenderer`, `CanvasRenderer`, `RenderCoordinator`, `IStateSource`, the addons `FitAddon`, `SearchAddon`, `LinkAddon`, search, links, text extraction. |
| `@termsplit/terminal/wasm`    | Yes, a separate `.wasm` file | Everything from the root entry, plus `createWasmTerminal`, `init`, `getEngine`, `VtEngine`, `VtTerminal`, `WasmStateSource`, `WasmKeyEncoder`, `createStateSource`.     |
| `@termsplit/terminal/frames`  | No                           | `FrameStateSource`, `ModeBits`, `decodeFrameUpdate`, the resource decoders and the wire types of the frame protocol.                                                    |
| `@termsplit/terminal/surface` | Uses the one of `/wasm`      | `TerminalSurface` and `TerminalSurfacePort`: many terminals of `@termsplit/terminal/wasm` on one canvas.                                                                |

```
 frame producer (any VT engine)                 in the page (WebAssembly)
          │                                              │
          │ FrameUpdate stream                           │ bytes
          ▼                                              ▼
 FrameStateSource                               VtEngine / VtTerminal
          │                                              │
          └──────────────── IStateSource ────────────────┘
                                 │
                                 ▼
             Terminal ─ WebGPURenderer / CanvasRenderer
             input · selection · search · links
                                 │
                             <canvas>
```

## Install

```sh
npm install --save-exact @termsplit/terminal@0.2.0
```

The package has no runtime dependencies. It ships ESM and CJS builds. The
declarations type-check with `skipLibCheck: false` under the `Bundler`,
`Node16` and `NodeNext` module resolutions. Node.js 22.12 or later is required
(see `engines`). The browser builds run in current Chromium, Firefox and WebKit.

## Quick start: the VT engine in the page

```ts
import { createWasmTerminal, FitAddon } from "@termsplit/terminal/wasm";

const term = await createWasmTerminal({
  cols: 80,
  rows: 24,
  renderer: "webgpu", // falls back to Canvas 2D when WebGPU is unavailable
  cursorBlink: true,
  theme: { background: "#111317", foreground: "#e6e3dc" },
});
term.open(document.getElementById("terminal")!);

// ptySocket is an open WebSocket to the PTY. A size change goes to the PTY as a JSON
// control message; the protocol is the one of examples/websocket-pty. The listener
// comes before fit(), so a fit that changes the size is sent too. A fit to 80 x 24,
// the size a new terminal starts with, sends nothing: send that size yourself.
term.onResize(({ cols, rows }) => ptySocket.send(JSON.stringify({ type: "resize", cols, rows })));
const fit = new FitAddon();
term.loadAddon(fit);
fit.fit();
fit.observeResize();

// Bytes from the PTY go straight into the VT engine. Binary frames must arrive as
// ArrayBuffer: with the default "blob", the Uint8Array below is empty.
ptySocket.binaryType = "arraybuffer";
ptySocket.onmessage = (e: MessageEvent) => term.write(new Uint8Array(e.data));

// Input goes to the PTY as UTF-8 bytes.
const textEncoder = new TextEncoder();
term.onData((data) => ptySocket.send(textEncoder.encode(data)));
```

The module loads once per page: `createWasmTerminal()` and `VtEngine.load()` share
it, and later calls reuse it. Terminals are independent of each other, but they share
the module's memory and its limit of 2^30 scrollback cells.

The `.wasm` file ships next to the JavaScript bundle. A bundler that resolves
`new URL("./termsplit_vt_wasm_bg.wasm", import.meta.url)` copies it: Vite, webpack
and Parcel do, and so do Next.js, Nuxt, Astro and SvelteKit. The development server
of Vite 7 moves the JavaScript away from the file unless `vite.config` has
`optimizeDeps: { exclude: ["@termsplit/terminal"] }`; Vite 8 works without that.
esbuild does not copy: put the file next to the bundle, or pass its URL to `init`.
In other setups, serve `termsplit_vt_wasm_bg.wasm` with the content type
`application/wasm` and pass its location:

```ts
import { init } from "@termsplit/terminal/wasm";

await init(new URL("/static/termsplit_vt_wasm_bg.wasm", location.href));
```

`init` also accepts the bytes, a `Response` or a `WebAssembly.Module`.

Bundlers do not copy the file for the CommonJS build of `@termsplit/terminal/wasm`.
That build looks for it next to the classic script that loads it, or else next to the
page. In a `type="module"` script, pass the URL to `init`.

## Quick start: streamed frames, no WebAssembly

```ts
import { FitAddon, Terminal } from "@termsplit/terminal";
import { FrameStateSource, type FrameUpdate } from "@termsplit/terminal/frames";

const state = new FrameStateSource(80, 24);
// The theme option does not color the cells of a streamed frame; the state source does.
state.setTheme({ r: 0xe6, g: 0xe3, b: 0xdc }, { r: 0x11, g: 0x13, b: 0x17 });
const term = new Terminal({
  state,
  renderer: "webgpu",
  theme: { background: "#111317", foreground: "#e6e3dc" },
});
term.open(document.getElementById("terminal")!);

// A fit that keeps the 80 x 24 of a new terminal reports nothing: send that size yourself.
term.onResize(({ cols, rows }) => transport.resize(cols, rows));
const fit = new FitAddon();
term.loadAddon(fit);
fit.fit();
fit.observeResize();

state.beginFrameStream();
transport.onFrame((update: FrameUpdate) => state.onFrame(update));
term.onTerminalKeyInput((key) => transport.sendKey(key));
term.onInputText((text) => transport.sendText(text));
term.onControlData((bytes) => transport.sendBytes(bytes));
state.onResyncRequest = () => transport.requestFullRedraw();
```

The wire contract is in [`docs/FRAME-PROTOCOL.md`](./docs/FRAME-PROTOCOL.md).
[`examples/frame-backend.ts`](./examples/frame-backend.ts) is a complete
integration with lazy scrollback and cleanup.

## WebGPU and multiple panes

`renderer: "webgpu"` selects the WebGPU renderer. When WebGPU is missing, the
terminal draws with the Canvas 2D renderer instead, and it recovers after a
lost device.

Panes in one document share a `GPUDevice`, a glyph atlas and a rasterization
budget. Panes that paint in the same animation frame share one GPU submission
through a `RenderCoordinator`; the shared one is used when `renderCoordinator` is
not set. Every frame paints the focused pane and at least one other. Once the
frame budget (`frameBudgetMs`, 1 ms by default) is used up, the rest paint in the
next frames.

Call `configureWebGPUResources({ atlasBytes, surfaceBytes })` before the first
terminal opens. The defaults are a 32 MiB atlas and a 128 MiB surface budget.
`atlasBytes` must hold at least one 4 MiB page; a smaller value throws a
`RangeError`. A pane that does not fit into `surfaceBytes` draws with Canvas 2D,
and `getGPUStatus().reason` then reads `"shared surface budget"`. See
[`docs/WEBGPU.md`](./docs/WEBGPU.md).

A page with hundreds of visible terminals can draw them on one canvas with
`TerminalSurface`. It only shows terminals: use `Terminal` for one that a person
works in. See [Many terminals on one canvas](./docs/WEBGPU.md#many-terminals-on-one-canvas).

## Keyboard, mouse, touch and clipboard

- Keys go to a hidden `<textarea>` inside the widget, and the VT engine encodes
  them the way the program asked for: the cursor key mode (DECCKM), the keypad
  mode (DECKPAM), the backarrow mode (DECBKM), the modes 1035 and 1036, xterm's
  modifyOtherKeys and the Kitty keyboard protocol. As in Ghostty, the keypad
  mode takes effect only after the program has switched mode 1035 off, which is
  on in a new terminal.
- By default, Ctrl+[, Ctrl+I and Ctrl+M send `CSI 91;5u`, `CSI 105;5u` and
  `CSI 109;5u`, as in Ghostty, so that a program can tell them from Escape, Tab
  and Enter. A program that knows only the old bytes sees no Escape for Ctrl+[.
  Send `\x1b` yourself from `attachCustomKeyEventHandler` if your users need it.
  Ctrl with a character that has no control code uses the same form: Ctrl+-
  sends `CSI 45;5u`. Ctrl+0, Ctrl+1 and Ctrl+9 type the digit.
- Alt with a character sends ESC followed by the character while mode 1036 is
  set, which a new terminal has, and the character alone otherwise. On Apple's
  systems, Option composes text instead: Option+B sends the character it
  produces (on a US layout, `∫`), and the page does not turn Option into Alt.
- The keypad types what the layout has on it, such as the comma of a German
  keyboard. On Windows and Linux it sends the cursor keys with Num Lock off, or
  with Shift held. A Mac has no Num Lock.
- Shift+PageUp and Shift+PageDown scroll through the scrollback. On the
  alternate screen, which has none, the program gets them.
- Text of an IME and of dead keys is sent as text once the browser has composed
  it. Until then it stands underlined at the cursor, and the program does not see
  it.
- Cmd+C is left to the browser, which copies the selection. Ctrl+Shift+C copies
  the selection while one exists, in Chromium, Firefox and WebKit. Without a
  selection the chord goes to the program like any other key: it sends
  `CSI 99;6u`, as in Ghostty, so that a program can tell it from Ctrl+C.
- Cmd+V on Apple's systems, and Ctrl+V and Shift+Insert elsewhere, are left to
  the browser, which pastes. On Apple's systems Ctrl+V goes to the program, as in
  other terminals there. Ctrl+Insert copies the selection while one exists.
- On Apple's systems a Cmd chord with a character, such as Cmd+R or Cmd+L, stays
  with the browser unless the program has switched on the Kitty keyboard
  protocol. Cmd with another key, such as Cmd+ArrowUp, goes to the program.
- Pasted text is sent with bracketed paste when the program has enabled it.
  Pasted control characters a program could act on become spaces: 0x00,
  0x03–0x05, 0x08, 0x0F, 0x11–0x13, 0x15–0x17, 0x1A–0x1C, 0x7F and U+009B. ESC
  is among them, so a pasted end marker cannot close the bracketed-paste
  envelope. Without bracketed paste, a line feed is sent as a carriage return.
- Mouse reporting covers X10, VT200, button-event, any-event, SGR and SGR-pixel
  modes. While a program tracks the mouse, a right click goes to it and opens no
  menu. With Shift held the mouse selects text and opens the menu as usual. X10
  and VT200 reports carry each value in one byte. A value above 127 does not
  survive a string transport such as `ptySocket.send(data)`, because the string
  is sent as UTF-8. Programs that need columns or rows above 95 ask for SGR
  (mode 1006), which has no such limit.
- Touch: one finger scrolls the scrollback. In a program that asked for mouse
  events, or on the alternate screen, the finger does what the wheel does
  there. A tap focuses the terminal; a drag that scrolls does not. Touch does
  not select text.

### Leaving the terminal with the keyboard

Tab and Shift+Tab go to the program. People who use only the keyboard need
another key to leave the terminal, so choose one that your programs do not need,
and tell your users about it:

```ts
import { createWasmTerminal } from "@termsplit/terminal/wasm";

const term = await createWasmTerminal({ cols: 80, rows: 24 });
term.open(document.getElementById("terminal")!);
term.attachCustomKeyEventHandler((event) => {
  if (event.key !== "F6") return true;
  event.preventDefault();
  document.getElementById("after-the-terminal")?.focus();
  return false; // The program does not get the key.
});
```

## Links

Ctrl-click (Cmd-click on macOS) on an `http` or `https` URL, or on an OSC 8
hyperlink, calls `urlLinks.activateHandler` with the URI and the mouse event.
These clicks belong to links also while a program tracks the mouse. To give them
to the program, pass `disableDefaultAddons: ["links"]`, which turns the link addon
off. Without a handler nothing opens and the console shows a warning. The package
installs no opener by itself. To open links in a new tab, pass the stock
handler:

```ts
import { createBrowserLinkHandler, createWasmTerminal } from "@termsplit/terminal/wasm";

const term = await createWasmTerminal({
  urlLinks: { activateHandler: createBrowserLinkHandler() },
});
```

`createBrowserLinkHandler()` opens only `http` and `https` URIs, in a new tab,
without an opener reference. Its options change the target, the window features
or the allowed schemes.

## Text

Character widths follow Unicode 18.0.0. Grapheme clustering is controlled by
mode 2027, which is off by default. Emoji sequences such as 👩‍💻 are drawn as one
two-cell glyph only while a program has set `CSI ? 2027 h`. With the mode off,
each code point of the sequence takes its own cells.

## Colors

`term.options.theme = { background: "#ffffff", foreground: "#1b1b1b" }` changes the
colors at any time, also after `open()`. Assign a new object: a change inside the
old one goes unnoticed. A color that the new theme leaves out is the default one
again, and a color that a program has set (OSC 4, 10, 11 and 12) stays until the
program resets it. Programs that asked for it (mode 2031) hear when the background
changes between dark and light. Streamed frames ignore the `theme` option for their
cells: pass the colors to the state source with `state.setTheme(foreground,
background, ansi?)`, where each color is an `{ r, g, b }` object.

## What programs can use

Colors and text styles, their own palette (OSC 4, 10, 11 and 12), hyperlinks
(OSC 8), the title (`onTitleChange`), the bell (`onBell`), the alternate screen,
bracketed paste, synchronized output, mouse reports, sizes in CSS pixels
(`CSI 14 t`, `CSI 16 t` and mode 2048) and the Kitty keyboard protocol. When a
shell marks its prompts (OSC 133), `jumpToPrompt(-1)` scrolls to the previous
one, and a click in the command line moves the cursor there if the shell asks for it
(`clickMovesCursor: false` turns that off). A picture in synchronized output (mode 2026) appears when it is complete,
or after a second. A new size or font size paints at once, also while a program
is between `CSI ? 2026 h` and `l`, so that picture can be unfinished.

Images (Kitty graphics) in PNG or as plain pixels appear under or over the text, and Sixel
images under it, also in the scrollback, and through placeholder cells on the screen.
Animations run by themselves.
Each of the two screens keeps `imageStorageLimit` bytes of them, 64 MiB unless you set
the option, at most 160,000,000; images that are placed nowhere go first, then the oldest, and `0` turns
images off. An image is measured in CSS pixels, so a display with a higher density draws it larger than its
own pixels.
Images that only exist as a file or in shared memory of the program's machine are
refused. `VtTerminal.snapshot({ images: true })` keeps images; without the option they are
left out. A `TerminalSurface`, a group of terminals and a `VtTerminal` without
`imageStorageLimit` have none.

Messages for the user (OSC 9 and OSC 777), progress (OSC 9;4) and the working directory
(OSC 7) come as `onNotification`, `onProgress` and `onWorkingDirectoryChange`. They carry
text of the program: show it as text, never as HTML.

Kitty's notifications (OSC 99) have an id, buttons, icons and an urgency, and they can
tell the program what the user did. The option `kittyNotifications` turns them on and says
what your page can do with them:

```ts
import { createWasmTerminal } from "@termsplit/terminal/wasm";

const term = await createWasmTerminal({
  kittyNotifications: { reportClick: true, reportClose: true },
});

term.onNotification(({ title, body, kitty }) => {
  const shown = new Notification(title, { body, tag: kitty?.id || undefined });
  shown.onclick = () => {
    if (kitty?.focusOnClick) term.focus();
    if (kitty?.reportClick) term.notificationActivated(kitty.id);
  };
  shown.onclose = () => {
    if (kitty?.reportClose) term.notificationClosed(kitty.id);
  };
});
```

For a protocol of your own, set `unknownSequences` to the most bytes of a sequence that
you need: every OSC and APC that the engine doesn't handle then comes as
`onUnknownSequence`. Any program can send one, so check what it holds.

On Windows, set `windowsPty: true` when the programs run behind ConPTY, as with node-pty. A larger
window then takes no lines back from the scrollback, which ConPTY couldn't follow. If ConPTY asks for
it (mode 9001), programs also hear of keys such as Shift+Enter and Ctrl+Enter that have no bytes of
their own.

Programs reach the clipboard (OSC 52) only through the option `clipboardProvider`, and
only as far as you give it methods:

```ts
import { createWasmTerminal } from "@termsplit/terminal/wasm";

const term = await createWasmTerminal({
  clipboardProvider: {
    // vim, tmux and others copy this way, also over ssh.
    writeText: (_selection, text) => navigator.clipboard.writeText(text),
    // Leave this out unless every program in the terminal may see what the user copied.
    readText: () =>
      confirm("Let the program read the clipboard?") ? navigator.clipboard.readText() : "",
  },
});
```

Whatever prints to the terminal can ask, such as a file shown with `cat` or a program on
another computer. A text that it copies can hold a command that runs when the user pastes
it somewhere else. Browsers refuse `writeText()` at times, for example without a recent
click or key press; the error goes to `onListenerError`.

The engine also understands drag and drop (OSC 72) and the clipboard protocol of Kitty
(OSC 5522), but this package does not pass them on yet.

## Screen readers

`screenReaderMode: true` mirrors the rows on screen as text in a list, and it
announces new output through a polite live region. The mirror refreshes at most
ten times a second. When the screen scrolls, only the rows that are new are
announced. When more than 20 new rows appear at once, the live region says that
there is too much output and the user reads the list instead. A terminal with 20
rows or fewer announces what is on screen, also when more has scrolled by. The option
can be switched at runtime through `terminal.options`; while it is off, the
widget adds no nodes for it.

## Content Security Policy

The widget runs without `eval`, without inline scripts and without workers
created from `blob:` URLs. A page with a strict policy needs:

```
script-src 'self' 'wasm-unsafe-eval';
connect-src 'self';
```

- `'wasm-unsafe-eval'` lets the browser compile the WebAssembly module. Without
  it, `init()` rejects.
- `connect-src` must allow the origin that serves the `.wasm` file, because the
  module is loaded with `fetch`. `init()` rejects when `connect-src` is present
  and excludes that origin, or, without `connect-src`, when `default-src` does.
- The frame entry point (`@termsplit/terminal/frames`) does not load the
  module, so pages that use only it need neither directive.

## Limits

The widget and its WebAssembly module reject values outside these limits with
an error:

| Input                             | Limit            |
| --------------------------------- | ---------------- |
| Columns                           | 1 to 4,096       |
| Rows                              | 1 to 2,048       |
| Cells per grid (columns × rows)   | 1,048,576        |
| Scrollback rows                   | up to 10,000,000 |
| Bytes per `VtTerminalGroup.write` | 67,108,864       |
| Terminals per `VtTerminalGroup`   | 16,384           |
| Cells per `VtTerminalGroup`       | 4,194,304        |

`TERMINAL_RUNTIME_LIMITS` exports the limits of the widget, without the three of
`VtTerminalGroup`.

A canvas side is at most 16,384 device pixels (the CSS size times the device pixel
ratio), and a canvas holds at most 33,554,432 device pixels. With cells of 9 by 17
pixels at a device pixel ratio of 1, one side alone allows 963 rows, or 1,818 columns
beside the scrollbar's 16 pixels. Beyond these limits `open()` throws.

`write()` accepts input of any length, and it splits large input internally.
It is synchronous: the call returns after the engine has parsed the input, so a
large write blocks the page for that time. Feed large output in pieces, for
example one WebSocket message at a time. A few KiB that copy the whole screen or
a large image again and again can take seconds. If you show output that you do
not trust, run the engine in a worker.

Cell metrics are measured when a terminal opens. A web font that loads later
does not change them by itself, so measure the cells again when it has loaded,
then fit the grid to the new size. The browser downloads a web font only when the
page uses it, and the canvas alone does not count, so load the face explicitly:

```ts
import { createWasmTerminal, FitAddon } from "@termsplit/terminal/wasm";

const term = await createWasmTerminal({ fontFamily: '"Web Mono", monospace' });
const fit = new FitAddon();
term.loadAddon(fit);
term.open(document.getElementById("terminal")!);
fit.fit();

await document.fonts.load('15px "Web Mono"');
term.renderer?.remeasureFont();
fit.fit();
```

## Memory

These figures are the WebAssembly memory that one more terminal adds to the
engine, measured in Node.js:

| Terminal content                                       | Memory per terminal |
| ------------------------------------------------------ | ------------------- |
| 80 × 24, empty                                         | about 2.8 KB        |
| 80 × 24, eleven words in each row, in seven colors     | about 8.6 KB        |
| 80 × 24, every cell in a color of its own              | about 90 KB         |
| 80 × 24, 10,000 scrollback rows of 49 plain characters | about 700 KB        |

Rows with other characters, such as Chinese or emoji, take more at first. Once
the scrollback got no new rows for five seconds, `Terminal` makes it smaller in the background, and
10,000 such rows take about a third of that. With `VtTerminal`, call
`compactScrollback()` yourself.

The figures do not include the JavaScript objects around a terminal, such as the
renderer and the state source. The test
[`memory-per-terminal.test.ts`](https://github.com/smart-byte/termsplit-vt/blob/main/packages/terminal/__tests__/memory-per-terminal.test.ts)
has the exact contents and checks the figures against bounds.

All terminals of a page share the memory of one module. It starts with about
1.4 MB, grows by an eighth of its size at a time, at most by 64 MiB, and never shrinks. Each live terminal counts
with the most that it may keep, its columns × its `scrollback` rows, and together
they may reach 2^30 cells: 1,342 terminals of 80 columns with the default of
10,000 rows, and more with a smaller `scrollback`. Above that limit a new
terminal, a resize or a restore throws, and above 3 GiB of memory output throws
too.

Call `free()` on a `VtTerminal` or `VtTerminalGroup` that you made yourself as
soon as you are done with it. Otherwise its memory waits for the garbage
collector. `Terminal.dispose()` does this for a widget.

## Testing your application

The widget measures and draws text on a canvas, so test it in a real browser:
jsdom does not draw. What a program shows can be tested without one, because the
engine also runs in Node.js:

```ts
import { VtEngine } from "@termsplit/terminal/wasm";

const engine = await VtEngine.load();
const terminal = engine.createTerminal(80, 24);
terminal.write("\x1b[1mready\x1b[0m\r\n");
const row = terminal.getLine(0) ?? [];
const text = row.map((_, column) => terminal.getGraphemeString(0, column)).join("");
console.log(text.trimEnd()); // ready
terminal.free();
```

## Documentation and examples

- [`examples/`](./examples/): runnable browser demos and integration snippets.
- [`docs/WEBGPU.md`](./docs/WEBGPU.md): renderer architecture, budgets, sharing, fallback and canvas capture.
- [`docs/FRAME-PROTOCOL.md`](./docs/FRAME-PROTOCOL.md): the frame wire format (`@termsplit/terminal/frames`).
- [`docs/MIGRATION.md`](./docs/MIGRATION.md): moving from `xterm.js` or `ghostty-web`, and the `0.x` compatibility policy.
- [`CONTRIBUTING.md`](./CONTRIBUTING.md): development, tests and building the WebAssembly module.

## Building from source

The WebAssembly module is built from the Blood sources in the repository.
Building it needs the Blood compiler 0.0.28 (the version pinned in
`blood/workspace.blood`), `clang` and `wasm-ld` of LLVM 22, named by `BLOOD_CC` and
`BLOOD_WASM_LD`, and Binaryen (`wasm-opt`, a dev dependency of this package). See
[`CONTRIBUTING.md`](./CONTRIBUTING.md).

```sh
export BLOOD_CC=/path/to/llvm-22/bin/clang BLOOD_WASM_LD=/path/to/llvm-22/bin/wasm-ld
(cd ../../blood && blood pkg fetch)
pnpm install
pnpm build:all
pnpm verify:wasm
pnpm test
pnpm typecheck
```

## License

MIT. See [`LICENSE`](./LICENSE) and [`NOTICE`](./NOTICE), which has the notices
of everything named here:

- The renderer is derived from
  [`coder/ghostty-web`](https://github.com/coder/ghostty-web) (MIT).
- The engine is the Blood port of our Rust engine, which began as a port of the
  terminal core of [Ghostty](https://github.com/ghostty-org/ghostty) (MIT). It
  still adapts parts of Ghostty's code and tables, among them key tables from
  [foot](https://codeberg.org/dnkl/foot) (MIT).
- It contains Unicode 18.0.0 data (Unicode License v3), rules from
  [uucode](https://github.com/jacobsandlund/uucode) (MIT), the color names of
  X11 (X11 license), and parts of
  [Blood](https://github.com/anomalyco/blood) (MIT).
