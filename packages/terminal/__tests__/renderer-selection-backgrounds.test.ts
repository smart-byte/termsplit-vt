import { describe, expect, it } from "vitest";
import { CanvasRenderer } from "../lib/renderer";
import type { TerminalCell } from "../lib/types";
import { RecordingCanvasContext, makeFakeCanvas } from "./fakes/recording-canvas";

function cell(): TerminalCell {
  return {
    codepoint: 0x41,
    fg_r: 255,
    fg_g: 255,
    fg_b: 255,
    bg_r: 40,
    bg_g: 50,
    bg_b: 60,
    flags: 0,
    width: 1,
    hyperlink_id: 0,
    grapheme_len: 0,
  };
}

describe("CanvasRenderer backgrounds with a selection", () => {
  it("paints rows outside the selection as merged background runs", () => {
    const ctx = new RecordingCanvasContext();
    const renderer = new CanvasRenderer(makeFakeCanvas(ctx), {
      fontSize: 15,
      fontFamily: "monospace",
      devicePixelRatio: 1,
    });
    const line = Array.from({ length: 10 }, cell);
    const source = {
      getDimensions: () => ({ cols: 10, rows: 3 }),
      getCursor: () => ({ x: 0, y: 0, visible: false, blinking: false, style: "block" }),
      needsFullRedraw: () => false,
      isRowDirty: () => false,
      getLine: () => line,
      clearDirty: () => {},
      getScrollbackLength: () => 0,
    } as never;
    renderer.setSelectionManager({
      hasSelection: () => true,
      getSelectionCoords: () => ({ startRow: 0, startCol: 0, endRow: 0, endCol: 3 }),
      getDirtySelectionRows: () => new Set<number>(),
      clearDirtySelectionRows: () => {},
    } as never);

    renderer.render(source, true, 0, undefined, 0);

    const { height } = renderer.getMetrics();
    const rowFills = (row: number) =>
      ctx.calls.filter(
        (c) =>
          c.method === "fillRect" &&
          (c.args as number[])[1] === row * height &&
          (c.args as number[])[3] === height,
      ).length;
    // A row clear plus one fill per Cell inside the selection's rows, one
    // merged run elsewhere.
    expect([rowFills(0), rowFills(1), rowFills(2)]).toEqual([11, 2, 2]);
  });
});
