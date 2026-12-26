import { describe, expect, it } from "vitest";
import { CanvasRenderer } from "../lib/renderer";
import { RecordingCanvasContext, makeFakeCanvas } from "./fakes/recording-canvas";

function build(opts: Record<string, unknown>): CanvasRenderer {
  return new CanvasRenderer(makeFakeCanvas(new RecordingCanvasContext()), {
    fontSize: 15,
    devicePixelRatio: 1,
    ...opts,
  });
}

describe("CanvasRenderer fontMetrics override", () => {
  it("derives the cell box from exact font metrics scaled to the font size", () => {
    // JetBrains Mono v2.304 @ 15px: (1020 + 300)/1000 * 15 = 19.8 -> 20.
    const renderer = build({
      fontMetrics: { unitsPerEm: 1000, ascent: 1020, descent: 300, lineGap: 0 },
    });
    // width comes from the stubbed measureText('M') = 9; height/baseline from metrics.
    expect(renderer.getMetrics()).toEqual({ width: 9, height: 20, baseline: 16 });
  });

  it("falls back to measured fontBoundingBox when no metrics are supplied", () => {
    // Stub fontBoundingBox 13/3 -> faceHeight 16.
    expect(build({}).getMetrics().height).toBe(16);
  });

  it("measures a new font family instead of keeping the previous face's metrics", () => {
    const renderer = build({
      fontMetrics: { unitsPerEm: 1000, ascent: 1020, descent: 300, lineGap: 0 },
    });
    expect(renderer.getMetrics().height).toBe(20);
    renderer.setFontFamily("other-mono");
    expect(renderer.getMetrics().height).toBe(16);
  });

  it("measures the face again when the exact metrics are removed", () => {
    const renderer = build({
      fontMetrics: { unitsPerEm: 1000, ascent: 1020, descent: 300, lineGap: 0 },
    });
    renderer.setFontMetrics(undefined);
    expect(renderer.getMetrics()).toEqual(build({}).getMetrics());
  });
});
