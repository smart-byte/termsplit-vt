import { describe, expect, it } from "vitest";
import { CanvasRenderer, type IRenderable } from "../lib/renderer";
import { CellFlags, type TerminalCell } from "../lib/types";
import { RecordingCanvasContext, makeFakeCanvas } from "./fakes/recording-canvas";

function cell(flags: number, hyperlinkId = 0): TerminalCell {
  return {
    codepoint: 0x41,
    fg_r: 255,
    fg_g: 255,
    fg_b: 255,
    bg_r: 30,
    bg_g: 30,
    bg_b: 30,
    flags,
    width: 1,
    hyperlink_id: hyperlinkId,
    grapheme_len: 0,
  };
}

function sourceFor(line: TerminalCell[]): IRenderable {
  return {
    getLine: () => line,
    getCursor: () => ({ x: 0, y: 0, visible: false }),
    getDimensions: () => ({ cols: line.length, rows: 1 }),
    isRowDirty: () => true,
    needsFullRedraw: () => false,
    clearDirty: () => {},
  };
}

function buildRenderer(): { renderer: CanvasRenderer; ctx: RecordingCanvasContext } {
  const ctx = new RecordingCanvasContext();
  const renderer = new CanvasRenderer(makeFakeCanvas(ctx), {
    fontSize: 15,
    fontFamily: "monospace",
    devicePixelRatio: 1,
    cursorBlink: false,
  });
  renderer.resize(1, 1);
  ctx.calls.splice(0);
  return { renderer, ctx };
}

describe("CanvasRenderer text decorations", () => {
  it("draws underline and strikethrough as snapped fill rects", () => {
    const { renderer, ctx } = buildRenderer();

    renderer.render(sourceFor([cell(CellFlags.UNDERLINE | CellFlags.STRIKETHROUGH)]), true);

    const textIndex = ctx.calls.findIndex((call) => call.method === "fillText");
    expect(textIndex).toBeGreaterThanOrEqual(0);
    expect(
      ctx.calls
        .slice(textIndex + 1)
        .filter(
          (call) => !(call.method === "fillRect" && call.args[0] === 9 && call.args[2] === 16),
        ),
    ).toEqual([
      { method: "fillRect", args: [0, 15, 9, 1] },
      { method: "fillRect", args: [0, 8, 9, 1] },
    ]);
    expect(ctx.calls.some((call) => call.method === "stroke")).toBe(false);
  });

  it("draws hovered hyperlink underline as a snapped fill rect", () => {
    const { renderer, ctx } = buildRenderer();
    renderer.setHoveredHyperlinkId(7);

    renderer.render(sourceFor([cell(0, 7)]), true);

    const textIndex = ctx.calls.findIndex((call) => call.method === "fillText");
    expect(
      ctx.calls
        .slice(textIndex + 1)
        .filter(
          (call) => !(call.method === "fillRect" && call.args[0] === 9 && call.args[2] === 16),
        ),
    ).toEqual([{ method: "fillRect", args: [0, 15, 9, 1] }]);
  });
});
