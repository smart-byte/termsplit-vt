import { describe, expect, test, vi } from "vitest";
import { CanvasRenderer, type IRenderable } from "../lib/renderer";
import type { FrameAccelerator, AcceleratedFrame } from "../lib/renderers/frame-accelerator";
import { RecordingCanvasContext, makeFakeCanvas } from "./fakes/recording-canvas";
import { CellFlags, UlStyle, UL_STYLE_SHIFT, type TerminalCell } from "../lib/types";

const cell: TerminalCell = {
  codepoint: 65,
  fg_r: 240,
  fg_g: 230,
  fg_b: 220,
  bg_r: 10,
  bg_g: 20,
  bg_b: 30,
  flags: 0,
  width: 1,
  hyperlink_id: 0,
  grapheme_len: 0,
};
/** Records reserved tile sizes; the slot draws into a scratch canvas. */
const slot = () =>
  vi.fn((_width: number, _height: number) => ({
    ctx: document.createElement("canvas").getContext("2d")!,
    x: 0,
    y: 0,
  }));
function fixture(devicePixelRatio = 1) {
  const ctx = new RecordingCanvasContext();
  const paint = vi.fn<(frame: AcceleratedFrame) => boolean>(() => true);
  const accelerator: FrameAccelerator = {
    paint,
    hide: vi.fn(),
    invalidate: vi.fn(),
    dispose: vi.fn(),
  };
  class Renderer extends CanvasRenderer {
    constructor() {
      super(makeFakeCanvas(ctx), {
        devicePixelRatio,
        cursorBlink: false,
        fontMetrics: { unitsPerEm: 1000, ascent: 1000, descent: 400, lineGap: 0 },
      });
      this.accelerator = accelerator;
    }
  }
  const clearDirty = vi.fn();
  const source: IRenderable = {
    getLine: () => [cell],
    getDimensions: () => ({ cols: 1, rows: 3 }),
    getCursor: () => ({ x: 0, y: 1, visible: false }),
    isRowDirty: () => false,
    clearDirty,
  };
  const renderer = new Renderer();
  return { renderer, ctx, accelerator, paint, source, clearDirty };
}

