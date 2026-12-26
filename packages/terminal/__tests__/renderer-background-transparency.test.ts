/**
 * Transparent-background handling must only erase true default-background
 * cells. Explicit app-painted backgrounds may intentionally match the terminal
 * theme background (for example Codex's composer panel in some themes).
 */

import { describe, expect, it } from "vitest";
import { CanvasRenderer, type IRenderable } from "../lib/renderer";
import { CellFlags, type TerminalCell } from "../lib/types";
import { RecordingCanvasContext, makeFakeCanvas } from "./fakes/recording-canvas";

class StyleRecordingContext extends RecordingCanvasContext {
  readonly fillRectStyles: string[] = [];

  override fillRect(x: number, y: number, w: number, h: number): void {
    this.fillRectStyles.push(String(this.fillStyle));
    super.fillRect(x, y, w, h);
  }
}

function cell(bgIsDefault: boolean): TerminalCell {
  return {
    codepoint: 0x20,
    fg_r: 212,
    fg_g: 212,
    fg_b: 212,
    bg_r: 30,
    bg_g: 30,
    bg_b: 30,
    bg_is_default: bgIsDefault,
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

function renderLine(line: TerminalCell[]): StyleRecordingContext {
  const ctx = new StyleRecordingContext();
  const renderer = new CanvasRenderer(makeFakeCanvas(ctx), {
    fontSize: 15,
    fontFamily: "monospace",
    devicePixelRatio: 1,
    cursorBlink: false,
    allowTransparency: true,
  });
  renderer.resize(line.length, 1);
  ctx.calls.splice(0);
  ctx.fillRectStyles.splice(0);
  renderer.render(sourceFor(line), true);
  return ctx;
}

describe("CanvasRenderer transparent backgrounds", () => {
  it("batches equal opaque cells but does not bridge a transparent gap", () => {
    const ctx = renderLine([cell(false), cell(false), cell(true), cell(false)]);
    const fills = ctx.calls.filter((c) => c.method === "fillRect");
    const colored = fills.filter((_, i) => ctx.fillRectStyles[i] === "rgb(30, 30, 30)");
    expect(colored.map((c) => c.args)).toEqual([
      [0, 0, 18, 16],
      [27, 0, 9, 16],
    ]);
  });

  it("includes wide-cell coverage and resolves inverse backgrounds before batching", () => {
    const wide = { ...cell(false), width: 2 };
    const spacer = { ...cell(false), width: 0 };
    const inverse = { ...cell(true), flags: CellFlags.INVERSE, fg_r: 30, fg_g: 30, fg_b: 30 };
    const ctx = renderLine([wide, spacer, inverse]);
    expect(ctx.fillRectStyles).toEqual(["rgb(30, 30, 30)"]);
    expect(ctx.calls.filter((c) => c.method === "fillRect").map((c) => c.args)).toEqual([
      [0, 0, 27, 16],
    ]);
  });
  it("skips default backgrounds matching the theme background", () => {
    const ctx = renderLine([cell(true)]);
    expect(ctx.fillRectStyles).not.toContain("rgb(30, 30, 30)");
  });

  it("paints explicit backgrounds even when they match the theme background", () => {
    const ctx = renderLine([cell(false)]);
    expect(ctx.fillRectStyles).toContain("rgb(30, 30, 30)");
  });
});
