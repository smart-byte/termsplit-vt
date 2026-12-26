import { describe, expect, test, vi } from "vitest";
import { CanvasRenderer } from "../lib/renderer";
import { FrameStateSource } from "../lib/sources/frame-source";
import type { FrameUpdate, FramePayload, WireCell } from "../lib/types/frame";
import { RecordingCanvasContext, makeFakeCanvas } from "./fakes/recording-canvas";

const cells = (n: number): WireCell[] => [
  {
    codepoint: 65 + n,
    fg: "Default",
    bg: "Default",
    flags: 0,
    width: 1,
    hyperlink_id: 0,
    grapheme_idx: 0,
  },
];
function frame(sequence: number, payload: FramePayload): FrameUpdate {
  return {
    sequence,
    session_id: "s",
    stream_epoch: "e",
    payload,
    modes: 0,
    hyperlinks: [],
    cursor: { x: 0, y: 7, visible: false, blinking: false, shape: "Block" },
  };
}
const full = (seq = 1) =>
  frame(seq, { Full: Array.from({ length: 8 }, (_, y) => ({ cells: cells(y), wrapped: false })) });
const scroll = (seq: number, offset = 1) =>
  frame(seq, {
    Scroll: {
      base_sequence: seq - 1,
      offset,
      rows: Array.from({ length: offset }, (_, i) => ({
        y: 8 - offset + i,
        cells: cells(seq + i),
        wrapped: false,
      })),
    },
  });
const edit = (seq: number, y: number) =>
  frame(seq, { Incremental: [{ y, cells: cells(seq), wrapped: false }] });

function setup() {
  const ctx = new RecordingCanvasContext();
  const renderer = new CanvasRenderer(makeFakeCanvas(ctx), {
    fontSize: 15,
    cursorBlink: false,
    devicePixelRatio: 1,
    fontMetrics: { unitsPerEm: 1000, ascent: 1000, descent: 333, lineGap: 0 },
  });
  const source = new FrameStateSource(1, 8);
  source.onFrame(full());
  renderer.render(source);
  ctx.calls.length = 0;
  return { source, renderer, ctx };
}
const copies = (ctx: RecordingCanvasContext) => ctx.calls.filter((c) => c.method === "drawImage");

