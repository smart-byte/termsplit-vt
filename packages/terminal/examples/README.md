# Examples

## Running the browser demos

Each demo folder is a Vite page written in TypeScript. In a project that has
`@termsplit/terminal` and `vite` installed, start a demo with:

```sh
npx vite node_modules/@termsplit/terminal/examples/basic
```

Replace `basic` with `multi-pane-webgpu` or `custom-state-source`, then open the
address that Vite prints. The pages import the package by its name, so they
need it in `node_modules`. No build step runs before the page starts.

## Runnable browser demos

- [`basic/`](./basic/) — Minimal browser terminal with VT WASM, WebGPU / Canvas 2D toggle, and live renderer status readout.
- [`multi-pane-webgpu/`](./multi-pane-webgpu/) — Six live terminal panes sharing one WebGPU device, glyph atlas, and `RenderCoordinator`.
- [`custom-state-source/`](./custom-state-source/) — Drive `@termsplit/terminal` from a custom `IStateSource` without WebAssembly or the frame protocol.

## Integration snippets

- [`wasm-backend.ts`](./wasm-backend.ts) — Connect `@termsplit/terminal/wasm` to a byte-stream PTY.
- [`websocket-pty/`](./websocket-pty/) — Connect `@termsplit/terminal/wasm` to a WebSocket PTY bridge.
- [`frame-backend.ts`](./frame-backend.ts) — Drive `Terminal` from an external frame producer via `@termsplit/terminal/frames` (`FrameStateSource`).
- [`custom-link-provider.ts`](./custom-link-provider.ts) — Wide-character-safe custom `ILinkProvider` using `bufferLineToRowText` and `rangeForLogicalTextSpan`.