describe("shared renderer acceleration seam", () => {
  test("leaves the rows of a packed source alone, and says what lies over them", () => {
    const { renderer, paint, source } = fixture();
    const getLine = vi.spyOn(source, "getLine");
    Object.assign(source, { createRowPacker: vi.fn(), dropTilePage: vi.fn() });
    renderer.render(source);
    expect(getLine).not.toHaveBeenCalled();
    expect(paint.mock.calls.at(-1)![0].packed).toMatchObject({ scrolled: 0, pieces: [] });
    renderer.setHoveredLinkRange({ startX: 0, startY: 1, endX: 0, endY: 2 });
    renderer.setHoveredHyperlinkId(7);
    renderer.render(source);
    expect(getLine).not.toHaveBeenCalled();
    expect(paint.mock.calls.at(-1)![0].packed).toMatchObject({
      hoveredLink: 7,
      pieces: [1, 0, 1, 1, 2, 0, 1, 1],
    });
    renderer.dispose();
  });

  test("Canvas finds blinking text and links itself after a packed picture was refused", () => {
    vi.useFakeTimers();
    const { renderer, ctx, paint, source } = fixture();
    const blinking = { ...cell, flags: CellFlags.BLINK, hyperlink_id: 7 };
    source.getLine = () => [blinking];
    Object.assign(source, { createRowPacker: vi.fn(), dropTilePage: vi.fn() });
    paint.mockReturnValue(false);
    try {
      renderer.render(source);
      expect(vi.getTimerCount()).toBe(1);
      const text = () => ctx.calls.filter((call) => call.method === "fillText").length;
      const drawn = text();
      renderer.render(source);
      expect(text()).toBe(drawn);
      renderer.setHoveredHyperlinkId(7);
      renderer.render(source);
      expect(text()).toBeGreaterThan(drawn);
    } finally {
      renderer.dispose();
      vi.useRealTimers();
    }
  });

  test("retains image bands until bitmap or placement values change", () => {
    const { renderer, paint, source } = fixture();
    const placement = { image_id: 1, row: 0, col: 0, rows: 1, cols: 1, z: -1 };
    let bitmap = {} as ImageBitmap;
    source.getGraphicsPlacements = () => [placement];
    source.getGraphicsImage = () => bitmap;
    const render = () => {
      renderer.render(source);
      return paint.mock.calls.at(-1)![0];
    };
    expect(render().forceAll).toBe(true);
    expect(render().forceAll).toBe(false);
    placement.row = 1;
    expect(render().forceAll).toBe(true);
    expect(render().forceAll).toBe(false);
    bitmap = {} as ImageBitmap;
    expect(render().forceAll).toBe(true);
    expect(render().forceAll).toBe(false);
    source.getRenderScrollDamage = () => ({ offset: 1, dirtyRows: new Set([2]) });
    expect(render().forceAll).toBe(true);
    source.getRenderScrollDamage = () => null;
    source.getGraphicsPlacements = () => [];
    expect(render().forceAll).toBe(true);
    expect(render().rasterAll).toBe(false);
    renderer.dispose();
  });

  test.each([
    ["AppleWebKit/605.1.15", 2, true],
    ["AppleWebKit/605.1.15", 1, false],
    ["AppleWebKit/537.36 Chrome/140.0", 2, false],
  ])("preserves wide-font fidelity for %s at DPR %s", (userAgent, dpr, fallback) => {
    const userAgentSpy = vi.spyOn(navigator, "userAgent", "get").mockReturnValue(userAgent);
    const { renderer, paint, source } = fixture(dpr);
    try {
      renderer.render(source);
      const frame = paint.mock.calls.at(-1)![0];
      expect(
        frame.rasterize({ ...cell, codepoint: 0x754c, width: 2 }, "界", 0, "text", slot()) === null,
      ).toBe(fallback);
    } finally {
      renderer.dispose();
      userAgentSpy.mockRestore();
    }
  });
  test("uses row rasterization for curly strokes without rejecting other underline styles", () => {
    const { renderer, paint, source } = fixture();
    renderer.render(source);
    const frame = paint.mock.calls.at(-1)![0];
    for (const style of [
      UlStyle.SINGLE,
      UlStyle.DOUBLE,
      UlStyle.CURLY,
      UlStyle.DOTTED,
      UlStyle.DASHED,
    ]) {
      const decorated = {
        ...cell,
        codepoint: 32,
        flags: CellFlags.UNDERLINE | (style << UL_STYLE_SHIFT),
      };
      const raster = frame.rasterize(decorated, " ", 0, "text", slot());
      expect(raster === null).toBe(style === UlStyle.CURLY);
    }
    renderer.dispose();
  });
  test("cursor tiles span the next row, so descenders stay on the GPU path", () => {
    const { renderer, paint, source } = fixture();
    renderer.render(source);
    const frame = paint.mock.calls.at(-1)![0];
    const { height, baseline } = renderer.getMetrics();
    const getContext = HTMLCanvasElement.prototype.getContext;
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (
      this: HTMLCanvasElement,
      ...args: Parameters<HTMLCanvasElement["getContext"]>
    ) {
      const ctx = Reflect.apply(getContext, this, args) as CanvasRenderingContext2D;
      const metrics = ctx.measureText("p");
      ctx.measureText = () => ({ ...metrics, actualBoundingBoxDescent: height - baseline + 2 });
      return ctx;
    } as HTMLCanvasElement["getContext"]);
    // The cursor paints after every row, so its descender covers the next row.
    const place = slot();
    expect(frame.rasterize(cell, "p", 0, "cursor", place)).not.toBeNull();
    expect(place.mock.calls.at(-1)![1]).toBe(2 * height);
    expect(frame.rasterize(cell, "p", 0, "text", place)).not.toBeNull();
    expect(place.mock.calls.at(-1)![1]).toBe(height);
    renderer.dispose();
  });
  test("raster repairs include the next row's overhanging ink", () => {
    const { renderer, paint, source, ctx } = fixture();
    renderer.render(source);
    ctx.calls.length = 0;
    paint.mock.calls.at(-1)![0].rasterizeRows!(new Set([0]));
    const text = ctx.calls.filter((call) => call.method === "fillText");
    expect(text).toHaveLength(2);
    expect(text[1].args[2]).toBe(renderer.getMetrics().height + renderer.getMetrics().baseline);
    renderer.dispose();
  });

  test("acknowledges accepted paints and fully restores Canvas after a rejected paint", () => {
    const { renderer, ctx, paint, source, clearDirty } = fixture();
    renderer.render(source);
    expect(clearDirty).toHaveBeenCalledTimes(1);
    ctx.calls.length = 0;
    paint.mockReturnValue(false);
    renderer.render(source);
    expect(ctx.calls.filter((c) => c.method === "fillText")).toHaveLength(3);
    expect(clearDirty).toHaveBeenCalledTimes(2);
    renderer.dispose();
  });
  test("projects search, selection and history into GPU frames", () => {
    const { renderer, paint, source } = fixture();
    renderer.render(source);
    renderer.setSearchHighlights([{ startRow: 0, endRow: 0, startCol: 0, endCol: 1 }], 0);
    renderer.render(source);
    expect(paint.mock.calls.at(-1)![0].backgrounds).toEqual([
      expect.objectContaining({ x: 0, y: 0, width: 1 }),
    ]);
    renderer.setSearchHighlights([], -1);
    renderer.render(source);
    expect(paint.mock.calls.at(-1)![0].dirtyRows?.has(0)).toBe(true);
    expect(paint.mock.calls.at(-1)![0].backgrounds).toHaveLength(0);
    const historyCell = { ...cell, codepoint: 66, grapheme_len: 2 };
    renderer.render(source, false, 1, {
      getScrollbackLength: () => 2,
      getScrollbackLine: () => [historyCell],
      getScrollbackGraphemeString: () => "B\u0301",
      isScrollbackRowDirty: () => true,
    });
    const frame = paint.mock.calls.at(-1)![0];
    expect(frame.getLine?.(0)).toEqual([historyCell]);
    expect(frame.getLine?.(1)).toEqual([cell]);
    expect(frame.getGraphemeString?.(0, 0)).toBe("B\u0301");
    expect(frame.cursor.y).toBe(2);
    expect(frame.dirtyRows?.has(0)).toBe(true);
    expect(frame.scroll).toBeNull();
    renderer.dispose();
  });
  test("highlights a search match over several rows, as far as they are in view", () => {
    const { renderer, source } = fixture();
    const spans = (renderer as unknown as { searchSpansByRow: Map<number, unknown> })
      .searchSpansByRow;
    source.getDimensions = () => ({ cols: 5, rows: 3 });
    source.getLine = () => Array.from({ length: 5 }, () => cell);
    const rows = (startRow: number, endRow: number) => {
      renderer.setSearchHighlights([{ startRow, startCol: 3, endRow, endCol: 2 }], 0);
      renderer.render(source);
      return Object.fromEntries(spans);
    };
    const span = (startCol: number, endCol: number) => [{ startCol, endCol, active: true }];
    expect(rows(0, 2)).toEqual({ 0: span(3, 5), 1: span(0, 5), 2: span(0, 2) });
    expect(rows(-1, 0)).toEqual({ 0: span(0, 2) });
    expect(rows(2, 9)).toEqual({ 2: span(3, 5) });
    renderer.dispose();
  });
  test("routes translucent search compositing through GPU raster rows", () => {
    const { renderer, paint, source } = fixture();
    renderer.setTheme({ searchActiveMatchBackground: "rgba(255, 0, 0, 0.5)" });
    renderer.setSearchHighlights([{ startRow: 0, endRow: 0, startCol: 0, endCol: 1 }], 0);
    renderer.render(source);
    expect(paint.mock.calls.at(-1)![0].rasterAll).toBe(true);
    renderer.dispose();
  });
  test("Canvas fallback resolves history graphemes from the scrollback provider", () => {
    const { renderer, paint, source, ctx } = fixture();
    paint.mockReturnValue(false);
    source.getGraphemeString = () => "LIVE";
    renderer.render(source, true, 1, {
      getScrollbackLength: () => 2,
      getScrollbackLine: () => [{ ...cell, grapheme_len: 2 }],
      getScrollbackGraphemeString: () => "A\u0301",
    });
    expect(ctx.calls.some((call) => call.method === "fillText" && call.args[0] === "A\u0301")).toBe(
      true,
    );
    renderer.dispose();
  });
  test("invalidates glyph caches for appearance changes and preserves paint-relative scroll hints", () => {
    const { renderer, paint, source } = fixture();
    renderer.render(source);
    const initial = paint.mock.calls.at(-1)![0].revision;
    renderer.setTheme({ background: "#010203" });
    renderer.render(source);
    expect(paint.mock.calls.at(-1)![0].revision).toBeGreaterThan(initial);
    const next = paint.mock.calls.at(-1)![0].revision;
    renderer.setStemDarkening(0.2);
    renderer.render(source);
    expect(paint.mock.calls.at(-1)![0].revision).toBeGreaterThan(next);
    const scroll = { offset: 2, dirtyRows: new Set([1, 2]) };
    source.getRenderScrollDamage = () => scroll;
    renderer.render(source);
    expect(paint.mock.calls.at(-1)![0].scroll).toBe(scroll);
    renderer.dispose();
  });
  test("routes translucent cursor themes through GPU raster rows", () => {
    const { renderer, paint, source } = fixture();
    renderer.setTheme({ cursor: "rgba(255, 255, 255, 0.5)" });
    renderer.render(source);
    expect(paint.mock.calls.at(-1)![0].rasterAll).toBe(true);
    renderer.setTheme({ cursor: "#ffffff" });
    renderer.render(source);
    expect(paint).toHaveBeenCalledTimes(2);
    expect(paint.mock.calls.at(-1)![0].rasterAll).toBe(false);
    renderer.dispose();
  });
  test("projects hover at viewport coordinates and dirties both the old and new rows", () => {
    const { renderer, paint, source } = fixture();
    source.getLine = (y) => [{ ...cell, hyperlink_id: y === 2 ? 7 : 0 }];
    renderer.render(source);
    renderer.setHoveredHyperlinkId(7);
    renderer.setHoveredLinkRange({ startX: 0, startY: 1, endX: 0, endY: 2 });
    renderer.render(source);
    const hovered = paint.mock.calls.at(-1)![0];
    expect([...hovered.dirtyRows!].sort()).toEqual([1, 2]);
    expect(hovered.resolveCell!(source.getLine(0)![0], 0, 0).hoverUnderlines).toBeUndefined();
    expect(hovered.resolveCell!(source.getLine(1)![0], 0, 1).hoverUnderlines).toBe(1);
    expect(hovered.resolveCell!(source.getLine(2)![0], 0, 2).hoverUnderlines).toBe(2);
    expect(source.getLine(2)![0]).not.toHaveProperty("hoverUnderlines");
    renderer.setHoveredHyperlinkId(0);
    renderer.setHoveredLinkRange(null);
    renderer.render(source);
    const cleared = paint.mock.calls.at(-1)![0];
    expect([...cleared.dirtyRows!].sort()).toEqual([1, 2]);
    expect(cleared.resolveCell).toBeUndefined();
    renderer.dispose();
  });
  test("resize() asks the accelerator to hold its box before the canvas box changes", () => {
    const { renderer, accelerator } = fixture();
    const holdPresentation = vi.fn();
    accelerator.holdPresentation = holdPresentation;
    renderer.resize(2, 4);
    expect(holdPresentation).toHaveBeenCalledOnce();
    renderer.dispose();
  });
  test("clear and dispose invalidate and release the accelerator", () => {
    const { renderer, accelerator, source } = fixture();
    renderer.render(source);
    renderer.clear();
    expect(accelerator.invalidate).toHaveBeenCalledOnce();
    expect(accelerator.hide).toHaveBeenCalled();
    renderer.dispose();
    expect(accelerator.dispose).toHaveBeenCalledOnce();
  });
});