describe("paint-relative scroll damage", () => {
  test("composes edits and multiple scrolls before the next paint", () => {
    const { source, renderer, ctx } = setup();
    source.onFrame(scroll(2));
    renderer.render(source);
    ctx.calls.length = 0;
    source.onFrame(edit(3, 3));
    source.onFrame(scroll(4));
    source.onFrame(edit(5, 4));
    source.onFrame(scroll(6));
    expect(source.getRenderScrollDamage()?.offset).toBe(2);
    expect([...source.getRenderScrollDamage()!.dirtyRows].sort()).toEqual([1, 3, 6, 7]);
    renderer.render(source);
    expect(copies(ctx)).toHaveLength(1);
    expect(source.getRenderScrollDamage()).toBeNull();
    renderer.dispose();
    source.dispose();
  });
  test("measures glyph bounds only after scrolling, then reuses the painted baseline", () => {
    const { source, renderer, ctx } = setup();
    const measure = vi.spyOn(ctx, "measureText");
    source.onFrame(full(2));
    renderer.render(source);
    expect(measure).not.toHaveBeenCalled();
    source.onFrame(scroll(3));
    renderer.render(source);
    expect(measure).toHaveBeenCalled();
    expect(copies(ctx)).toHaveLength(0);
    source.onFrame(scroll(4));
    renderer.render(source);
    expect(copies(ctx)).toHaveLength(1);
    renderer.dispose();
    source.dispose();
  });

  test("does not reuse an unpainted Full or an entirely replaced viewport", () => {
    const source = new FrameStateSource(1, 8);
    source.onFrame(full());
    source.onFrame(scroll(2));
    expect(source.getRenderScrollDamage()).toBeNull();
    source.clearDirty();
    source.onFrame(scroll(3, 4));
    source.onFrame(scroll(4, 4));
    expect(source.getRenderScrollDamage()).toBeNull();
    expect(source.needsFullRedraw()).toBe(true);
    source.dispose();
  });
  test("a Full or theme change invalidates accumulated scroll damage", () => {
    const { source, renderer } = setup();
    source.onFrame(scroll(2));
    source.onFrame(full(3));
    expect(source.getRenderScrollDamage()).toBeNull();
    renderer.render(source);
    source.onFrame(scroll(4));
    source.setTheme({ r: 1, g: 2, b: 3 }, { r: 4, g: 5, b: 6 });
    expect(source.getRenderScrollDamage()).toBeNull();
    renderer.dispose();
    source.dispose();
  });
  test("v2 producer gaps still compose against the painted baseline", () => {
    const { source, renderer, ctx } = setup();
    source.onFrame(scroll(2));
    renderer.render(source);
    ctx.calls.length = 0;
    const update = scroll(10);
    if ("Scroll" in update.payload) update.payload.Scroll.base_sequence = 2;
    source.onFrame(update);
    source.onFrame(scroll(11));
    renderer.render(source);
    expect(copies(ctx)).toHaveLength(1);
    renderer.dispose();
    source.dispose();
  });
  test.each(["forced", "theme", "font", "clear", "search", "hover", "history"])(
    "falls back after %s invalidation",
    (kind) => {
      const { source, renderer, ctx } = setup();
      source.onFrame(scroll(2));
      renderer.render(source);
      ctx.calls.length = 0;
      source.onFrame(scroll(3));
      if (kind === "theme") renderer.setTheme({ foreground: "#abcdef" });
      if (kind === "font") renderer.remeasureFont();
      if (kind === "clear") renderer.clear();
      if (kind === "search")
        renderer.setSearchHighlights([{ startRow: 0, endRow: 0, startCol: 0, endCol: 1 }], 0);
      if (kind === "hover") renderer.setHoveredHyperlinkId(1);
      renderer.render(source, kind === "forced", kind === "history" ? 1 : 0);
      expect(copies(ctx)).toHaveLength(0);
      renderer.dispose();
      source.dispose();
    },
  );
  test("repairs both the copied old cursor and current cursor rows", () => {
    const { source, renderer, ctx } = setup();
    source.onFrame(scroll(2));
    renderer.render(source);
    ctx.calls.length = 0;
    const cursorFrame = edit(3, 4);
    cursorFrame.cursor = { ...cursorFrame.cursor, y: 4, visible: true };
    source.onFrame(cursorFrame);
    renderer.render(source);
    ctx.calls.length = 0;
    const next = scroll(4);
    next.cursor = { ...next.cursor, y: 4, visible: true };
    source.onFrame(next);
    renderer.render(source);
    expect(copies(ctx)).toHaveLength(1);
    const height = renderer.charHeight;
    const cleared = ctx.calls
      .filter((c) => c.method === "fillRect" || c.method === "clearRect")
      .map((c) => c.args[1]);
    expect(cleared).toContain(3 * height);
    expect(cleared).toContain(4 * height);
    renderer.dispose();
    source.dispose();
  });
  test("graphics and subscription replacement discard scroll reuse", () => {
    const { source, renderer, ctx } = setup();
    const next = scroll(2);
    next.graphics = [{ image_id: 1, row: 0, col: 0, rows: 2, cols: 1, z: 0 }];
    source.onFrame(next);
    expect(source.getRenderScrollDamage()).toBeNull();
    renderer.render(source);
    expect(copies(ctx)).toHaveLength(0);
    source.onFrame(scroll(3));
    renderer.render(source);
    source.onFrame(scroll(4));
    expect(source.getRenderScrollDamage()).not.toBeNull();
    source.beginFrameStream();
    expect(source.getRenderScrollDamage()).toBeNull();
    renderer.dispose();
    source.dispose();
  });

  test("does not measure glyph bounds while overlays prevent copying", () => {
    const { source, renderer } = setup();
    source.onFrame(scroll(2));
    renderer.render(source);
    const measure = vi.spyOn(renderer.getCanvas().getContext("2d")!, "measureText");
    renderer.setHoveredHyperlinkId(1);
    source.onFrame(scroll(3));
    renderer.render(source);
    expect(measure).not.toHaveBeenCalled();
    renderer.dispose();
    source.dispose();
  });

  test("cleans the reserved gutter without a scrollback provider and in the alternate screen", () => {
    const { source, renderer, ctx } = setup();
    source.onFrame(edit(2, 4));
    renderer.render(source);
    const gutter = () =>
      ctx.calls.some(
        (c) =>
          (c.method === "fillRect" || c.method === "clearRect") &&
          c.args[0] === renderer.charWidth &&
          c.args[1] === 0 &&
          c.args[3] === 8 * renderer.charHeight,
      );
    expect(gutter()).toBe(true);
    ctx.calls.length = 0;
    source.isAlternateScreen = () => true;
    source.onFrame(edit(3, 4));
    renderer.render(source, false, 0, source);
    expect(gutter()).toBe(true);
    renderer.dispose();
    source.dispose();
  });

  test("falls back for glyph ink outside the row", () => {
    const { source, renderer, ctx } = setup();
    source.onFrame(scroll(2));
    renderer.render(source);
    const measure = ctx.measureText.bind(ctx);
    ctx.measureText = (text) => ({ ...measure(text), actualBoundingBoxAscent: 100 });
    renderer.remeasureFont();
    renderer.render(source);
    ctx.calls.length = 0;
    source.onFrame(scroll(3));
    renderer.render(source);
    expect(copies(ctx)).toHaveLength(0);
    renderer.dispose();
    source.dispose();
  });
});
