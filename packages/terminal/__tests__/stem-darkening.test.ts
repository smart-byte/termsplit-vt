import { describe, expect, it } from "vitest";
import { CanvasRenderer, type IRenderable } from "../lib/renderer";
import type { TerminalCell } from "../lib/types";
import { RecordingCanvasContext, makeFakeCanvas } from "./fakes/recording-canvas";

function cell(codepoint: number): TerminalCell {
  return {
    codepoint,
    fg_r: 255,
    fg_g: 255,
    fg_b: 255,
    bg_r: 0,
    bg_g: 0,
    bg_b: 0,
    flags: 0,
    width: 1,
    hyperlink_id: 0,
    grapheme_len: 0,
  };
}

function singleCell(codepoint: number): IRenderable {
  const line = [cell(codepoint)];
  return {
    getLine: (y) => (y === 0 ? line : null),
    getCursor: () => ({ x: 0, y: 0, visible: false }),
    getDimensions: () => ({ cols: 1, rows: 1 }),
    isRowDirty: () => true,
    clearDirty: () => {},
  };
}

function glyphFills(opts: { stemDarkening?: number }): number {
  const ctx = new RecordingCanvasContext();
  const renderer = new CanvasRenderer(makeFakeCanvas(ctx), {
    fontSize: 14,
    devicePixelRatio: 1,
    ...opts,
  });
  renderer.render(singleCell(65 /* 'A' */), true, 0, undefined, 0);
  return ctx.calls.filter((c) => c.method === "fillText" && c.args[0] === "A").length;
}

describe("renderer stem darkening", () => {
  it("redraws the glyph to boost coverage when stemDarkening > 0", () => {
    expect(glyphFills({ stemDarkening: 0.5 })).toBe(2);
  });

  it("draws each glyph once by default", () => {
    expect(glyphFills({})).toBe(1);
  });
});
