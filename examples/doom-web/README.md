# Doom on 64,000 terminals in the browser

`index.html` runs Doom so that every pixel of the 320×200 picture is a pseudo-terminal
of a small Linux that runs in the page. Eleven Linux machines run in workers: ten hold
the terminals, one plays Doom. Each terminal is read by a complete terminal engine
(`@termsplit/terminal`, WebAssembly). The picture is one `TerminalSurface` of the package with a
view for each terminal, on WebGPU.

`widgets.html` is a smaller demo with up to 1,000 terminal widgets, for browsers that cannot run
the wall: the wall links to it when it refuses. It loads `doom.wasm` and the game data after its
Play button, and uses no kernel. It refuses phones and tablets like the wall.

## The wall (`index.html`)

- Nothing is downloaded before the visitor chooses. "Play" starts a new game,
  "Watch the demo" starts Doom's demo loop. `?lang=de` gives every page in German. The links
  between the pages keep the language, and each page has a link to its other one.
- `?renderer=typescript` draws with the terminal renderer of the package instead: one picture whose
  cells are the terminals. The wall also does so when a surface cannot start.
- `?pixels=every` writes every pixel each picture, not only the changed ones.
- `?machines=N&megabytes=M` sets the number of machines and the memory of each in MB. The
  64,000 terminals need 2,880 MB in all (ten machines of 288 MB, the default), so with fewer
  machines each one holds more and needs more memory: the memory of a machine is at least
  2,880 / N MB, and at most 1,024 MB, which is the largest memory the kernel's module declares.
  Fewer than 3 machines do not fit that, so N is 3 to 32 (default 10). Without `megabytes`
  the memory follows from N; a value that is lower than the need is raised to it. `?workers=N`
  sets the number of engine workers (1 to 64). A value that is not a number gives the default;
  a number outside the range is clamped to it (`src/options.ts`).
- `?server` runs on the native server of `examples/doom-pty` instead of the machines.
- Keys: arrows or WASD move, F or Ctrl fires, Space opens, Shift runs, Esc opens the menu.
  Tab is Doom's automap while the page has the focus. `F6` moves to the controls. The page names
  only F, because Ctrl+W closes the tab in most browsers on Windows and Linux.
- `M` or the button in the bar lets the mouse steer (`requestPointerLock`): it turns the player and its left button
  fires. Esc ends that, and a click opens a pixel again. Doom aims up and down by itself, and its Options menu has the
  sensitivity.
