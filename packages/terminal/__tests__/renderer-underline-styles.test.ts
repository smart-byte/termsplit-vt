/**
 * Underline style (SGR 4:x) + underline color (SGR 58) rendering.
 *
 * Uses the RecordingCanvasContext fake (9×16 cell, thickness 1, underlineY 15
 * — same deterministic metrics as renderer-decorations.test.ts) and asserts on
 * the recorded draw-call stream after the cell's fillText.
 */

import { describe, expect, it } from "vitest";
import { CanvasRenderer, type IRenderable } from "../lib/renderer";
import { CellFlags, type TerminalCell, UL_STYLE_SHIFT, UlStyle } from "../lib/types";
import { type DrawCall, RecordingCanvasContext, makeFakeCanvas } from "./fakes/recording-canvas";

function cell(flags: number, ul?: { r: number; g: number; b: number }): TerminalCell {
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
    hyperlink_id: 0,
    grapheme_len: 0,
    ...(ul ? { ul_r: ul.r, ul_g: ul.g, ul_b: ul.b, ul_colored: true } : {}),
  };
}

function underlined(style: number, ul?: { r: number; g: number; b: number }): TerminalCell {
  return cell(CellFlags.UNDERLINE | (style << UL_STYLE_SHIFT), ul);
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

/** RecordingCanvasContext that also captures the fill/stroke style at use. */
class StyleRecordingContext extends RecordingCanvasContext {
  readonly fillRectStyles: string[] = [];
  readonly strokeStyles: string[] = [];

  override fillRect(x: number, y: number, w: number, h: number): void {
    // Record cell/decorative fills, excluding the reserved gutter at x=9.
    if (x < 9) this.fillRectStyles.push(String(this.fillStyle));
    super.fillRect(x, y, w, h);
  }

  override stroke(): void {
    this.strokeStyles.push(String(this.strokeStyle));
    super.stroke();
  }
}

function buildRenderer(ctx: RecordingCanvasContext = new RecordingCanvasContext()): {
  renderer: CanvasRenderer;
  ctx: RecordingCanvasContext;
} {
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

/** Draw calls after the cell's glyph fillText (the decoration stream). */
function decorationCalls(ctx: RecordingCanvasContext): DrawCall[] {
  const textIndex = ctx.calls.findIndex((call) => call.method === "fillText");
  expect(textIndex).toBeGreaterThanOrEqual(0);
  return ctx.calls
    .slice(textIndex + 1)
    .filter((call) => !(call.method === "fillRect" && call.args[0] === 9 && call.args[2] === 16));
}

describe("CanvasRenderer underline styles", () => {
  it("single style stays pixel-identical to the plain underline rect", () => {
    const { renderer, ctx } = buildRenderer();
    renderer.render(sourceFor([underlined(UlStyle.SINGLE)]), true);
    expect(decorationCalls(ctx)).toEqual([{ method: "fillRect", args: [0, 15, 9, 1] }]);
  });

  it("style value 0 with the UNDERLINE bit set draws a single underline", () => {
    const { renderer, ctx } = buildRenderer();
    renderer.render(sourceFor([cell(CellFlags.UNDERLINE)]), true);
    expect(decorationCalls(ctx)).toEqual([{ method: "fillRect", args: [0, 15, 9, 1] }]);
  });

  it("double draws two thin lines with a one-thickness gap, clamped inside the cell", () => {
    const { renderer, ctx } = buildRenderer();
    renderer.render(sourceFor([underlined(UlStyle.DOUBLE)]), true);
    // underlineY (15) + 3·thickness would leave the cell, so the pair shifts up.
    expect(decorationCalls(ctx)).toEqual([
      { method: "fillRect", args: [0, 13, 9, 1] },
      { method: "fillRect", args: [0, 15, 9, 1] },
    ]);
  });

  it("curly strokes a quadratic wave with lineWidth = thickness", () => {
    const { renderer, ctx } = buildRenderer();
    renderer.render(sourceFor([underlined(UlStyle.CURLY)]), true);

    const calls = decorationCalls(ctx);
    expect(calls.some((c) => c.method === "fillRect")).toBe(false);
    expect(calls[0]).toEqual({ method: "beginPath", args: [] });
    expect(calls[1].method).toBe("moveTo");
    expect(calls[calls.length - 1]).toEqual({ method: "stroke", args: [] });
    expect(ctx.lineWidth).toBe(1);

    // Wave path: starts and ends on the midline, alternating control points.
    const curves = calls.filter((c) => c.method === "quadraticCurveTo");
    expect(curves.length).toBeGreaterThanOrEqual(2);
    const [, startY] = calls[1].args as [number, number];
    const last = curves[curves.length - 1].args as number[];
    expect(last[2]).toBe(9); // reaches the cell's right edge
    expect(last[3]).toBe(startY); // back on the midline
    // The wave stays inside the cell (amplitude + line width within 0..16).
    for (const c of curves) {
      const [, cpy] = c.args as number[];
      expect(cpy).toBeGreaterThanOrEqual(0);
      expect(cpy).toBeLessThanOrEqual(16 + 2); // control point may overshoot by ≤ amplitude
    }
    // Control points alternate above/below the midline.
    const offsets = curves.map((c) => Math.sign((c.args as number[])[1] - startY));
    for (let i = 1; i < offsets.length; i++) expect(offsets[i]).toBe(-offsets[i - 1]);
    // Equal half periods, an even number of them: the cell ends below the
    // midline and the next cell's rising first hump continues the wave.
    expect(curves.length % 2).toBe(0);
    const spans = curves.map((c, i) => {
      const end = (c.args as number[])[2];
      const start = i === 0 ? (calls[1].args as number[])[0] : (curves[i - 1].args as number[])[2];
      return end - start;
    });
    // Segment ends snap to device pixels.
    for (const span of spans) expect(Math.abs(span - 9 / curves.length)).toBeLessThanOrEqual(1);
  });

  it("dotted draws one-thickness dashes with one-thickness gaps", () => {
    const { renderer, ctx } = buildRenderer();
    renderer.render(sourceFor([underlined(UlStyle.DOTTED)]), true);
    expect(decorationCalls(ctx)).toEqual([
      { method: "fillRect", args: [0, 15, 1, 1] },
      { method: "fillRect", args: [2, 15, 1, 1] },
      { method: "fillRect", args: [4, 15, 1, 1] },
      { method: "fillRect", args: [6, 15, 1, 1] },
      { method: "fillRect", args: [8, 15, 1, 1] },
    ]);
  });

  it("dashed draws three-thickness dashes with two-thickness gaps", () => {
    const { renderer, ctx } = buildRenderer();
    renderer.render(sourceFor([underlined(UlStyle.DASHED)]), true);
    expect(decorationCalls(ctx)).toEqual([
      { method: "fillRect", args: [0, 15, 3, 1] },
      { method: "fillRect", args: [5, 15, 3, 1] },
    ]);
  });

  it("ul_colored draws the underline in the explicit color, then restores fg for strikethrough", () => {
    const ctx = new StyleRecordingContext();
    const { renderer } = buildRenderer(ctx);
    renderer.render(
      sourceFor([
        cell(CellFlags.UNDERLINE | CellFlags.STRIKETHROUGH | (UlStyle.SINGLE << UL_STYLE_SHIFT), {
          r: 1,
          g: 2,
          b: 3,
        }),
      ]),
      true,
    );

    expect(decorationCalls(ctx)).toEqual([
      { method: "fillRect", args: [0, 15, 9, 1] },
      { method: "fillRect", args: [0, 8, 9, 1] },
    ]);
    const decoStyles = ctx.fillRectStyles.slice(-2);
    expect(decoStyles[0]).toBe("rgb(1, 2, 3)"); // underline in SGR 58 color
    expect(decoStyles[1]).toBe("rgb(255, 255, 255)"); // strikethrough back in fg
  });

  it("without ul_colored the underline uses the resolved fg", () => {
    const ctx = new StyleRecordingContext();
    const { renderer } = buildRenderer(ctx);
    renderer.render(sourceFor([underlined(UlStyle.SINGLE)]), true);
    expect(ctx.fillRectStyles[ctx.fillRectStyles.length - 1]).toBe("rgb(255, 255, 255)");
  });

  it("curly strokes in the ul color when ul_colored, else in fg", () => {
    const coloredCtx = new StyleRecordingContext();
    const { renderer: colored } = buildRenderer(coloredCtx);
    colored.render(sourceFor([underlined(UlStyle.CURLY, { r: 10, g: 20, b: 30 })]), true);
    expect(coloredCtx.strokeStyles).toEqual(["rgb(10, 20, 30)"]);

    const plainCtx = new StyleRecordingContext();
    const { renderer: plain } = buildRenderer(plainCtx);
    plain.render(sourceFor([underlined(UlStyle.CURLY)]), true);
    expect(plainCtx.strokeStyles).toEqual(["rgb(255, 255, 255)"]);
  });
});
