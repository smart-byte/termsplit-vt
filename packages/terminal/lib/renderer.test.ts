/**
 * Most renderer tests are visual and require a browser environment. These tests verify
 * non-visual aspects like theme configuration.
 */

import { describe, expect, test, vi } from "vitest";
import {
  CanvasRenderer,
  DEFAULT_THEME,
  SCROLLBAR_GUTTER,
  scrollbackOffsetForViewportRow,
  type IRenderable,
  type IScrollbackProvider,
} from "./renderer";
import { CellFlags, type TerminalCell } from "./types";
import { RecordingCanvasContext, makeFakeCanvas } from "../__tests__/fakes/recording-canvas";

function textCell(codepoint: number): TerminalCell {
  return {
    codepoint,
    fg_r: 255,
    fg_g: 255,
    fg_b: 255,
    bg_r: 30,
    bg_g: 30,
    bg_b: 30,
    bg_is_default: true,
    flags: 0,
    width: 1,
    hyperlink_id: 0,
    grapheme_len: 0,
  };
}

function sourceFor(line: TerminalCell[], dirty: boolean): IRenderable & IScrollbackProvider {
  return {
    getLine: () => line,
    getCursor: () => ({ x: 0, y: 0, visible: false }),
    getDimensions: () => ({ cols: line.length, rows: 1 }),
    isRowDirty: () => dirty,
    needsFullRedraw: () => false,
    clearDirty: () => {},
    getScrollbackLine: () => null,
    getScrollbackLength: () => 1,
  };
}

describe("characters of more than one part", () => {
  const paint = (line: TerminalCell[], cursor = { x: 0, y: 0, visible: false }) => {
    const { renderer, ctx } = buildRecordingRenderer(line.length);
    renderer.render({ ...sourceFor(line, true), getCursor: () => cursor }, true);
    const { width } = renderer.getMetrics();
    renderer.dispose();
    return { calls: ctx.calls, width };
  };

  test("a cursor on the second half of a wide character covers all of it", () => {
    const line = [{ ...textCell(0x754c), width: 2 }, { ...textCell(0), width: 0 }, textCell(0x61)];
    const on = (x: number) => paint(line, { x, y: 0, visible: true }).calls;
    expect(on(1)).toEqual(on(0));
    expect(on(1)).not.toEqual(on(2));
  });

  test("a line with a combining mark is drawn by the font", () => {
    const texts = (cell: TerminalCell) =>
      paint([cell]).calls.filter((call) => JSON.stringify(call).includes("fillText")).length;
    expect(texts(textCell(0x2500))).toBe(0);
    expect(texts({ ...textCell(0x2500), grapheme_len: 1 })).toBe(1);
  });
});

function buildRecordingRenderer(cols: number): {
  renderer: CanvasRenderer;
  ctx: RecordingCanvasContext;
} {
  const ctx = new RecordingCanvasContext();
  const renderer = new CanvasRenderer(makeFakeCanvas(ctx), {
    fontSize: 15,
    fontFamily: "monospace",
    devicePixelRatio: 1,
    cursorBlink: false,
  });
  renderer.resize(cols, 1);
  ctx.calls.splice(0);
  return { renderer, ctx };
}

function findLastCallIndex(calls: { method: string }[], method: string): number {
  for (let i = calls.length - 1; i >= 0; i--) {
    if (calls[i].method === method) return i;
  }
  return -1;
}

