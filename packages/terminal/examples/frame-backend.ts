/**
 * Example: render from an external frame producer (`@termsplit/terminal/frames`).
 *
 * The browser widget holds no WASM VT engine — you feed it `FrameUpdate`s from
 * another process, worker, or remote server. See `docs/FRAME-PROTOCOL.md` for
 * the wire contract.
 */

import { FitAddon, Terminal, type TerminalKeyInput } from "@termsplit/terminal";
import {
  FrameStateSource,
  type FrameUpdate,
  type ScrollbackWindow,
} from "@termsplit/terminal/frames";

interface Transport {
  onFrame(cb: (update: FrameUpdate) => void): () => void;
  sendKey(key: TerminalKeyInput): void;
  sendText(text: string): void;
  sendBytes(bytes: Uint8Array): void;
  requestScrollback(offset: number, len: number): Promise<ScrollbackWindow>;
  requestFullRedraw(): void;
  resize(cols: number, rows: number): void;
}

export interface MountedFrameTerminal {
  terminal: Terminal;
  state: FrameStateSource;
  dispose(): void;
}

export function mountFrameTerminal(
  container: HTMLElement,
  transport: Transport,
): MountedFrameTerminal {
  const state = new FrameStateSource(80, 24);
  // The theme option does not color the cells of a streamed frame; the state source does.
  state.setTheme({ r: 212, g: 212, b: 212 }, { r: 30, g: 30, b: 30 });
  const terminal = new Terminal({
    state,
    renderer: "webgpu",
    cursorBlink: true,
    theme: { background: "#1e1e1e", foreground: "#d4d4d4" },
  });
  terminal.open(container);

  // Register onResize BEFORE fit(), so a fit that changes the 80 x 24 default is reported.
  const resizeSub = terminal.onResize(({ cols, rows }) => transport.resize(cols, rows));
  const fit = new FitAddon();
  terminal.loadAddon(fit);
  fit.fit();
  fit.observeResize();

  state.beginFrameStream();
  const stopFrames = transport.onFrame((update) => state.onFrame(update));

  // The frame producer owns the VT and encodes keys, so the widget emits
  // structured key events + literal text on the frames backend.
  const keySub = terminal.onTerminalKeyInput((key) => transport.sendKey(key));
  const textSub = terminal.onInputText((text) => transport.sendText(text));
  // Mouse tracking and DECSET 1004 focus reports arrive as exact PTY bytes.
  const ctrlSub = terminal.onControlData((bytes) => transport.sendBytes(bytes));

  // History is pulled lazily, not streamed. offset 0 = oldest line.
  state.onScrollbackRequest = async (offset, len) => {
    const window = await transport.requestScrollback(offset, len);
    return {
      sessionId: window.sessionId,
      offset: window.offset,
      totalRows: window.totalRows,
      rows: window.rows.map((r) => r.cells),
      graphemes: window.graphemes ?? [],
      hyperlinks: window.hyperlinks ?? [],
      wrapped: window.rows.map((r) => r.wrapped ?? false),
      semantics: window.rows.map((r) => r.semantic ?? 0),
      scrollbackOrigin: window.scrollbackOrigin,
      scrollbackEpoch: window.scrollbackEpoch,
    };
  };

  // A sequence gap asks the producer for a fresh Full frame.
  state.onResyncRequest = () => transport.requestFullRedraw();

  return {
    terminal,
    state,
    dispose() {
      stopFrames();
      resizeSub.dispose();
      keySub.dispose();
      textSub.dispose();
      ctrlSub.dispose();
      terminal.dispose();
      state.dispose();
    },
  };
}
