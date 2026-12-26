import { describe, expect, it } from "vitest";
import { computeCellMetrics } from "../lib/font-metrics";

describe("computeCellMetrics", () => {
  it("derives cell size from font ascent/descent with VtEngine rounding", () => {
    // JetBrains Mono @ 15px: ascent 1.02em, descent 0.30em, no line gap.
    const metrics = computeCellMetrics({
      ascent: 15.3,
      descent: 4.5,
      lineGap: 0,
      advance: 9,
    });

    expect(metrics).toEqual({ width: 9, height: 20, baseline: 16 });
  });

  it("splits the line gap so the glyph is vertically centered", () => {
    // 4px of leading must land 2px above the ascent and 2px below the descent.
    const metrics = computeCellMetrics({
      ascent: 10,
      descent: 2,
      lineGap: 4,
      advance: 8,
    });

    // faceHeight = 16, baseline (top->baseline) = 12 → top margin 2, bottom margin 2.
    expect(metrics).toEqual({ width: 8, height: 16, baseline: 12 });
  });

  it("rounds the advance width to the nearest pixel (not ceil)", () => {
    expect(computeCellMetrics({ ascent: 10, descent: 2, lineGap: 0, advance: 8.4 }).width).toBe(8);
    expect(computeCellMetrics({ ascent: 10, descent: 2, lineGap: 0, advance: 8.6 }).width).toBe(9);
  });

  it("scales cell height by the lineHeight multiplier and re-centers the glyph", () => {
    // faceHeight 12 → 12*1.5 = 18; the extra 6px splits 3 above / 3 below,
    // so the baseline drops from 10 to 13 and the glyph stays centered.
    const m = computeCellMetrics({ ascent: 10, descent: 2, lineGap: 0, advance: 8 }, 1.5);
    expect(m).toEqual({ width: 8, height: 18, baseline: 13 });
  });

  it("leaves metrics unchanged at the default lineHeight of 1", () => {
    const base = { ascent: 10, descent: 2, lineGap: 0, advance: 8 };
    expect(computeCellMetrics(base, 1)).toEqual(computeCellMetrics(base));
  });
});
