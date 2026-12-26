import { describe, expect, it } from "vitest";
import { CanvasRenderer, type IRenderable, type SearchMatch } from "../lib/renderer";
import { type TerminalCell } from "../lib/types";
import { RecordingCanvasContext, makeFakeCanvas } from "./fakes/recording-canvas";

function cell(): TerminalCell {
  return {
    codepoint: 0x41,
    fg_r: 255,
    fg_g: 255,
    fg_b: 255,
    bg_r: 30,
    bg_g: 30,
    bg_b: 30,
    flags: 0,
    width: 1,
    hyperlink_id: 0,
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

function buildRenderer(cols: number) {
  const ctx = new RecordingCanvasContext();
  const renderer = new CanvasRenderer(makeFakeCanvas(ctx), {
    fontSize: 15,
    fontFamily: "monospace",
    devicePixelRatio: 1,
    cursorBlink: false,
    theme: {
      searchMatchBackground: "#d29922",
      searchActiveMatchBackground: "#58a6ff",
    },
  });
  renderer.resize(cols, 1);
  ctx.calls.splice(0);
  return { renderer, ctx };
}

describe("CanvasRenderer search highlights", () => {
  it("paints a match background then an active-match background, under the text", () => {
    const { renderer, ctx } = buildRenderer(10);
    const matches: SearchMatch[] = [
      { startRow: 0, startCol: 0, endRow: 0, endCol: 3 },
      { startRow: 0, startCol: 6, endRow: 0, endCol: 9 },
    ];
    renderer.setSearchHighlights(matches, 1);

    const line = Array.from({ length: 10 }, () => cell());
    renderer.render(sourceFor(line), true);

    // First match (inactive) -> match bg over cols 0..3 = (0,0,27,16)
    const matchFill = ctx.calls.find(
      (c) => c.method === "fillRect" && c.args[0] === 0 && c.args[2] === 27,
    );
    expect(matchFill).toBeDefined();
    // Active match -> active bg over cols 6..9 = (54,0,27,16)
    const activeFill = ctx.calls.find(
      (c) => c.method === "fillRect" && c.args[0] === 54 && c.args[2] === 27,
    );
    expect(activeFill).toBeDefined();
    // The match overlay precedes the cell text fills (drawn under the glyphs).
    const firstText = ctx.calls.findIndex((c) => c.method === "fillText");
    expect(firstText).toBeGreaterThanOrEqual(0);
    const matchIdx = ctx.calls.indexOf(matchFill!);
    expect(matchIdx).toBeLessThan(firstText);
  });

  it("clearing highlights paints no extra overlay", () => {
    const { renderer, ctx } = buildRenderer(10);
    renderer.setSearchHighlights([], -1);
    const line = Array.from({ length: 10 }, () => cell());
    renderer.render(sourceFor(line), true);
    // A 27-wide fillRect would only come from search highlights; assert none.
    expect(ctx.calls.some((c) => c.method === "fillRect" && c.args[2] === 27)).toBe(false);
  });
});
