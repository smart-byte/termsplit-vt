/**
 * For each golden corpus we feed identical input bytes to two paths:
 * (a) WASM engine — VtTerminal.write() → WasmStateSource
 * (b) frame pipeline — frame producer → FrameUpdate → FrameStateSource
 * and assert both expose equal IStateSource reads. This locks the private
 * frame encoder and decoder to the browser package’s public state contract.
 *
 * Fixtures are golden corpora committed under `__tests__/fixtures/parity/`.
 *
 * Known diffs (asserted leniently / excluded, not failures):
 * - fg/bg colors: WasmStateSource and FrameStateSource resolve palette and
 *   default colors through different code; compared structurally only.
 * - scrollback graphemes: not compared.
 */

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { beforeAll, describe, it, expect } from "vitest";
import { KeyAction, Terminal, type IStateSource, type TerminalKeyInput } from "@termsplit/terminal";
import { VtEngine, WasmStateSource } from "@termsplit/terminal/wasm";
import { FrameStateSource } from "../lib/sources/frame-source";
import type { FrameUpdate } from "../lib/types/frame";
import type { TerminalCell } from "../lib/types";

import plainText from "./fixtures/parity/plain_text.json";
import sgrColors from "./fixtures/parity/sgr_colors.json";
import truecolorGradient from "./fixtures/parity/truecolor_gradient.json";
import powerlineGlyphs from "./fixtures/parity/powerline_glyphs.json";
import altScreenToggle from "./fixtures/parity/alt_screen_toggle.json";
import osc8Link from "./fixtures/parity/osc8_link.json";
import emojiZwj from "./fixtures/parity/emoji_zwj.json";
import cjkFullwidth from "./fixtures/parity/cjk_fullwidth.json";

interface ParityFixture {
  name: string;
  cols: number;
  rows: number;
  input: number[];
  frame: FrameUpdate;
}

const fixtures = [
  plainText,
  sgrColors,
  truecolorGradient,
  powerlineGlyphs,
  altScreenToggle,
  osc8Link,
  emojiZwj,
  cjkFullwidth,
] as unknown as ParityFixture[];

/** Color-independent view of a cell (colors are a known-diff). */
function cellStruct(c: TerminalCell) {
  return { cp: c.codepoint, flags: c.flags, width: c.width, glen: c.grapheme_len };
}

/**
 * Cursor reduced to the IStateSource contract fields. The two implementations
 * carry impl-specific extras (WasmStateSource exposes viewportX/viewportY and a
 * numeric `visible`); we compare only the declared shape, normalizing booleans.
 */
function cursorStruct(s: IStateSource) {
  const c = s.getCursor() as {
    x: number;
    y: number;
    visible: unknown;
    blinking: unknown;
    style: string;
  };
  return { x: c.x, y: c.y, visible: !!c.visible, blinking: !!c.blinking, style: c.style };
}

describe("WASM/producer IStateSource parity", () => {
  beforeAll(async () => {
    // happy-dom has no dev server to serve Vite's rewritten WASM asset URL.
    const root = process.env.TERMSPLIT_VT_ROOT;
    if (root) {
      const file = resolve(root, "packages/terminal/dist/termsplit_vt_wasm_bg.wasm");
      await VtEngine.load(new Uint8Array(await readFile(file)));
    }
  });

  it("renders a private frame through the package and returns structured keyboard input", () => {
    const { cols, rows, frame } = fixtures[0];
    const state = new FrameStateSource(cols, rows);
    const terminal = new Terminal({ state, cols, rows, renderer: "canvas" });
    const container = document.createElement("div");
    document.body.append(container);
    try {
      terminal.open(container);
      const keys: TerminalKeyInput[] = [];
      terminal.onTerminalKeyInput((event) => keys.push(event));
      state.onFrame(frame);
      expect(terminal.state).toBe(state);
      expect(terminal.buffer.active.getLine(0)?.translateToString(true)).toBe("Hello, world!");
      for (const type of ["keydown", "keyup"]) {
        terminal.textarea!.dispatchEvent(
          new KeyboardEvent(type, { code: "ArrowUp", key: "ArrowUp", bubbles: true }),
        );
      }
      expect(keys.map((event) => event.action)).toEqual([KeyAction.PRESS, KeyAction.RELEASE]);
    } finally {
      terminal.dispose();
      state.dispose();
      container.remove();
    }
  });

  for (const fx of fixtures) {
    it(`${fx.name}: producer frame matches the WASM engine`, async () => {
      const vt = (await VtEngine.load()).createTerminal(fx.cols, fx.rows);
      const wasm = new WasmStateSource(vt);
      const producer = new FrameStateSource();
      try {
        vt.write(new Uint8Array(fx.input));
        vt.update();
        producer.onFrame(fx.frame);

        expect(producer.getDimensions()).toEqual(wasm.getDimensions());
        expect(cursorStruct(producer)).toEqual(cursorStruct(wasm));
        expect(producer.isAlternateScreen()).toBe(wasm.isAlternateScreen());
        expect(producer.hasBracketedPaste()).toBe(wasm.hasBracketedPaste());
        expect(producer.hasFocusEvents()).toBe(wasm.hasFocusEvents());
        expect(producer.hasMouseTracking()).toBe(wasm.hasMouseTracking());
        for (let y = 0; y < fx.rows; y++) {
          expect(producer.isRowWrapped(y)).toBe(wasm.isRowWrapped(y));
          const w = (wasm.getLine(y) ?? []).map(cellStruct);
          const d = (producer.getLine(y) ?? []).map(cellStruct);
          expect({ y, cells: d }).toEqual({ y, cells: w });
        }
      } finally {
        producer.dispose();
        wasm.dispose();
        vt.free();
      }
    });
  }
});