describe("scrollbackOffsetForViewportRow", () => {
  const scrollbackLength = 100;
  const rows = 24;

  // Reconstruct the source label for each viewport row, mirroring the render
  // loop: 'h<offset>' for a scrollback row, 'a<screenRow>' for an active row.
  const displayed = (viewportY: number): string[] =>
    Array.from({ length: rows }, (_, y) => {
      const off = scrollbackOffsetForViewportRow(y, viewportY, scrollbackLength);
      return off !== null ? `h${off}` : `a${y - Math.floor(viewportY)}`;
    });

  test("integer viewportY maps to a contiguous, in-bounds sequence", () => {
    const d = displayed(3);
    expect(d.slice(0, 4)).toEqual(["h97", "h98", "h99", "a0"]);
    for (const s of d.filter((x) => x.startsWith("h"))) {
      const off = Number(s.slice(1));
      expect(off).toBeGreaterThanOrEqual(0);
      expect(off).toBeLessThan(scrollbackLength);
    }
  });

  test("fractional viewportY behaves exactly like its floor (no blank boundary, no skipped active[0])", () => {
    // A fractional viewportY must floor the scrollback/screen split. Without the floor, row
    // floor(viewportY) is blank (offset OOB) and active[0] is skipped, leaving a missing row
    // at the screen↔scrollback edge.
    expect(displayed(2.7)).toEqual(displayed(2));
    const d = displayed(2.7);
    expect(d.slice(0, 3)).toEqual(["h98", "h99", "a0"]);
    expect(d).not.toContain(`h${scrollbackLength}`);
    expect(d.filter((s) => s.startsWith("a"))).toEqual(
      Array.from({ length: rows - 2 }, (_, i) => `a${i}`),
    );
  });

  test("viewportY < 1 shows the full active screen (snaps to not-scrolled)", () => {
    expect(displayed(0.5)).toEqual(Array.from({ length: rows }, (_, i) => `a${i}`));
  });

  test("boundary indices", () => {
    expect(scrollbackOffsetForViewportRow(0, 5, 100)).toBe(95);
    expect(scrollbackOffsetForViewportRow(4, 5, 100)).toBe(99); // newest history
    expect(scrollbackOffsetForViewportRow(5, 5, 100)).toBeNull(); // first screen row
    expect(scrollbackOffsetForViewportRow(0, 0, 100)).toBeNull(); // not scrolled
  });
});

