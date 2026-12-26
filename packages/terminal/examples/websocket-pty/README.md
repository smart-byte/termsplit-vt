# WebSocket PTY example

`client.ts` connects a WebGPU-enabled `@termsplit/terminal/wasm` widget to any
WebSocket-to-PTY backend using a minimal wire convention:

- **Server → Browser (binary `ArrayBuffer`):** raw PTY output bytes passed
  directly to `terminal.write(new Uint8Array(buf))`.
- **Browser → Server (binary `Uint8Array`):** encoded keyboard/mouse/paste input
  from `terminal.onData(...)` written directly to the PTY.
- **Browser → Server (text JSON):** `{ "type": "resize", "cols": 80, "rows": 24 }`
  emitted on `open` and whenever `FitAddon` resizes the terminal.

Pair `client.ts` with any WebSocket PTY bridge (for example Node `ws` +
`node-pty`, or a Rust `tokio-tungstenite` + `portable-pty` server).
