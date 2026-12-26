/**
 * Kitty graphics placement compositing in the renderer.
 *
 * Placements come from the state source (getGraphicsPlacements /
 * getGraphicsImage). z < 0 layers draw after the background pass and before
 * text; z >= 0 layers draw after text. Geometry is cell-grid scaled
 * (col*cellW, row*cellH — 9×16 in this harness) and device-pixel snapped;
 * negative rows draw at negative y and let the canvas clip.
 */

import { describe, expect, it } from "vitest";
import { CanvasRenderer, type IRenderable } from "../lib/renderer";
import type { TerminalCell, GraphicsPlacement } from "../lib/types";
import { type DrawCall, RecordingCanvasContext, makeFakeCanvas } from "./fakes/recording-canvas";

function textCell(codepoint = 0x41): TerminalCell {
  return {
    codepoint,
    fg_r: 255,
    fg_g: 255,
    fg_b: 255,
    // Explicit bg distinct from the theme bg so PASS 1 paints a cell rect.
    bg_r: 10,
    bg_g: 20,
    bg_b: 30,
    flags: 0,
    width: 1,
    hyperlink_id: 0,
    grapheme_len: 0,
  };
}

function placement(overrides: Partial<GraphicsPlacement> = {}): GraphicsPlacement {
  return { image_id: 1, row: 0, col: 0, cols: 1, rows: 1, z: 0, ...overrides };
}

interface GraphicsSourceOptions {
  lines: TerminalCell[][];
  placements: GraphicsPlacement[];
  images?: Map<number, unknown>;
  dirty?: boolean;
}

function graphicsSource(opts: GraphicsSourceOptions): IRenderable {
  return {
    getLine: (y) => opts.lines[y] ?? null,
    getCursor: () => ({ x: 0, y: 0, visible: false }),
    getDimensions: () => ({
      cols: opts.lines[0]?.length ?? 1,
      rows: opts.lines.length,
    }),
    isRowDirty: () => opts.dirty ?? true,
    needsFullRedraw: () => false,
    clearDirty: () => {},
    getGraphicsPlacements: () => opts.placements,
    getGraphicsImage: (id) => (opts.images?.get(id) ?? null) as ImageBitmap | null,
  };
}

function buildRenderer(devicePixelRatio = 1): {
  renderer: CanvasRenderer;
  ctx: RecordingCanvasContext;
} {
  const ctx = new RecordingCanvasContext();
  const renderer = new CanvasRenderer(makeFakeCanvas(ctx), {
    fontSize: 15,
    fontFamily: "monospace",
    devicePixelRatio,
    cursorBlink: false,
  });
  return { renderer, ctx };
}

function indexed(ctx: RecordingCanvasContext, method: string): Array<DrawCall & { i: number }> {
  return ctx.calls.map((call, i) => ({ ...call, i })).filter((call) => call.method === method);
}