describe("CanvasRenderer", () => {
  test("creates a display-p3 canvas without logging", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      new CanvasRenderer(makeFakeCanvas(new RecordingCanvasContext()), {
        fontSize: 15,
        fontFamily: "monospace",
        devicePixelRatio: 1,
        colorSpace: "display-p3",
      });
      expect(info).not.toHaveBeenCalled();
    } finally {
      info.mockRestore();
    }
  });

  test("rejects unsafe numeric options before creating backing resources", () => {
    const canvas = makeFakeCanvas(new RecordingCanvasContext());

    expect(() => new CanvasRenderer(canvas, { fontSize: Number.NaN })).toThrow(/fontSize/);
    expect(() => new CanvasRenderer(canvas, { stemDarkening: 2 })).toThrow(/stemDarkening/);
    expect(() => new CanvasRenderer(canvas, { lineHeight: 0 })).toThrow(/lineHeight/);
    expect(
      () => new CanvasRenderer(canvas, { devicePixelRatio: Number.POSITIVE_INFINITY }),
    ).toThrow(/devicePixelRatio/);
    expect(
      () =>
        new CanvasRenderer(canvas, {
          fontMetrics: { unitsPerEm: 1_000, ascent: 0, descent: 0, lineGap: 0 },
        }),
    ).toThrow(/positive line height/);
  });

  test("rejects unsafe live font mutations before changing renderer state", () => {
    const renderer = new CanvasRenderer(makeFakeCanvas(new RecordingCanvasContext()), {
      devicePixelRatio: 1,
    });
    const initialMetrics = renderer.getMetrics();

    expect(() => renderer.setFontSize(Number.NaN)).toThrow(/fontSize/);
    expect(() => renderer.setStemDarkening(-0.1)).toThrow(/stemDarkening/);
    expect(() =>
      renderer.setFontMetrics({ unitsPerEm: 0, ascent: 800, descent: 200, lineGap: 0 }),
    ).toThrow(/unitsPerEm/);
    expect(renderer.getMetrics()).toEqual(initialMetrics);

    renderer.dispose();
  });

  test("rejects unsafe dimensions before resizing the backing canvas", () => {
    const canvas = makeFakeCanvas(new RecordingCanvasContext());
    const renderer = new CanvasRenderer(canvas, { devicePixelRatio: 1 });
    const initialWidth = canvas.width;
    const initialHeight = canvas.height;

    expect(() => renderer.resize(Number.POSITIVE_INFINITY, 24)).toThrow(/cols/);
    expect(() => renderer.resize(4_096, 257)).toThrow(/at most/);
    expect(() => renderer.resize(4_096, 256)).toThrow(/pixels per axis/);
    expect(() => renderer.resize(1_000, 1_000)).toThrow(/at most.*pixels/);
    expect(canvas.width).toBe(initialWidth);
    expect(canvas.height).toBe(initialHeight);

    renderer.dispose();
  });

  test("preflights live metrics against the current backing-pixel budget", () => {
    const renderer = new CanvasRenderer(makeFakeCanvas(new RecordingCanvasContext()), {
      devicePixelRatio: 1,
    });
    renderer.resize(1_000, 110);
    const initialMetrics = renderer.getMetrics();

    expect(() => renderer.setLineHeight(10)).toThrow(/pixels per axis/);
    expect(renderer.getMetrics()).toEqual(initialMetrics);

    renderer.dispose();
  });

  test("requests a host paint for renderer-owned visual mutations", () => {
    const requestRender = vi.fn();
    const renderer = new CanvasRenderer(makeFakeCanvas(new RecordingCanvasContext()), {
      devicePixelRatio: 1,
      onRequestRender: requestRender,
    });

    renderer.remeasureFont();
    renderer.resize(2, 1);
    renderer.setTheme({ foreground: "#ffffff" });
    renderer.clear();

    expect(requestRender).toHaveBeenCalledTimes(4);
    renderer.dispose();
  });

  test("repaints the cursor row when source visibility changes", () => {
    const line = [textCell(0x41)];
    const { renderer, ctx } = buildRecordingRenderer(1);
    let visible = true;
    const source: IRenderable = {
      getLine: () => line,
      getCursor: () => ({ x: 0, y: 0, visible }),
      getDimensions: () => ({ cols: 1, rows: 1 }),
      isRowDirty: () => false,
      needsFullRedraw: () => false,
      clearDirty: () => {},
    };
    renderer.render(source, true);
    ctx.calls.length = 0;

    visible = false;
    renderer.render(source, false);

    expect(ctx.calls.some((call) => call.method === "fillText")).toBe(true);
  });

  test("alternate screen ignores a stale normal-screen scroll offset", () => {
    const line = [textCell(0x41)];
    const { renderer, ctx } = buildRecordingRenderer(1);
    const getScrollbackLength = vi.fn(() => 50);
    const getScrollbackLine = vi.fn(() => null);
    const source: IRenderable & IScrollbackProvider = {
      getLine: () => line,
      getCursor: () => ({ x: 0, y: 0, visible: false }),
      getDimensions: () => ({ cols: 1, rows: 1 }),
      isRowDirty: () => false,
      needsFullRedraw: () => false,
      clearDirty: () => {},
      isAlternateScreen: () => true,
      getScrollbackLength,
      getScrollbackLine,
    };

    renderer.render(source, true, 5, source, 0);

    expect(getScrollbackLength).not.toHaveBeenCalled();
    expect(getScrollbackLine).not.toHaveBeenCalled();
    expect(ctx.calls.some((call) => call.method === "fillText")).toBe(true);
  });

  test("maps active dirty rows into a scrolled viewport without repainting history", () => {
    const ctx = new RecordingCanvasContext();
    const renderer = new CanvasRenderer(makeFakeCanvas(ctx), {
      fontSize: 15,
      fontFamily: "monospace",
      devicePixelRatio: 1,
      cursorBlink: false,
    });
    renderer.resize(1, 4);
    const active = [[textCell(0x41)], [textCell(0x42)], [textCell(0x43)], [textCell(0x44)]];
    const history = [textCell(0x48)];
    const source: IRenderable & IScrollbackProvider = {
      getLine: (y) => active[y] ?? null,
      getCursor: () => ({ x: 0, y: 0, visible: false }),
      getDimensions: () => ({ cols: 1, rows: 4 }),
      isRowDirty: (y) => y === 1,
      needsFullRedraw: () => false,
      clearDirty: () => {},
      getScrollbackLength: () => 100,
      getScrollbackLine: () => history,
      getScrollbackIdentity: () => ({ origin: 0, epoch: 1 }),
    };
    renderer.render(source, true, 2, source, 0);
    ctx.calls.length = 0;

    renderer.render(source, false, 2, source, 0);

    const paintedText = ctx.calls
      .filter((call) => call.method === "fillText")
      .map((call) => call.args[0]);
    // Active row 1 maps to viewport row 3. Row 2 is also damaged for glyph
    // overflow; immutable history rows 0 and 1 are untouched.
    expect(paintedText).toEqual(["A", "B"]);
    expect(paintedText).not.toContain("H");
    renderer.dispose();
  });

  test("does not full-repaint a stable absolute viewport after ring eviction", () => {
    const ctx = new RecordingCanvasContext();
    const renderer = new CanvasRenderer(makeFakeCanvas(ctx), {
      fontSize: 15,
      fontFamily: "monospace",
      devicePixelRatio: 1,
      cursorBlink: false,
    });
    renderer.resize(1, 4);
    let identity = { origin: 0, epoch: 7 };
    const line = [textCell(0x41)];
    const source: IRenderable & IScrollbackProvider = {
      getLine: () => line,
      getCursor: () => ({ x: 0, y: 0, visible: false }),
      getDimensions: () => ({ cols: 1, rows: 4 }),
      isRowDirty: () => false,
      needsFullRedraw: () => false,
      clearDirty: () => {},
      getScrollbackLength: () => 100,
      getScrollbackLine: () => line,
      getScrollbackIdentity: () => identity,
    };
    renderer.render(source, true, 2, source, 0);
    ctx.calls.length = 0;

    identity = { origin: 1, epoch: 7 };
    renderer.render(source, false, 3, source, 0);
    expect(ctx.calls.some((call) => call.method === "fillText")).toBe(false);

    ctx.calls.length = 0;
    renderer.render(source, false, 4, source, 0);
    expect(ctx.calls.some((call) => call.method === "fillText")).toBe(true);
    renderer.dispose();
  });

  test("repaints only viewport rows touched by a scrollback page arrival", () => {
    const ctx = new RecordingCanvasContext();
    const renderer = new CanvasRenderer(makeFakeCanvas(ctx), {
      fontSize: 15,
      fontFamily: "monospace",
      devicePixelRatio: 1,
      cursorBlink: false,
    });
    renderer.resize(1, 4);
    const active = [textCell(0x41)];
    const history = [textCell(0x48)];
    const dirtyHistory = new Set<number>();
    const source: IRenderable & IScrollbackProvider = {
      getLine: () => active,
      getCursor: () => ({ x: 0, y: 0, visible: false }),
      getDimensions: () => ({ cols: 1, rows: 4 }),
      isRowDirty: () => false,
      needsFullRedraw: () => false,
      clearDirty: () => dirtyHistory.clear(),
      getScrollbackLength: () => 100,
      getScrollbackLine: () => history,
      getScrollbackIdentity: () => ({ origin: 0, epoch: 1 }),
      isScrollbackRowDirty: (offset) => dirtyHistory.has(offset),
    };
    renderer.render(source, true, 4, source, 0);
    ctx.calls.length = 0;

    // viewport rows 0..3 map to offsets 96..99. Loading offset 98 repaints
    // that row plus its glyph-overflow neighbours, but not unrelated row 0.
    dirtyHistory.add(98);
    renderer.render(source, false, 4, source, 0);

    const paintedText = ctx.calls
      .filter((call) => call.method === "fillText")
      .map((call) => call.args[0]);
    expect(paintedText).toEqual(["H", "H", "H"]);
    renderer.dispose();
  });

  describe("sub-row pixel scroll", () => {
    function scrolledSource(): IRenderable & IScrollbackProvider {
      const active = [0x41, 0x42, 0x43, 0x44].map((c) => [textCell(c)]);
      return {
        getLine: (y) => active[y] ?? null,
        getCursor: () => ({ x: 0, y: 0, visible: false }),
        getDimensions: () => ({ cols: 1, rows: 4 }),
        isRowDirty: () => false,
        needsFullRedraw: () => false,
        clearDirty: () => {},
        getScrollbackLength: () => 100,
        // History line at offset n draws as letter "a" + (n - 95).
        getScrollbackLine: (offset) => [textCell(0x61 + offset - 95)],
      };
    }

    test("paints the rows+1 strip at ceil(viewportY) without resizing the grid", () => {
      const ctx = new RecordingCanvasContext();
      const canvas = makeFakeCanvas(ctx);
      const renderer = new CanvasRenderer(canvas, {
        fontSize: 15,
        fontFamily: "monospace",
        devicePixelRatio: 1,
        cursorBlink: false,
      });
      renderer.resize(1, 4);
      const onGridResize = vi.fn();
      renderer.onGridResize = onGridResize;
      const source = scrolledSource();
      const cellHeight = renderer.getMetrics().height;

      ctx.calls.length = 0;
      renderer.render(source, true, 2.25, source, 0);

      // View 3 plus one row: history 97..99 ("c".."e"), then active A and B.
      const painted = ctx.calls
        .filter((call) => call.method === "fillText")
        .map((call) => call.args[0]);
      expect(painted).toEqual(["c", "d", "e", "A", "B"]);
      expect(canvas.height).toBe(Math.ceil(5 * cellHeight));
      expect(renderer.gridSize).toEqual({ cols: 1, rows: 4 });
      expect(onGridResize).not.toHaveBeenCalled();
      expect(renderer.pixelScrollOffset).toBeCloseTo(-0.75 * cellHeight);
      renderer.dispose();
    });

    test("returns to the plain grid canvas on a whole row", () => {
      const ctx = new RecordingCanvasContext();
      const canvas = makeFakeCanvas(ctx);
      const renderer = new CanvasRenderer(canvas, {
        fontSize: 15,
        fontFamily: "monospace",
        devicePixelRatio: 1,
        cursorBlink: false,
      });
      renderer.resize(1, 4);
      const source = scrolledSource();
      const cellHeight = renderer.getMetrics().height;

      renderer.render(source, true, 2.25, source, 0);
      renderer.render(source, false, 3, source, 0);

      expect(canvas.height).toBe(Math.ceil(4 * cellHeight));
      expect(renderer.pixelScrollOffset).toBe(0);
      renderer.dispose();
    });
  });

  describe("Scrollbar gutter", () => {
    test("clears the reserved gutter after terminal text is drawn", () => {
      const line = [textCell(0x41), textCell(0x42)];
      const { renderer, ctx } = buildRecordingRenderer(line.length);
      const source = sourceFor(line, true);

      renderer.render(source, true, 0, source, 0);

      const gridWidth = line.length * renderer.getMetrics().width;
      const gutterClearIndex = ctx.calls.findIndex(
        (call) =>
          call.method === "fillRect" &&
          call.args[0] === gridWidth &&
          call.args[1] === 0 &&
          call.args[2] === SCROLLBAR_GUTTER,
      );

      expect(gutterClearIndex).toBeGreaterThan(findLastCallIndex(ctx.calls, "fillText"));
    });

    test("clears the gutter on an idle zero-opacity scrollbar frame", () => {
      const line = [textCell(0x41), textCell(0x42)];
      const { renderer, ctx } = buildRecordingRenderer(line.length);
      const source = sourceFor(line, false);

      renderer.render(source, false, 0, source, 0);

      const gridWidth = line.length * renderer.getMetrics().width;
      expect(ctx.calls).toContainEqual({
        method: "fillRect",
        args: [gridWidth, 0, SCROLLBAR_GUTTER, renderer.getMetrics().height],
      });
    });
  });

  describe("Default Theme", () => {
    test("has all required ANSI colors", () => {
      expect(DEFAULT_THEME.black).toBe("#000000");
      expect(DEFAULT_THEME.red).toBe("#cd3131");
      expect(DEFAULT_THEME.green).toBe("#0dbc79");
      expect(DEFAULT_THEME.yellow).toBe("#e5e510");
      expect(DEFAULT_THEME.blue).toBe("#2472c8");
      expect(DEFAULT_THEME.magenta).toBe("#bc3fbc");
      expect(DEFAULT_THEME.cyan).toBe("#11a8cd");
      expect(DEFAULT_THEME.white).toBe("#e5e5e5");
    });

    test("has all bright ANSI colors", () => {
      expect(DEFAULT_THEME.brightBlack).toBe("#666666");
      expect(DEFAULT_THEME.brightRed).toBe("#f14c4c");
      expect(DEFAULT_THEME.brightGreen).toBe("#23d18b");
      expect(DEFAULT_THEME.brightYellow).toBe("#f5f543");
      expect(DEFAULT_THEME.brightBlue).toBe("#3b8eea");
      expect(DEFAULT_THEME.brightMagenta).toBe("#d670d6");
      expect(DEFAULT_THEME.brightCyan).toBe("#29b8db");
      expect(DEFAULT_THEME.brightWhite).toBe("#ffffff");
    });

    test("has foreground and background colors", () => {
      expect(DEFAULT_THEME.foreground).toBe("#d4d4d4");
      expect(DEFAULT_THEME.background).toBe("#1e1e1e");
    });

    test("has cursor colors", () => {
      expect(DEFAULT_THEME.cursor).toBe("#ffffff");
      expect(DEFAULT_THEME.cursorAccent).toBe("#1e1e1e");
    });

    test("has selection colors", () => {
      // Selection colors are solid (not a semi-transparent overlay).
      // VtEngine-style: selection bg = foreground color, selection fg = background color.
      expect(DEFAULT_THEME.selectionBackground).toBe("#d4d4d4");
      expect(DEFAULT_THEME.selectionForeground).toBe("#1e1e1e");
    });
  });

  describe("Theme Color Format", () => {
    test("all colors are valid hex strings", () => {
      const hexPattern = /^#[0-9a-f]{6}$/i;

      expect(DEFAULT_THEME.black).toMatch(hexPattern);
      expect(DEFAULT_THEME.foreground).toMatch(hexPattern);
      expect(DEFAULT_THEME.background).toMatch(hexPattern);
      expect(DEFAULT_THEME.cursor).toMatch(hexPattern);
    });
  });
});

