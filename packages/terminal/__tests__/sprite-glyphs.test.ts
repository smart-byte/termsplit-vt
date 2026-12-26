import { describe, expect, it } from "vitest";
import { drawSpriteGlyph, fillRectSnapped } from "../lib/sprite-glyphs";
import { RecordingCanvasContext } from "./fakes/recording-canvas";

describe("sprite glyph renderer", () => {
  it("draws full and partial block elements from cell metrics", () => {
    const ctx = new RecordingCanvasContext() as unknown as CanvasRenderingContext2D;

    expect(drawSpriteGlyph(ctx, 0x2588, 0, 0, 9, 16, 1)).toBe(true);
    expect(drawSpriteGlyph(ctx, 0x2584, 9, 0, 9, 16, 1)).toBe(true);

    expect((ctx as unknown as RecordingCanvasContext).calls).toEqual([
      { method: "fillRect", args: [0, 0, 9, 16] },
      { method: "fillRect", args: [9, 8, 9, 8] },
    ]);
  });

  it("draws braille dots without browser font fallback", () => {
    const ctx = new RecordingCanvasContext() as unknown as CanvasRenderingContext2D;

    expect(drawSpriteGlyph(ctx, 0x28ff, 0, 0, 9, 16, 1)).toBe(true);

    const calls = (ctx as unknown as RecordingCanvasContext).calls;
    expect(calls).toHaveLength(8);
    expect(calls.every((call) => call.method === "fillRect")).toBe(true);
  });

  it("draws legacy-computing sextants from fractional cell regions", () => {
    const ctx = new RecordingCanvasContext() as unknown as CanvasRenderingContext2D;

    expect(drawSpriteGlyph(ctx, 0x1fb00, 0, 0, 9, 16, 1)).toBe(true);

    expect((ctx as unknown as RecordingCanvasContext).calls).toEqual([
      { method: "fillRect", args: [0, 0, 5, 5] },
    ]);
  });

  it("draws octants with one rectangle per filled eighth or pair of them", () => {
    const rects = (codepoint: number) => {
      const ctx = new RecordingCanvasContext();
      expect(
        drawSpriteGlyph(ctx as unknown as CanvasRenderingContext2D, codepoint, 0, 0, 8, 16, 1),
      ).toBe(true);
      return ctx.calls.map((call) => call.args);
    };
    // The names in the Unicode block list the filled eighths: OCTANT-3, OCTANT-23, OCTANT-2345678.
    expect(rects(0x1cd00)).toEqual([[0, 4, 4, 4]]);
    expect(rects(0x1cd01)).toEqual([
      [4, 0, 4, 4],
      [0, 4, 4, 4],
    ]);
    expect(rects(0x1cde5)).toEqual([
      [4, 0, 4, 4],
      [0, 4, 8, 4],
      [0, 8, 8, 4],
      [0, 12, 8, 4],
    ]);
    // Single eighths in the corners and pairs at the sides have code points of their own.
    expect(rects(0x1cea8)).toEqual([[0, 0, 4, 4]]);
    expect(rects(0x1ceab)).toEqual([[4, 0, 4, 4]]);
    expect(rects(0x1cea3)).toEqual([[0, 12, 4, 4]]);
    expect(rects(0x1cea0)).toEqual([[4, 12, 4, 4]]);
    expect(rects(0x1fbe6)).toEqual([
      [0, 4, 4, 4],
      [0, 8, 4, 4],
    ]);
    expect(rects(0x1fbe7)).toEqual([
      [4, 4, 4, 4],
      [4, 8, 4, 4],
    ]);
  });

  it("ends blocks on device pixels, not on CSS pixels", () => {
    const rects = (codepoint: number) => {
      const ctx = new RecordingCanvasContext();
      drawSpriteGlyph(ctx as unknown as CanvasRenderingContext2D, codepoint, 0, 0, 3, 6, 2);
      return ctx.calls.map((call) => call.args);
    };
    expect(rects(0x258c)).toEqual([[0, 0, 1.5, 6]]); // left half
    expect(rects(0x1fb82)).toEqual([[0, 0, 3, 1.5]]); // upper quarter
    expect(rects(0x2597)).toEqual([[1.5, 3, 1.5, 3]]); // lower right quadrant
    expect(rects(0x1cd00)).toEqual([[0, 1.5, 1.5, 1.5]]); // third eighth
  });

  it("draws every octant differently", () => {
    const seen = new Set<string>();
    for (let codepoint = 0x1cd00; codepoint <= 0x1cde5; codepoint++) {
      const ctx = new RecordingCanvasContext();
      drawSpriteGlyph(ctx as unknown as CanvasRenderingContext2D, codepoint, 0, 0, 8, 16, 1);
      seen.add(JSON.stringify(ctx.calls));
    }
    expect(seen.size).toBe(230);
  });

  it("draws smooth mosaics as filled polygons", () => {
    const ctx = new RecordingCanvasContext() as unknown as CanvasRenderingContext2D;

    expect(drawSpriteGlyph(ctx, 0x1fb3d, 0, 0, 9, 15, 1)).toBe(true);

    expect((ctx as unknown as RecordingCanvasContext).calls).toEqual([
      { method: "beginPath", args: [] },
      { method: "moveTo", args: [0, 10] },
      { method: "lineTo", args: [0, 15] },
      { method: "lineTo", args: [9, 15] },
      { method: "closePath", args: [] },
      { method: "fill", args: [] },
    ]);
  });

  it("draws legacy-computing one-eighth progress bar slices", () => {
    const ctx = new RecordingCanvasContext() as unknown as CanvasRenderingContext2D;

    expect(drawSpriteGlyph(ctx, 0x1fb82, 0, 0, 9, 16, 1)).toBe(true);
    expect(drawSpriteGlyph(ctx, 0x1fb87, 9, 0, 9, 16, 1)).toBe(true);

    expect((ctx as unknown as RecordingCanvasContext).calls).toEqual([
      { method: "fillRect", args: [0, 0, 9, 4] },
      { method: "fillRect", args: [16, 0, 2, 16] },
    ]);
  });

  it("draws geometric corner triangles used by terminal art", () => {
    const ctx = new RecordingCanvasContext() as unknown as CanvasRenderingContext2D;

    expect(drawSpriteGlyph(ctx, 0x25e2, 0, 0, 9, 16, 1)).toBe(true);

    expect((ctx as unknown as RecordingCanvasContext).calls).toEqual([
      { method: "beginPath", args: [] },
      { method: "moveTo", args: [0, 16] },
      { method: "lineTo", args: [9, 16] },
      { method: "lineTo", args: [9, 0] },
      { method: "closePath", args: [] },
      { method: "fill", args: [] },
    ]);
  });

  it("draws powerline separators as paths", () => {
    const ctx = new RecordingCanvasContext() as unknown as CanvasRenderingContext2D;

    expect(drawSpriteGlyph(ctx, 0xe0b0, 0, 0, 9, 16, 1)).toBe(true);

    expect((ctx as unknown as RecordingCanvasContext).calls).toEqual([
      { method: "beginPath", args: [] },
      { method: "moveTo", args: [0, 0] },
      { method: "lineTo", args: [9, 8] },
      { method: "lineTo", args: [0, 16] },
      { method: "closePath", args: [] },
      { method: "fill", args: [] },
    ]);
  });

  it("draws rounded box corners as VtEngine-style sprite arcs", () => {
    const ctx = new RecordingCanvasContext() as unknown as CanvasRenderingContext2D;
    const radius = 4.5;
    const control = radius * (((Math.SQRT2 - 1) * 4) / 3);

    expect(drawSpriteGlyph(ctx, 0x256d, 0, 0, 9, 16, 1)).toBe(true);

    expect((ctx as unknown as RecordingCanvasContext).calls).toEqual([
      { method: "beginPath", args: [] },
      { method: "moveTo", args: [4.5, 16] },
      { method: "lineTo", args: [4.5, 12] },
      { method: "bezierCurveTo", args: [4.5, 12 - control, 9 - control, 7.5, 9, 7.5] },
      { method: "lineTo", args: [9, 7.5] },
      { method: "stroke", args: [] },
    ]);
  });

  it("strokes sprite paths with the current foreground color", () => {
    class StrokeCaptureContext extends RecordingCanvasContext {
      readonly strokeStyles: unknown[] = [];

      override stroke(): void {
        this.strokeStyles.push(this.strokeStyle);
        super.stroke();
      }
    }

    const ctx = new StrokeCaptureContext() as unknown as CanvasRenderingContext2D;
    ctx.fillStyle = "rgb(240, 240, 240)";
    ctx.strokeStyle = "rgb(0, 0, 0)";

    expect(drawSpriteGlyph(ctx, 0x256d, 0, 0, 9, 16, 1)).toBe(true);

    const captured = ctx as unknown as StrokeCaptureContext;
    expect(captured.strokeStyles).toEqual(["rgb(240, 240, 240)"]);
    expect(captured.strokeStyle).toBe("rgb(0, 0, 0)");
  });

  it("draws straight box lines without overlapping half-segments", () => {
    const ctx = new RecordingCanvasContext() as unknown as CanvasRenderingContext2D;

    expect(drawSpriteGlyph(ctx, 0x2500, 0, 0, 9, 16, 1)).toBe(true);
    expect(drawSpriteGlyph(ctx, 0x2502, 9, 0, 9, 16, 1)).toBe(true);

    expect((ctx as unknown as RecordingCanvasContext).calls).toEqual([
      { method: "fillRect", args: [0, 7, 9, 1] },
      { method: "fillRect", args: [13, 0, 1, 16] },
    ]);
  });

  it("keeps box line weight across rows at a fractional device pixel ratio", () => {
    const ctx = new RecordingCanvasContext() as unknown as CanvasRenderingContext2D;

    for (let row = 0; row < 4; row++) {
      expect(drawSpriteGlyph(ctx, 0x2500, 0, row * 17, 9, 17, 1.5)).toBe(true);
    }

    const deviceHeights = (ctx as unknown as RecordingCanvasContext).calls.map((call) =>
      Math.round((call.args as number[])[3] * 1.5),
    );
    expect(new Set(deviceHeights).size).toBe(1);
  });

  it("draws double box lines as two non-overlapping rails", () => {
    const ctx = new RecordingCanvasContext() as unknown as CanvasRenderingContext2D;

    expect(drawSpriteGlyph(ctx, 0x2550, 0, 0, 9, 16, 1)).toBe(true);
    expect(drawSpriteGlyph(ctx, 0x2551, 9, 0, 9, 16, 1)).toBe(true);

    expect((ctx as unknown as RecordingCanvasContext).calls).toEqual([
      { method: "fillRect", args: [0, 6, 9, 1] },
      { method: "fillRect", args: [0, 8, 9, 1] },
      { method: "fillRect", args: [12, 0, 1, 16] },
      { method: "fillRect", args: [14, 0, 1, 16] },
    ]);
  });

  it("handles mixed-weight box drawing codepoints via sprites", () => {
    const ctx = new RecordingCanvasContext() as unknown as CanvasRenderingContext2D;

    expect(drawSpriteGlyph(ctx, 0x250d, 0, 0, 9, 16, 1)).toBe(true);

    expect((ctx as unknown as RecordingCanvasContext).calls).toEqual([
      { method: "fillRect", args: [4, 7, 5, 2] },
      { method: "fillRect", args: [4, 7, 1, 9] },
    ]);
  });

  it("draws flipped powerline extra separators as filled quadrilaterals", () => {
    const ctx = new RecordingCanvasContext() as unknown as CanvasRenderingContext2D;

    expect(drawSpriteGlyph(ctx, 0xe0d4, 0, 0, 9, 16, 1)).toBe(true);

    expect((ctx as unknown as RecordingCanvasContext).calls).toEqual([
      { method: "beginPath", args: [] },
      { method: "moveTo", args: [9, 0] },
      { method: "lineTo", args: [0, 0] },
      { method: "lineTo", args: [4.5, 7.5] },
      { method: "lineTo", args: [9, 7.5] },
      { method: "closePath", args: [] },
      { method: "fill", args: [] },
      { method: "beginPath", args: [] },
      { method: "moveTo", args: [9, 16] },
      { method: "lineTo", args: [0, 16] },
      { method: "lineTo", args: [4.5, 8.5] },
      { method: "lineTo", args: [9, 8.5] },
      { method: "closePath", args: [] },
      { method: "fill", args: [] },
    ]);
  });

  it("draws rounded powerline caps without browser font fallback", () => {
    const ctx = new RecordingCanvasContext() as unknown as CanvasRenderingContext2D;

    expect(drawSpriteGlyph(ctx, 0xe0b4, 0, 0, 9, 16, 1)).toBe(true);
    expect(drawSpriteGlyph(ctx, 0xe0b5, 9, 0, 9, 16, 1)).toBe(true);

    const calls = (ctx as unknown as RecordingCanvasContext).calls;
    expect(calls.filter((c) => c.method === "bezierCurveTo")).toHaveLength(4);
    expect(calls.map((c) => c.method)).toContain("fill");
    expect(calls.map((c) => c.method)).toContain("stroke");
  });

  it("draws Kitty branch PUA nodes as cell-metric sprites", () => {
    const ctx = new RecordingCanvasContext() as unknown as CanvasRenderingContext2D;

    expect(drawSpriteGlyph(ctx, 0xf60d, 0, 0, 9, 16, 1)).toBe(true);

    expect((ctx as unknown as RecordingCanvasContext).calls).toEqual([
      { method: "fillRect", args: [4, 0, 1, 4] },
      { method: "fillRect", args: [8, 7, 1, 1] },
      { method: "fillRect", args: [4, 11, 1, 5] },
      { method: "fillRect", args: [0, 7, 1, 1] },
      { method: "beginPath", args: [] },
      { method: "arc", args: [4.5, 7.5, 4, 0, Math.PI * 2] },
      { method: "closePath", args: [] },
      { method: "stroke", args: [] },
    ]);
  });

  it("draws post-1FB97 legacy-computing glyphs as sprites", () => {
    const ctx = new RecordingCanvasContext() as unknown as CanvasRenderingContext2D;

    expect(drawSpriteGlyph(ctx, 0x1fb98, 0, 0, 9, 16, 1)).toBe(true);
    expect(drawSpriteGlyph(ctx, 0x1fb9a, 9, 0, 9, 16, 1)).toBe(true);

    const calls = (ctx as unknown as RecordingCanvasContext).calls;
    expect(calls.map((c) => c.method)).toContain("stroke");
    expect(calls.map((c) => c.method)).toContain("fill");
  });

  it("snaps adjacent rectangles to shared physical-pixel boundaries", () => {
    const ctx = new RecordingCanvasContext() as unknown as CanvasRenderingContext2D;

    fillRectSnapped(ctx, 1.5, 0, 0, 9, 16);
    fillRectSnapped(ctx, 1.5, 9, 0, 9, 16);

    const calls = (ctx as unknown as RecordingCanvasContext).calls;
    const first = calls[0].args as number[];
    const second = calls[1].args as number[];
    expect(first[0] + first[2]).toBeCloseTo(second[0]);
  });
});