describe("CanvasRenderer graphics compositing", () => {
  it("draws z<0 after backgrounds and before text, z>=0 after text", () => {
    const below = { stub: "below" };
    const above = { stub: "above" };
    const source = graphicsSource({
      lines: [[textCell()]],
      // Wire order deliberately above-first to prove layering is z-driven.
      placements: [placement({ image_id: 2, z: 0 }), placement({ image_id: 1, z: -1 })],
      images: new Map<number, unknown>([
        [1, below],
        [2, above],
      ]),
    });

    const { renderer, ctx } = buildRenderer();
    renderer.render(source, true);

    const draws = indexed(ctx, "drawImage");
    expect(draws).toHaveLength(2);
    expect(draws[0].args[0]).toBe(below);
    expect(draws[1].args[0]).toBe(above);

    const textIdx = ctx.calls.findIndex((c) => c.method === "fillText");
    const bgIdx = ctx.calls.findIndex((c) => c.method === "fillRect");
    expect(bgIdx).toBeGreaterThanOrEqual(0);
    expect(textIdx).toBeGreaterThanOrEqual(0);
    expect(bgIdx).toBeLessThan(draws[0].i);
    expect(draws[0].i).toBeLessThan(textIdx);
    expect(textIdx).toBeLessThan(draws[1].i);
  });

  it("draws same-layer placements in ascending z order", () => {
    const deep = { stub: "deep" };
    const shallow = { stub: "shallow" };
    const source = graphicsSource({
      lines: [[textCell()]],
      placements: [placement({ image_id: 1, z: -1 }), placement({ image_id: 2, z: -2 })],
      images: new Map<number, unknown>([
        [1, shallow],
        [2, deep],
      ]),
    });

    const { renderer, ctx } = buildRenderer();
    renderer.render(source, true);

    const draws = indexed(ctx, "drawImage");
    expect(draws.map((d) => d.args[0])).toEqual([deep, shallow]);
  });

  it("scales placements to the cell grid (9×16 cells)", () => {
    const bitmap = { stub: "geo" };
    const lines = Array.from({ length: 4 }, () => Array.from({ length: 6 }, () => textCell(0x20)));
    const source = graphicsSource({
      lines,
      placements: [placement({ image_id: 1, row: 1, col: 2, cols: 3, rows: 2, z: 0 })],
      images: new Map<number, unknown>([[1, bitmap]]),
    });

    const { renderer, ctx } = buildRenderer();
    renderer.render(source, true);

    const draws = indexed(ctx, "drawImage");
    expect(draws).toHaveLength(1);
    // x = 2*9, y = 1*16, w = 3*9, h = 2*16
    expect(draws[0].args).toEqual([bitmap, 18, 16, 27, 32]);
  });

  it("shifts placements down with the scroll offset instead of hiding them", () => {
    const bitmap = { stub: "scrolled" };
    const lines = Array.from({ length: 4 }, () => Array.from({ length: 6 }, () => textCell(0x20)));
    const source = graphicsSource({
      lines,
      placements: [placement({ image_id: 1, row: 1, col: 2, cols: 3, rows: 2, z: 0 })],
      images: new Map<number, unknown>([[1, bitmap]]),
    });

    const { renderer, ctx } = buildRenderer();
    // Scrolled 2 rows into history: active rows render 2 rows lower, and the image anchored to
    // them must shift identically.
    renderer.render(source, true, 2);

    const draws = indexed(ctx, "drawImage");
    expect(draws).toHaveLength(1);
    // x = 2*9, y = (1+2)*16, w = 3*9, h = 2*16
    expect(draws[0].args).toEqual([bitmap, 18, 48, 27, 32]);
  });

  it("paints deep-negative rows back into view when scrolled up to them", () => {
    const bitmap = { stub: "deep" };
    const lines = Array.from({ length: 4 }, () => Array.from({ length: 6 }, () => textCell(0x20)));
    const source = graphicsSource({
      lines,
      placements: [placement({ image_id: 1, row: -30, col: 0, cols: 1, rows: 2, z: 0 })],
      images: new Map<number, unknown>([[1, bitmap]]),
    });

    const { renderer, ctx } = buildRenderer();
    // The producer retains placements deep in scrollback (row = -30 means 30 lines above the
    // viewport top). Scrolled up by exactly that much, the image must paint at the top of the
    // canvas: y = (-30 + 30) * 16.
    renderer.render(source, true, 30);

    const draws = indexed(ctx, "drawImage");
    expect(draws).toHaveLength(1);
    expect(draws[0].args).toEqual([bitmap, 0, 0, 9, 32]);
  });

  it("draws negative rows at negative y (canvas clips)", () => {
    const bitmap = { stub: "clip" };
    const lines = [[textCell(0x20)], [textCell(0x20)]];
    const source = graphicsSource({
      lines,
      placements: [placement({ image_id: 1, row: -1, col: 0, cols: 1, rows: 2, z: 0 })],
      images: new Map<number, unknown>([[1, bitmap]]),
    });

    const { renderer, ctx } = buildRenderer();
    renderer.render(source, true);

    const draws = indexed(ctx, "drawImage");
    expect(draws).toHaveLength(1);
    expect(draws[0].args).toEqual([bitmap, 0, -16, 9, 32]);
  });

  it("crops to the source rect with a 9-arg drawImage", () => {
    const bitmap = { stub: "crop", width: 10, height: 12 };
    const lines = Array.from({ length: 4 }, () => Array.from({ length: 6 }, () => textCell(0x20)));
    const source = graphicsSource({
      lines,
      placements: [
        placement({ image_id: 1, row: 1, col: 2, cols: 3, rows: 2, z: 0, src: [2, 3, 4, 5] }),
      ],
      images: new Map<number, unknown>([[1, bitmap]]),
    });

    const { renderer, ctx } = buildRenderer();
    renderer.render(source, true);

    const draws = indexed(ctx, "drawImage");
    expect(draws).toHaveLength(1);
    // sx,sy,sw,sh from the source rect; dest = cell-grid rect (2*9, 1*16, 3*9, 2*16).
    expect(draws[0].args).toEqual([bitmap, 2, 3, 4, 5, 18, 16, 27, 32]);
  });

  it("clamps the source rect to the bitmap; w/h 0 extend to the image edge", () => {
    const bitmap = { stub: "clamp", width: 10, height: 12 };
    const source = graphicsSource({
      lines: [[textCell(0x20)]],
      // w=0 → to the right edge; h=100 → clamped to the bottom edge.
      placements: [placement({ image_id: 1, src: [4, 2, 0, 100] })],
      images: new Map<number, unknown>([[1, bitmap]]),
    });

    const { renderer, ctx } = buildRenderer();
    renderer.render(source, true);

    const draws = indexed(ctx, "drawImage");
    expect(draws).toHaveLength(1);
    expect(draws[0].args).toEqual([bitmap, 4, 2, 6, 10, 0, 0, 9, 16]);
  });

  it("skips placements whose source rect clamps to nothing", () => {
    const bitmap = { stub: "empty", width: 10, height: 12 };
    const source = graphicsSource({
      lines: [[textCell(0x20)]],
      // Source left edge at/past the bitmap's right edge: nothing to sample.
      placements: [placement({ image_id: 1, src: [10, 0, 5, 5] })],
      images: new Map<number, unknown>([[1, bitmap]]),
    });

    const { renderer, ctx } = buildRenderer();
    renderer.render(source, true);

    expect(ctx.calls.some((c) => c.method === "drawImage")).toBe(false);
  });

  it("shifts the destination by the cell offset without resizing it", () => {
    const bitmap = { stub: "offset" };
    const source = graphicsSource({
      lines: [[textCell(0x20)]],
      placements: [placement({ image_id: 1, off: [4, 8] })],
      images: new Map<number, unknown>([[1, bitmap]]),
    });

    const { renderer, ctx } = buildRenderer();
    renderer.render(source, true);

    const draws = indexed(ctx, "drawImage");
    expect(draws).toHaveLength(1);
    // DPR 1: device px = CSS px, so the offset applies verbatim; the dest
    // size stays the full cell extent (9×16).
    expect(draws[0].args).toEqual([bitmap, 4, 8, 9, 16]);
  });

  it("treats cell offsets as device pixels (divided by the DPR)", () => {
    const bitmap = { stub: "dpr" };
    const source = graphicsSource({
      lines: [[textCell(0x20)]],
      placements: [placement({ image_id: 1, off: [4, 8] })],
      images: new Map<number, unknown>([[1, bitmap]]),
    });

    // The producer clamps X=/Y= against the DEVICE-pixel cell size the client
    // reports (cellPixelSize = CSS metrics × DPR), so the renderer must
    // convert them back into its CSS drawing space.
    const { renderer, ctx } = buildRenderer(2);
    renderer.render(source, true);

    const draws = indexed(ctx, "drawImage");
    expect(draws).toHaveLength(1);
    expect(draws[0].args).toEqual([bitmap, 2, 4, 9, 16]);
  });

  it("combines a cropped source with an offset destination", () => {
    const bitmap = { stub: "both", width: 10, height: 12 };
    const lines = [Array.from({ length: 6 }, () => textCell(0x20))];
    const source = graphicsSource({
      lines,
      placements: [
        placement({
          image_id: 1,
          row: 0,
          col: 1,
          cols: 2,
          rows: 1,
          src: [0, 0, 5, 6],
          off: [3, 0],
        }),
      ],
      images: new Map<number, unknown>([[1, bitmap]]),
    });

    const { renderer, ctx } = buildRenderer();
    renderer.render(source, true);

    const draws = indexed(ctx, "drawImage");
    expect(draws).toHaveLength(1);
    // Crop [0,0,5,6]; dest shifted right 3px from col 1 (9+3=12), 2×1 cells.
    expect(draws[0].args).toEqual([bitmap, 0, 0, 5, 6, 12, 0, 18, 16]);
  });

  it("draws nothing for placements whose bitmap has not arrived", () => {
    const source = graphicsSource({
      lines: [[textCell()]],
      placements: [placement({ image_id: 5 })],
      images: new Map(),
    });

    const { renderer, ctx } = buildRenderer();
    renderer.render(source, true);

    expect(ctx.calls.some((c) => c.method === "drawImage")).toBe(false);
    expect(ctx.calls.some((c) => c.method === "fillText")).toBe(true);
  });

  it("clearing placements forces one repaint that erases the image, then goes idle", () => {
    const bitmap = { stub: "gone" };
    const { renderer, ctx } = buildRenderer();

    renderer.render(
      graphicsSource({
        lines: [[textCell()]],
        placements: [placement({ image_id: 1 })],
        images: new Map<number, unknown>([[1, bitmap]]),
      }),
      true,
    );
    expect(ctx.calls.some((c) => c.method === "drawImage")).toBe(true);

    // Next frame: placements cleared, no dirty rows, no forced render — the
    // renderer must still repaint once to erase the stale image pixels.
    const cleared = graphicsSource({
      lines: [[textCell()]],
      placements: [],
      images: new Map(),
      dirty: false,
    });
    ctx.calls.splice(0);
    renderer.render(cleared, false);
    expect(ctx.calls.some((c) => c.method === "fillText")).toBe(true);
    expect(ctx.calls.some((c) => c.method === "drawImage")).toBe(false);

    // And the frame after that is idle again (no repaint storm).
    ctx.calls.splice(0);
    renderer.render(cleared, false);
    expect(ctx.calls.some((c) => c.method === "fillText")).toBe(false);
  });

  it("draws no glyph for kitty unicode placeholder cells (U+10EEEE)", () => {
    // Placeholder cell next to a normal text cell: only the text cell may
    // reach fillText — the placeholder would render as tofu under the image
    // the producer derives from it.
    const source = graphicsSource({
      lines: [[textCell(0x10eeee), textCell(0x41)]],
      placements: [],
    });

    const { renderer, ctx } = buildRenderer();
    renderer.render(source, true);

    const texts = indexed(ctx, "fillText");
    expect(texts).toHaveLength(1);
    expect(texts[0].args[0]).toBe("A");
  });
});