describe("blank glyph elision", () => {
  test("keeps backgrounds while omitting glyph calls for unadorned blanks", () => {
    const { renderer, ctx } = buildRecordingRenderer(3);
    const source = sourceFor([textCell(0), textCell(32), textCell(65)], true);
    renderer.render(source, true, 0, source, 0);
    expect(ctx.calls.filter((c) => c.method === "fillText").map((c) => c.args[0])).toEqual(["A"]);
    expect(ctx.calls.some((c) => c.method === "fillRect")).toBe(true);
    renderer.dispose();
  });

  test.each([CellFlags.UNDERLINE, CellFlags.STRIKETHROUGH, CellFlags.OVERLINE])(
    "preserves decoration ink on a space (flags=%i)",
    (flags) => {
      const { renderer, ctx } = buildRecordingRenderer(1);
      const source = sourceFor([{ ...textCell(32), flags }], true);
      renderer.render(source, true, 0, source, 0);
      expect(ctx.calls.some((c) => c.method === "fillText")).toBe(true);
      // The decoration is an additional fill, beyond the row/cell background.
      expect(ctx.calls.filter((c) => c.method === "fillRect").length).toBeGreaterThan(2);
      renderer.dispose();
    },
  );

  test("preserves graphemes based on a space and hovered link underlines", () => {
    const { renderer, ctx } = buildRecordingRenderer(2);
    const source = {
      ...sourceFor(
        [
          { ...textCell(32), grapheme_len: 1 },
          { ...textCell(32), hyperlink_id: 7 },
        ],
        true,
      ),
      getGraphemeString: () => " \u0301",
    };
    renderer.setHoveredHyperlinkId(7);
    renderer.render(source, true, 0, source, 0);
    expect(ctx.calls.filter((c) => c.method === "fillText").map((c) => c.args[0])).toEqual([
      " \u0301",
      " ",
    ]);
    renderer.dispose();
  });
});
