# WebGPU renderer guide

`@termsplit/terminal` ships a hardware-accelerated WebGPU renderer alongside its
Canvas 2D renderer. Both share the same text layout, font metrics, glyph
rasterizer, selection/search overlays, cursor timers, and dirty-row damage
model.

## Enabling WebGPU

Pass `renderer: "webgpu"` when constructing `Terminal` (or `createWasmTerminal`):

```ts
import { createWasmTerminal, WebGPURenderer } from "@termsplit/terminal/wasm";

const term = await createWasmTerminal({
  cols: 80,
  rows: 24,
  renderer: "webgpu",
});
term.open(document.getElementById("terminal")!);

if (term.renderer instanceof WebGPURenderer) {
  await term.renderer.ready;
  // `active` changes to "webgpu" when the first frame is presented.
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  console.log(term.renderer.getGPUStatus());
}
```

If WebGPU is unavailable (no adapter, restricted context, or unsupported browser),
`WebGPURenderer` seamlessly falls back to Canvas 2D with zero thrown exceptions.
`getGPUStatus()` reports `{ state, active, reason, atlasBytes, ... }`, where
`active` is `"webgpu"` or `"canvas"`. Read it after frames have been drawn: right
after `ready` it can still say `"canvas"`.

## Shared device, glyph atlas, and resource budgets

Multiple terminal panes in the same document share:

1. **One `GPUDevice`** (reference-counted; automatically recreated on device loss).
2. **One bounded shared glyph atlas pool** (default `atlasBytes = 32 MiB`, 1024×1024 RGBA pages, 4 MiB per page, at most 64 pages).
3. **One bounded surface budget** (default `surfaceBytes = 128 MiB` across retained cell buffers, gutter textures, and estimated presentation surfaces).
4. **A shared per-frame glyph rasterization budget** via `RendererResources.spendRaster()`: 8 ms per frame across all panes. While glyphs are missing, a pane draws with Canvas 2D. A pane for which that takes more than 16 ms may rasterize for half of that time instead, so a large grid does not pay for many slow frames after a font change. `WebGPUCells` also paces the cell uploads of a frame during warmup.

To customize memory limits, call `configureWebGPUResources` **before** opening
any WebGPU terminal (or after disposing all open terminals):

```ts
import { configureWebGPUResources } from "@termsplit/terminal";

configureWebGPUResources({
  atlasBytes: 64 * 1024 * 1024,
  surfaceBytes: 256 * 1024 * 1024,
});
```

`atlasBytes` must hold at least one page (4 MiB); a smaller value makes
`configureWebGPUResources` throw a `RangeError`. A pane whose surfaces do not fit
into `surfaceBytes` draws with Canvas 2D, and `getGPUStatus().reason` is
`"shared surface budget"` until room frees up.

## Multi-pane batching (`RenderCoordinator`)

When mounting many panes (e.g. tiled workspaces), pass a shared
`RenderCoordinator` (or leave `renderCoordinator` unset to use the shared
coordinator once WebGPU is active). Panes that paint in the same
`requestAnimationFrame` share one batched GPU command submission. Every frame
paints the focused pane and at least one other; once the coordinator's
`frameBudgetMs` (1 ms by default) is used up, the rest paint in the following
frames:

```ts
import { RenderCoordinator } from "@termsplit/terminal";
import { createWasmTerminal } from "@termsplit/terminal/wasm";

const coordinator = new RenderCoordinator();
const pane = await createWasmTerminal({
  renderer: "webgpu",
  renderCoordinator: coordinator,
});
```

See [`examples/multi-pane-webgpu/`](../examples/multi-pane-webgpu/) for a complete
6-pane example.

## Many terminals on one canvas

`Terminal` has a canvas of its own. That is the right choice for terminals that a
person works in, and for most pages. `TerminalSurface` from
`@termsplit/terminal/surface` draws any number of terminals of the engine in the
page as views on one canvas. Each view has its own place, order, clipping and font
size, and can be moved or removed at any time:

```ts
import { TerminalSurface } from "@termsplit/terminal/surface";
import { VtEngine } from "@termsplit/terminal/wasm";

const engine = await VtEngine.load();
const canvas = document.createElement("canvas");
document.body.append(canvas);

const surface = await TerminalSurface.create(canvas, { fontSize: 12 });
if (surface) {
  surface.resize(800, 600);
  const terminal = engine.createTerminal(80, 24);
  terminal.write("\x1b[32mhello");
  const view = surface.add(terminal, { left: 10, top: 10 });
  await surface.render();

  view.move({ left: 200, fontSize: 9, order: 1 });
  await surface.render();

  view.remove();
  terminal.free();
}
```

`create()` resolves to `undefined` without WebGPU; show the terminals with
`Terminal` then. Call `render()` in an animation frame after output. It draws one
picture with everything that changed, and nothing when nothing changed.

The colors of a view are those of its terminal: pass `fgColor`, `bgColor`, `cursorColor`
and `palette` to `createTerminal()`.

### When it pays

Measured with all terminals writing, on a 2560×1440 page at a pixel ratio of 2, on
an Apple M-series Mac in Chromium. "Own" is a `Terminal` each, "one" is a surface. The
fonts are small enough that all terminals show.

| Terminals     | Pictures per second, own / one | Memory of page and GPU process in MB, own / one | Time to open in ms, own / one |
| ------------- | ------------------------------ | ----------------------------------------------- | ----------------------------- |
| 10 of 20×6    | 60 / 60                        | 209 / 373                                       | 72 / 40                       |
| 100 of 20×6   | 62 / 62                        | 440 / 462                                       | 108 / 41                      |
| 300 of 20×6   | 55 / 60                        | 912 / 499                                       | 247 / 45                      |
| 1,000 of 20×6 | 13 / 61                        | 1,487 / 663                                     | 960 / 63                      |
| 10 of 80×24   | 60 / 60                        | 477 / 555                                       | 92 / 31                       |
| 100 of 80×24  | 62 / 60                        | 876 / 590                                       | 336 / 51                      |
| 300 of 80×24  | 6 / 61                         | 1,226 / 768                                     | – / –                         |

