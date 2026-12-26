/**
 * Example: connect `@termsplit/terminal/wasm` to a WebSocket PTY bridge.
 *
 * Binary WebSocket messages are written directly to the VT WASM core.
 * User input (`onData`) is sent back as binary UTF-8 frames, and terminal
 * resize events (`onResize`) are sent as JSON control messages.
 */

import { createWasmTerminal, FitAddon, type Terminal } from "@termsplit/terminal/wasm";

export interface WebSocketTerminalHandle {
  terminal: Terminal;
  dispose(): void;
}

export async function mountWebSocketTerminal(
  container: HTMLElement,
  wsUrl: string,
): Promise<WebSocketTerminalHandle> {
  const terminal = await createWasmTerminal({
    cols: 80,
    rows: 24,
    renderer: "webgpu",
    cursorBlink: true,
    theme: { background: "#111317", foreground: "#e5e7eb" },
  });
  terminal.open(container);

  const socket = new WebSocket(wsUrl);
  socket.binaryType = "arraybuffer";

  const sendResize = (cols: number, rows: number) => {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: "resize", cols, rows }));
    }
  };

  const encoder = new TextEncoder();
  const dataSub = terminal.onData((data) => {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(encoder.encode(data));
    }
  });
  const resizeSub = terminal.onResize(({ cols, rows }) => sendResize(cols, rows));

  const fit = new FitAddon();
  terminal.loadAddon(fit);
  fit.fit();
  fit.observeResize();

  socket.addEventListener("open", () => sendResize(terminal.cols, terminal.rows));
  const onMessage = (event: MessageEvent) => {
    if (event.data instanceof ArrayBuffer) {
      terminal.write(new Uint8Array(event.data));
    } else if (typeof event.data === "string") {
      terminal.write(event.data);
    }
  };
  const onClose = () => {
    terminal.write("\r\n\x1b[90m[connection closed]\x1b[0m\r\n");
  };
  socket.addEventListener("message", onMessage);
  socket.addEventListener("close", onClose);

  return {
    terminal,
    dispose() {
      dataSub.dispose();
      resizeSub.dispose();
      // The close event of a socket that is closed here fires after this call, so the
      // listeners go first: they must not write to a disposed terminal.
      socket.removeEventListener("message", onMessage);
      socket.removeEventListener("close", onClose);
      socket.close();
      terminal.dispose();
    },
  };
}