- A click on a pixel opens its terminal (edit mode): its state, size, the last bytes read,
  and the sizes, Freeze, Run a shell, Run Doom and Reset buttons. Esc leaves the terminal;
  Ctrl+[ sends Escape to the program in it: the page sends it itself unless the program uses
  the Kitty keyboard protocol, and then the engine sends its CSI u sequence. Without a mouse,
  the Column and Row fields in the bar open a pixel: type its coordinates, then Enter.
- At most 16 terminals stay open at once. A terminal with no program that was only looked
  at closes when another pixel is selected.
- A hidden tab takes no pictures: the machines wait until the page is visible again.
- The wall needs a browser on a computer with WebGPU (and a graphics adapter), WebAssembly
  JSPI, cross-origin isolation (`Cross-Origin-Opener-Policy: same-origin`,
  `Cross-Origin-Embedder-Policy: require-corp`) and about 4 GB of memory. Chrome and
  Edge have JSPI since version 137, Safari since 27, Firefox since 153. The wall was tested
  in Chrome 159, in Firefox 162 and in the WebKit of Safari 27.3 on macOS. A browser that
  lacks something is refused with a text that names it. So are phones, tablets, and browsers
  that report less than 8 GB of memory.
- Every machine compiles the kernel for itself. Workers that share one compiled module crash
  WebKit 27.2 in most runs.
- Typed text reaches the machines in the order it was typed. A machine that reads nothing
  for 30 s ends the wall with a text.
- A failed download says what to do: the server did not offer the file, the transfer did
  not finish or stalled for 20 s, or the file is damaged. "Try again" starts it over. A
  failure after the game started ends the wall with a text and a "Try again" button.
- Doom's quit (Esc, Up, Enter, Y) ends the game: the page says "Doom has ended." and offers a
  new game ("Start again" reloads the wall; "Play again" restarts the demo). In this build the
  quit traps in `I_Quit`, because it calls the exit functions through a pointer of another
  signature, which WebAssembly refuses to call; the page treats that trap and the exit line of
  `tab.c` the same way.
- A second tab of the same browser is refused once the first one plays.
- The page plays no sound.
- Downloads: `freedoom1.wad.gzip` (Freedoom 0.13.0, 10,278,523 bytes packed, 28,795,076
  unpacked) and `linux.wasm.gzip` (1,444,600 bytes packed, 3,352,049 unpacked), each checked
  by its size and SHA-256. The build reads the sizes, hashes and packed sizes from
  `assets/files.json` and fails when a packed file is missing or has another size. The
  packed files are served without `Content-Encoding`, with the `_headers` of the kernel
  build beside them; a server that adds one works too, without a check of the length. The start screen says "about 12 MB": both packed files and the
  gzip size of the terminal engine module, computed at build time. The progress bar
  counts the two packed files of that total; the engine loads after them.
- The demo says "about 11 MB": the game data, the gzip size of `doom.wasm` and the gzip
  size of the engine module. `doom.wasm` is pinned at build time by its size and
  SHA-256 and checked after the download, like the packed files.
- `licenses.html` (linked from the start screen and from the bar) shows `LICENSES.md`
  and links the source archives that the kernel build writes beside the page.
- `scene.png`, the picture behind both start screens, is a frame of the demo that Freedoom plays by itself. Its art is
  BSD-3-Clause, see `../doom-linux/licenses/Freedoom-COPYING.txt`.
- The pages set their text in Geist 1.800 (SIL Open Font License 1.1), the Latin subset of the npm package
  `@fontsource-variable/geist` 5.2.9. Its license is `LICENSE-Geist.txt` beside the font file.
- `window.wallStats` holds the live numbers of the wall: terminals, frames per second,
  pictures of Doom per second, `megabytes` read per second, and the times of the workers
  and the page.

### Limits

- The echo of a very long paste can miss lines, because Linux drops echo while a terminal is
  nearly full. Linux writes the output of a program between the bytes of that echo, so the
  count of a paste of 200,000 bytes into `wc -c` can stand inside an echoed line, where the
  check looks for it. In rare runs the count is missing from the screen although the kernel
  read every byte; the cause is not known.
- The start screen shows no live numbers: nothing runs before the click.
- The flood check uses a shell loop. The kernel has no `yes` program.
- Edit mode and resized terminals are drawn by the terminal renderer in both drawing
  modes; the picture comparison covers the wall only.
- Hidden tabs are simulated in the checks (`document.hidden` and `visibilitychange`).
  Headless Chrome does not hide tabs.
- Memory and frame rates depend on the machine and on what else it does.

## Build and deploy

```sh
cd examples/doom-web
pnpm install --ignore-workspace
../doom-linux/build.sh
```

The last command needs Docker. It makes `linux.wasm.gzip`, `freedoom1.wad.gzip`, the source archives,
`LICENSES.md` and `_headers`. Run it with `DOOM_LINUX_OUT=$DOOM_WEB_WORK/assets` when `DOOM_WEB_WORK` is set,
so that the page build finds its files. Without `DOOM_WEB_WORK` the default folder is
`target/doom-web/assets`.

The page takes the terminal engine from `packages/terminal`. Build its module there once with
`pnpm install && pnpm build:wasm`, which needs the Blood toolchain (see `CONTRIBUTING.md`). Then:

```sh
pnpm doom
pnpm build
```

`pnpm doom` needs Zig 0.17.1 and puts `doom.wasm` and `FREEDOOM-COPYING.txt` into the work folder's
`assets`. `pnpm build` puts the page into its `dist`.

The work folder is `target/doom-web` unless `DOOM_WEB_WORK` names another one. The page
uses relative addresses, so the folder works at any path. Deploy the whole `dist` folder
with its `_headers` file.

## Tests and checks

```sh
node --test tiles.test.mjs data.test.mjs held-keys.test.mjs options.test.mjs licenses.test.mjs
pnpm build && pnpm links
```

`pnpm links` opens every link of the built pages, and each one must answer.

`data.test.mjs` also checks the page's sizes and hashes against `files.json` and the pin of
`doom.wasm` when they exist, and that the build fails without the packed files.
`licenses.test.mjs` checks that the licenses page holds every word of `LICENSES.md`, in order.

The browser checks run against a built page served with its `_headers`. Start the server in one shell:

```sh
node checks/serve-dist.mjs ../../target/doom-web/dist 4496
```

Run the checks in another:

```sh
PORT=4496 pnpm check
BASE=http://127.0.0.1:4496 pnpm visitor
BASE=http://127.0.0.1:4496 node checks/pages.mjs
```

- `check`: every function of the wall, such as edit mode, flood, exit and reset.
- `visitor`: refusals, failed downloads, a second and a hidden tab, a lost device, keys.
- `pages.mjs`: widths and zoom, German, names, keys, failures and the end of the demo.

The picture comparison draws the same pictures on the surface and with the tile view and
compares them channel by channel. Doom's pictures are equal. Text is not: on the surface a character
ends with its terminal, while the tile view lets it reach into the pixels around it. The comparison runs
against `pnpm dev` (port 5173):

```sh
pnpm dev &                                  # in one shell
pnpm compare 2 && pnpm compare 5            # cell sizes of 2 and 5 device pixels
```

Type check, with the TypeScript of `packages/terminal` (run `pnpm install` there first):

```sh
../../packages/terminal/node_modules/.bin/tsc -p tsconfig.json
```

The Chrome that the checks start is the installed Chrome (`channel: "chrome"`). Each
check opens its own browser; run one page with 64,000 terminals at a time, which needs
about 4 GB.

## Separate terminal widgets (`widgets.html`)

The demo has 1 to 1,000 `@termsplit/terminal` widgets, each with a canvas, sharing a WebGPU
device and a render coordinator. Doom's frames are sent as changed cells of half-block
pixels, and each terminal keeps its own palette.

`widgets.html?grid=WxH` chooses one of the `LAYOUTS` in `src/options.ts`, from 1x1 to 40x25. Any
other value gives the default 8x8. `?play` starts a new game instead of Doom's demo loop.
`?tour=MS` walks through the layouts, a new one every 1,000 to 60,000 ms. Keys: arrows or WASD
move, F or Ctrl fires, Space or E opens, Enter and Esc are for the menu, `[` and `]` for fewer or
more terminals, and `F6` moves to the controls.
