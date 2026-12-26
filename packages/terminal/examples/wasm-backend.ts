/**
 * Example: run the VT in-process via WebAssembly (`@termsplit/terminal/wasm`).
 *
 * No server-side VT or frame producer is required — the VT engine parses raw
 * PTY bytes directly in the browser and renders with WebGPU (falling back to
 * Canvas 2D automatically).
 */

import { createWasmTerminal, FitAddon, type Terminal } from "@termsplit/terminal/wasm";

interface PtyStream {
  onData(cb: (bytes: Uint8Array) => void): () => void;
  write(data: string): void;
  resize?(cols: number, rows: number): void;
}

export interface MountedWasmTerminal {
  terminal: Terminal;
  dispose(): void;
}

export async function mountWasmTerminal(
  container: HTMLElement,
  pty: PtyStream,
): Promise<MountedWasmTerminal> {
  const terminal = await createWasmTerminal({
    cols: 80,
    rows: 24,
    renderer: "webgpu",
    cursorBlink: true,
    theme: { background: "#1e1e1e", foreground: "#d4d4d4" },
  });
  terminal.open(container);

  const resizeSub = terminal.onResize(({ cols, rows }) => pty.resize?.(cols, rows));
  const fit = new FitAddon();
  terminal.loadAddon(fit);
  fit.fit();
  fit.observeResize();

  // First, because the terminal answers queries in the output.
  const dataSub = terminal.onData((data) => pty.write(data));
  const stopPty = pty.onData((bytes) => terminal.write(bytes));

  return {
    terminal,
    dispose() {
      stopPty();
      resizeSub.dispose();
      dataSub.dispose();
      terminal.dispose();
    },
  };
}
