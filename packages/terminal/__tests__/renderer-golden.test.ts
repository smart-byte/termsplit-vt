/**
 * Locks the Canvas2D draw-call stream of CanvasRenderer for the baseline FrameUpdate fixtures.
 * A change to the sequence fails the snapshots and must be reviewed. DPR is forced to 1.
 */

import { describe, it, expect } from "vitest";
import { CanvasRenderer } from "../lib/renderer";
import { FrameStateSource } from "../lib/sources/frame-source";
import type { FrameUpdate } from "../lib/types/frame";
import { RecordingCanvasContext, makeFakeCanvas } from "./fakes/recording-canvas";

import simpleText from "./fixtures/frames/simple-text.json";
import cursorBlock from "./fixtures/frames/cursor-block.json";
import hyperlink from "./fixtures/frames/hyperlink.json";
import wideChars from "./fixtures/frames/wide-chars.json";

const fixtures: Array<{ name: string; frame: FrameUpdate }> = [
  { name: "simple-text", frame: simpleText as FrameUpdate },
  { name: "cursor-block", frame: cursorBlock as FrameUpdate },
  { name: "hyperlink", frame: hyperlink as FrameUpdate },
  { name: "wide-chars", frame: wideChars as FrameUpdate },
];

/**
 * The renderer internally calls document.createElement('canvas').getContext('2d') for font
 * measurement. That uses the global no-op polyfill (setup.ts) and returns fixed 9×16
 * metrics. The main rendering canvas uses our RecordingCanvasContext so every draw
 * call is captured.
 */
function buildRenderer(): { renderer: CanvasRenderer; ctx: RecordingCanvasContext } {
  const ctx = new RecordingCanvasContext();
  const fakeCanvas = makeFakeCanvas(ctx);
  const renderer = new CanvasRenderer(fakeCanvas, {
    fontSize: 15,
    fontFamily: "monospace",
    // Force DPR=1 so pixel coordinates are exactly 1:1 with CSS arithmetic.
    devicePixelRatio: 1,
    cursorBlink: false,
  });
  return { renderer, ctx };
}

function buildSource(frame: FrameUpdate): FrameStateSource {
  const source = new FrameStateSource();
  source.onFrame(frame);
  return source;
}

describe("CanvasRenderer goldens", () => {
  for (const { name, frame } of fixtures) {
    it(`renders ${name} as expected draw-call stream`, () => {
      const source = buildSource(frame);
      const { renderer, ctx } = buildRenderer();

      // Resize the canvas to match the frame dimensions before rendering so
      // the renderer doesn't immediately force a resize + full-redraw that
      // would fill the canvas with background prior to the resize fillRect.
      const dims = source.getDimensions();

      // render() with forceAll=true to capture the complete initial draw.
      renderer.render(
        source,
        /* forceAll */ true,
        /* viewportY */ 0,
        /* scrollbackProvider */ undefined,
        /* scrollbarOpacity */ 0,
      );

      // Sanity: verify that at least one fillText call was recorded for
      // fixtures that contain non-space cells.
      const fillTextCalls = ctx.calls.filter((c) => c.method === "fillText");
      const nonSpaceCells =
        frame.rows?.flatMap((r) => r.cells.filter((c) => c.codepoint !== 32 && c.width !== 0)) ??
        [];
      if (nonSpaceCells.length > 0) {
        expect(fillTextCalls.length).toBeGreaterThan(0);
      }

      expect(ctx.calls).toMatchSnapshot();

      const fillRectCalls = ctx.calls.filter((c) => c.method === "fillRect");
      expect(fillRectCalls.length).toBeGreaterThan(0);

      expect(dims.rows).toBeGreaterThan(0);
      expect(dims.cols).toBeGreaterThan(0);
    });
  }
});

it("scroll row reuse paints the same glyphs as a full snapshot", () => {
  const template = simpleText as FrameUpdate;
  if (!("Full" in template.payload)) throw new Error("fixture must be full");
  const row = template.payload.Full[0];
  const initial: FrameUpdate = { ...template, sequence: 1, payload: { Full: [row, row, row] } };
  const replacement = {
    ...row,
    cells: row.cells.map((cell) => ({ ...cell, codepoint: cell.codepoint === 32 ? 32 : 90 })),
  };
  const glyphs = [];
  for (const scroll of [false, true]) {
    const source = buildSource(initial);
    const { renderer, ctx } = buildRenderer();
    renderer.render(source, true, 0, undefined, 0);
    source.clearDirty();
    ctx.calls.length = 0;
    source.onFrame({
      ...template,
      sequence: 2,
      payload: scroll
        ? { Scroll: { base_sequence: 1, offset: 1, rows: [{ ...replacement, y: 2 }] } }
        : { Full: [row, row, replacement] },
    });
    renderer.render(source, false, 0, undefined, 0);
    glyphs.push(ctx.calls.filter((call) => call.method === "fillText"));
    source.dispose();
    renderer.dispose();
  }
  expect(glyphs[0].length).toBeGreaterThan(0);
  expect(glyphs[1]).toEqual(glyphs[0]);
});