Up to about 30 terminals a canvas each is as fast, and small terminals take less memory
that way. From about 100 visible terminals a surface saves processor time, and with several
hundred it is what keeps the picture smooth.

### What a view can't do

- It only shows a terminal. Input, selection, links, search, scrolling back, images
  and screen reader support are parts of `Terminal`. The page can pass input to the
  terminal itself, with `WasmKeyEncoder` and `VtTerminal`.
- The cursor is a block that does not blink.
- It shows what the terminal has at each `render()`, also in the middle of synchronized
  output (mode 2026). `Terminal` waits up to a second until such a picture is complete.
- The height of a cell is rounded to device pixels, so `getMetrics()` can return fractions of
  a CSS pixel. `VtTerminal.setCellSize()` takes whole ones. Load web fonts before you create
  the surface.
- The canvas can't be larger than the GPU's largest texture, usually 8,192 or 16,384
  device pixels in each direction.
- Views that overlap need a different `order`, a whole number up to 16,777,216.
- A view out of the canvas still takes time when its terminal changes. Remove it, or
  give it an element (below), which does that by itself.
- Remove a view before you free its terminal. Otherwise `render()` rejects.

### Places from the layout of the page

A view can take its place from an element of the page instead of coordinates:

```ts
import { TerminalSurface } from "@termsplit/terminal/surface";
import { VtEngine } from "@termsplit/terminal/wasm";

const engine = await VtEngine.load();
const canvas = document.createElement("canvas");
canvas.style.cssText = "position: fixed; inset: 0; pointer-events: none";
document.body.append(canvas);

const surface = await TerminalSurface.create(canvas);
if (surface) {
  surface.resize(innerWidth, innerHeight);
  surface.add(engine.createTerminal(80, 24), { element: document.getElementById("terminal")! });
  const draw = () => void surface.render().then(() => requestAnimationFrame(draw));
  draw();
}
```

Grid, flexbox, split panes, borders and scrolling work: every `render()` looks where the
element is, and clips the view to the ancestors with an `overflow` other than `visible`.
Resize the terminal yourself when the element changes its size; `getMetrics()` has the
size of a cell. The element does not draw the terminal, so other CSS has no effect on it:

- `border-radius`, `opacity`, `filter`, `mask` and `clip-path` do not change the picture.
- A scaled or rotated element gives an upright view at the upper left corner of its bounding
  box. The view has the size of the element without the `transform`, and the font size that
  you set.
- `z-index` orders whole canvases, not views. With the canvas above the page, terminals
  cover menus and dialogs unless those are above the canvas. With the canvas behind the
  page, the elements must be transparent.
- The browser can scroll the page before the surface has drawn, so that terminals trail
  behind for a frame or more. A canvas inside of the scrolling element does not trail. It must
  be as large as what shows of the content.

### Terminals in workers

One thread can parse the output of a few hundred terminals. For more, keep them in workers,
which then also prepare the cells for the GPU. The page only draws:

```ts
// page.ts, with <canvas id="terminals"></canvas> on the page
import { TerminalSurface } from "@termsplit/terminal/surface";

const canvas = document.querySelector<HTMLCanvasElement>("#terminals")!;
const surface = await TerminalSurface.create(canvas);
if (surface) {
  surface.resize(800, 400);
  const { port1, port2 } = new MessageChannel();
  surface.connect(port1);
  const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
  worker.onmessage = () => surface.render();
  worker.postMessage(port2, [port2]);
}
```

```ts
// worker.ts
import { TerminalSurfacePort } from "@termsplit/terminal/surface";
import { VtEngine } from "@termsplit/terminal/wasm";

self.onmessage = async ({ data: port }: MessageEvent<MessagePort>) => {
  const engine = await VtEngine.load();
  const part = new TerminalSurfacePort(port);
  const terminal = engine.createTerminal(80, 24);
  part.add(terminal, { left: 0, top: 0 });
  terminal.write("Hello from a worker");
  await part.render();
  self.postMessage("ready"); // the page draws now
};
```

The views stay on the surface when the worker ends. The function that `connect` returns takes them
away.
A worker that goes on without the surface calls `part.dispose()`.

A `VtTerminalGroup` writes to many small terminals with one call. Its terminals are added
as `{ group, index }`.

A surface has the glyphs of all its views in one atlas of at most `atlasBytes`
(`configureWebGPUResources`). When it is full, the surface starts another one with the glyphs
that show.

## Reading pixels from a WebGPU terminal canvas

WebGPU presentation textures expire after compositing, so calling
`ctx.drawImage(canvas, 0, 0)` or `canvas.toDataURL()` in a later task can yield
an empty image. Call `prepareTerminalCanvasRead(canvas)` immediately before
reading:

```ts
import { prepareTerminalCanvasRead, WebGPURenderer } from "@termsplit/terminal";
import { createWasmTerminal } from "@termsplit/terminal/wasm";

const term = await createWasmTerminal({ renderer: "webgpu" });
term.open(document.getElementById("terminal")!);
const canvas =
  term.renderer instanceof WebGPURenderer
    ? term.renderer.getPresentationCanvas()
    : term.renderer!.getCanvas();
prepareTerminalCanvasRead(canvas);
const pngDataUrl = canvas.toDataURL("image/png");
```

`prepareTerminalCanvasRead` is a no-op for Canvas 2D terminals, so callers can
use it unconditionally. It also works for the canvas of a `TerminalSurface`.
