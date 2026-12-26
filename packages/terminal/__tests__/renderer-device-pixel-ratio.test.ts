import { describe, expect, it } from "vitest";
import { CanvasRenderer } from "../lib/renderer";
import { RecordingCanvasContext, makeFakeCanvas } from "./fakes/recording-canvas";

describe("CanvasRenderer device pixel ratio", () => {
  it("re-sizes the backing store for a new ratio and keeps the CSS size", () => {
    const ctx = new RecordingCanvasContext();
    const canvas = makeFakeCanvas(ctx);
    const renderer = new CanvasRenderer(canvas, {
      fontSize: 15,
      fontFamily: "monospace",
      devicePixelRatio: 1,
    });
    renderer.resize(10, 2);
    const cssWidth = parseFloat(canvas.style.width);
    const cssHeight = parseFloat(canvas.style.height);
    expect(canvas.width).toBe(Math.ceil(cssWidth));

    renderer.setDevicePixelRatio(2);

    expect(canvas.width).toBe(Math.ceil(cssWidth * 2));
    expect(canvas.height).toBe(Math.ceil(cssHeight * 2));
    expect(parseFloat(canvas.style.width)).toBe(cssWidth);
  });

  it("rejects a ratio whose backing store exceeds the budget and keeps the current one", () => {
    const ctx = new RecordingCanvasContext();
    const canvas = makeFakeCanvas(ctx);
    const renderer = new CanvasRenderer(canvas, {
      fontSize: 15,
      fontFamily: "monospace",
      devicePixelRatio: 1,
    });
    renderer.resize(500, 300);
    const width = canvas.width;

    expect(() => renderer.setDevicePixelRatio(2)).toThrow(RangeError);
    expect(canvas.width).toBe(width);
    // Still at the old ratio: the same request is rejected again.
    expect(() => renderer.setDevicePixelRatio(2)).toThrow(RangeError);
  });
});
