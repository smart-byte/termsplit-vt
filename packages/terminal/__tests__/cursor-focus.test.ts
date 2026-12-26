/**
 * Unfocused panes draw a hollow block cursor with blinking suppressed, as Ghostty's renderer
 * does (ghostty/src/renderer/cursor.zig). Focus lives entirely in CanvasRenderer.
 * DPR is 1 so snapped coordinates equal CSS arithmetic.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { CanvasRenderer } from "../lib/renderer";
import type { TerminalCell } from "../lib/types";
import { RecordingCanvasContext, makeFakeCanvas } from "./fakes/recording-canvas";

// Minimal hand-rolled IStateSource so we control cursor position, visibility and blink
// precisely. render() only touches the methods implemented here when the source has
// empty lines, no scrollback provider, and no selection manager.

interface FakeCursor {
  x: number;
  y: number;
  visible: boolean;
  blinking: boolean;
  style: "block" | "bar" | "underline";
}

function makeSource(cursor: FakeCursor, cols = 10, rows = 1, line: TerminalCell[] | null = null) {
  return {
    getDimensions: () => ({ cols, rows }),
    getCursor: () => cursor,
    needsFullRedraw: () => false,
    isRowDirty: (_y: number) => false,
    getLine: (_y: number) => line ?? ([] as never[]),
    clearDirty: () => {},
    getScrollbackLength: () => 0,
  } as never;
}

function makeCell(codepoint: number): TerminalCell {
  return {
    codepoint,
    fg_r: 255,
    fg_g: 255,
    fg_b: 255,
    bg_r: 30,
    bg_g: 30,
    bg_b: 30,
    flags: 0,
    width: 1,
    hyperlink_id: 0,
    grapheme_len: 0,
  };
}

/** Wrap ctx.fillText so each call records the fillStyle active at draw time. */
function captureFillTextStyles(
  ctx: RecordingCanvasContext,
): Array<{ text: string; x: number; style: string }> {
  const out: Array<{ text: string; x: number; style: string }> = [];
  const orig = ctx.fillText.bind(ctx);
  (ctx as unknown as { fillText: typeof ctx.fillText }).fillText = (
    text: string,
    x: number,
    y: number,
    maxWidth?: number,
  ) => {
    out.push({ text, x, style: String(ctx.fillStyle) });
    return orig(text, x, y, maxWidth);
  };
  return out;
}

function buildRenderer(opts: { cursorBlink?: boolean } = {}) {
  const ctx = new RecordingCanvasContext();
  const canvas = makeFakeCanvas(ctx);
  const renderer = new CanvasRenderer(canvas, {
    fontSize: 15,
    fontFamily: "monospace",
    devicePixelRatio: 1,
    cursorBlink: opts.cursorBlink ?? false,
  });
  return { renderer, ctx };
}

/** Renderer cell metrics (private — read via cast for coordinate math). */
function metricsOf(renderer: CanvasRenderer): { width: number; height: number } {
  return (renderer as unknown as { metrics: { width: number; height: number } }).metrics;
}

/** Recorded fillRect calls as [x,y,w,h] tuples. */
function fillRects(ctx: RecordingCanvasContext): Array<[number, number, number, number]> {
  return ctx.calls
    .filter((c) => c.method === "fillRect")
    .map((c) => c.args as [number, number, number, number]);
}

describe("CanvasRenderer cursor focus", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("draws a filled full-cell block when focused (baseline)", () => {
    const { renderer, ctx } = buildRenderer();
    const m = metricsOf(renderer);
    const X = Math.round(2 * m.width);

    renderer.render(
      makeSource({ x: 2, y: 0, visible: true, blinking: false, style: "block" }),
      true,
      0,
      undefined,
      0,
    );

    const full = fillRects(ctx).filter((r) => r[0] === X && r[2] === m.width && r[3] === m.height);
    expect(full.length).toBe(1);
  });

  it("draws a hollow outline box (no full-cell fill) when unfocused", () => {
    const { renderer, ctx } = buildRenderer();
    const m = metricsOf(renderer);
    const X = Math.round(2 * m.width);
    const W = m.width;
    const H = m.height;
    const b = 1; // border thickness (CSS px)

    renderer.setFocused(false);
    renderer.render(
      makeSource({ x: 2, y: 0, visible: true, blinking: false, style: "block" }),
      true,
      0,
      undefined,
      0,
    );

    const rects = fillRects(ctx);
    // No filled full cell at the cursor.
    expect(rects.some((r) => r[0] === X && r[2] === W && r[3] === H)).toBe(false);
    // Four thin edges forming the outline box.
    const has = (t: [number, number, number, number]) =>
      rects.some((r) => r[0] === t[0] && r[1] === t[1] && r[2] === t[2] && r[3] === t[3]);
    expect(has([X, 0, W, b])).toBe(true);
    expect(has([X, H - b, W, b])).toBe(true);
    expect(has([X, 0, b, H])).toBe(true);
    expect(has([X + W - b, 0, b, H])).toBe(true);
  });

  it("hollows all cursor styles when unfocused (bar + underline too)", () => {
    for (const style of ["bar", "underline"] as const) {
      const { renderer, ctx } = buildRenderer();
      const m = metricsOf(renderer);
      const X = Math.round(2 * m.width);

      renderer.setFocused(false);
      renderer.render(
        makeSource({ x: 2, y: 0, visible: true, blinking: false, style }),
        true,
        0,
        undefined,
        0,
      );

      // Hollow box present (left edge is the distinctive marker).
      expect(fillRects(ctx).some((r) => r[0] === X && r[2] === 1 && r[3] === m.height)).toBe(true);
    }
  });

  it("repaints the cursor row on a non-forced render when focus changes", () => {
    const { renderer, ctx } = buildRenderer();
    const m = metricsOf(renderer);
    const cols = 10;
    const source = makeSource(
      { x: 2, y: 0, visible: true, blinking: false, style: "block" },
      cols,
      1,
    );

    renderer.render(source, true, 0, undefined, 0);
    ctx.calls.length = 0;

    // Focus change with NO dirty rows and forceAll=false must still repaint the
    // cursor row (renderLine paints the row background) so the old filled block
    // is erased before the hollow box is drawn.
    renderer.setFocused(false);
    renderer.render(source, false, 0, undefined, 0);

    const rowBg = fillRects(ctx).some((r) => r[0] === 0 && r[1] === 0 && r[2] === cols * m.width);
    expect(rowBg).toBe(true);
  });

  it("keeps the cursor visible while unfocused even though blink hid it", () => {
    vi.useFakeTimers();
    const { renderer, ctx } = buildRenderer({ cursorBlink: true });
    const m = metricsOf(renderer);
    const X = Math.round(2 * m.width);
    const cursor: FakeCursor = { x: 2, y: 0, visible: true, blinking: true, style: "block" };
    const source = makeSource(cursor);

    // Focused + blinking: advance one blink interval so the cursor hides.
    renderer.render(source, false, 0, undefined, 0);
    vi.advanceTimersByTime(530);
    ctx.calls.length = 0;
    renderer.render(source, false, 0, undefined, 0);
    // Blink is in its "off" phase → no cursor drawn.
    expect(fillRects(ctx).some((r) => r[0] === X)).toBe(false);

    // Unfocus: cursor must reappear (as hollow) regardless of blink phase.
    ctx.calls.length = 0;
    renderer.setFocused(false);
    renderer.render(source, false, 0, undefined, 0);
    expect(fillRects(ctx).some((r) => r[0] === X && r[2] === 1 && r[3] === m.height)).toBe(true);

    renderer.setCursorBlink(false);
  });
});

describe("CanvasRenderer cursor blink resolution", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("blinks when cursorBlink is on even though the source reports blinking:false", () => {
    // Legacy sources lack explicit/default metadata. They keep blink opt-in behavior, while
    // sources with metadata can request a steady cursor.
    vi.useFakeTimers();
    const { renderer, ctx } = buildRenderer({ cursorBlink: true });
    const m = metricsOf(renderer);
    const X = Math.round(2 * m.width);
    const cursor: FakeCursor = { x: 2, y: 0, visible: true, blinking: false, style: "block" };
    const source = makeSource(cursor);

    // Focused render starts the blink timer; advance one interval into the off phase.
    renderer.render(source, false, 0, undefined, 0);
    vi.advanceTimersByTime(530);
    ctx.calls.length = 0;
    renderer.render(source, false, 0, undefined, 0);

    // Off phase → the full-cell block must NOT be drawn.
    const block = fillRects(ctx).filter((r) => r[0] === X && r[2] === m.width && r[3] === m.height);
    expect(block.length).toBe(0);

    renderer.setCursorBlink(false);
  });

  it("stays solid while the cursor keeps moving, then resumes blinking when idle", () => {
    // Typing/navigating moves the cursor every frame; each move must reset the
    // blink phase so the cursor never blinks mid-keystroke. After movement stops
    // for a full interval it blinks again.
    vi.useFakeTimers();
    const { renderer, ctx } = buildRenderer({ cursorBlink: true });
    const m = metricsOf(renderer);
    const blockAt = (x: number) =>
      fillRects(ctx).filter(
        (r) => r[0] === Math.round(x * m.width) && r[2] === m.width && r[3] === m.height,
      ).length;

    let col = 2;
    renderer.render(
      makeSource({ x: col, y: 0, visible: true, blinking: false, style: "block" }),
      false,
      0,
      undefined,
      0,
    );

    // "Type" 3 chars, each ~500ms apart (under the 530ms interval). The cursor
    // must stay solid the whole time because every move resets the countdown.
    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(500);
      col++;
      ctx.calls.length = 0;
      renderer.render(
        makeSource({ x: col, y: 0, visible: true, blinking: false, style: "block" }),
        false,
        0,
        undefined,
        0,
      );
      expect(blockAt(col)).toBe(1); // solid at the new position
    }

    // Stop typing: after a full idle interval the blink toggles to its off phase.
    ctx.calls.length = 0;
    vi.advanceTimersByTime(530);
    renderer.render(
      makeSource({ x: col, y: 0, visible: true, blinking: false, style: "block" }),
      false,
      0,
      undefined,
      0,
    );
    expect(blockAt(col)).toBe(0); // hidden — blinking resumed

    renderer.setCursorBlink(false);
  });

  it("stays solid while output streams even when the cursor does not move", () => {
    // Matches VtEngine: new terminal output (e.g. a build log scrolling below a
    // fixed prompt) resets the blink phase too, not just cursor movement.
    vi.useFakeTimers();
    const { renderer, ctx } = buildRenderer({ cursorBlink: true });
    const m = metricsOf(renderer);
    const X = Math.round(2 * m.width);
    const solidAtX = () =>
      fillRects(ctx).some((r) => r[0] === X && r[2] === m.width && r[3] === m.height);

    let pendingOutput = false;
    const cursor: FakeCursor = { x: 2, y: 0, visible: true, blinking: false, style: "block" };
    const source = {
      getDimensions: () => ({ cols: 10, rows: 1 }),
      getCursor: () => cursor,
      needsFullRedraw: () => false,
      isRowDirty: (_y: number) => pendingOutput,
      getLine: (_y: number) => [] as never[],
      clearDirty: () => {},
      getScrollbackLength: () => 0,
      hasPendingOutput: () => pendingOutput,
    } as never;

    renderer.render(source, false, 0, undefined, 0);

    // Stream 3 output bursts ~500ms apart (under the 530ms interval). Cursor
    // stays pinned at x=2 — only output changes — yet it must remain solid.
    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(500);
      pendingOutput = true;
      ctx.calls.length = 0;
      renderer.render(source, false, 0, undefined, 0);
      expect(solidAtX()).toBe(true);
    }

    // Output stops: after a full idle interval the cursor blinks again.
    pendingOutput = false;
    ctx.calls.length = 0;
    vi.advanceTimersByTime(530);
    renderer.render(source, false, 0, undefined, 0);
    expect(solidAtX()).toBe(false);

    renderer.setCursorBlink(false);
  });

  it("repaints a retained cursor when only its OSC color override changes", () => {
    const { renderer, ctx } = buildRenderer({ cursorBlink: false });
    const source = makeSource({ x: 2, y: 0, visible: true, blinking: false, style: "block" });
    const override = { r: 120, g: 130, b: 140 };
    Object.assign(source, { getCursorColorOverride: () => override });
    renderer.render(source, true);
    ctx.calls.length = 0;
    renderer.render(source, false);
    expect(fillRects(ctx)).toHaveLength(0);
    override.r = 200;
    renderer.render(source, false);
    expect(fillRects(ctx).length).toBeGreaterThan(0);
    ctx.calls.length = 0;
    Object.assign(source, { getCursorColorOverride: () => null });
    renderer.render(source, false);
    expect(fillRects(ctx).length).toBeGreaterThan(0);
    renderer.dispose();
  });

  it("does not blink a steady source when the option is off (regression guard)", () => {
    vi.useFakeTimers();
    const { renderer, ctx } = buildRenderer({ cursorBlink: false });
    const cursor: FakeCursor = { x: 2, y: 0, visible: true, blinking: false, style: "block" };
    const source = makeSource(cursor);

    renderer.render(source, false, 0, undefined, 0);
    vi.advanceTimersByTime(530);
    ctx.calls.length = 0;
    renderer.render(source, false, 0, undefined, 0);

    // No blink configured anywhere: retain the existing cursor without
    // clearing or stamping it again (alpha/overhanging ink would accumulate).
    expect(fillRects(ctx)).toHaveLength(0);
  });
});

describe("CanvasRenderer cursor while scrolled", () => {
  it("draws the cursor shifted down by the scrolled line count", () => {
    const { renderer, ctx } = buildRenderer();
    const m = metricsOf(renderer);
    const X = Math.round(2 * m.width);
    const source = makeSource(
      { x: 2, y: 0, visible: true, blinking: false, style: "block" },
      10,
      3,
    );

    // Scrolled up 1 line: active-screen cursor row 0 appears at viewport row 1.
    renderer.render(source, true, 1, undefined, 0);

    const Y = Math.round(1 * m.height);
    const block = fillRects(ctx).filter(
      (r) => r[0] === X && r[1] === Y && r[2] === m.width && r[3] === m.height,
    );
    expect(block.length).toBe(1);
  });

  it("hides the cursor once it scrolls out of the viewport", () => {
    const { renderer, ctx } = buildRenderer();
    const m = metricsOf(renderer);
    const X = Math.round(2 * m.width);
    const source = makeSource(
      { x: 2, y: 0, visible: true, blinking: false, style: "block" },
      10,
      3,
    );

    // Scrolled up 3 lines on a 3-row viewport: cursor row 0 -> viewport row 3 (off).
    renderer.render(source, true, 3, undefined, 0);

    const block = fillRects(ctx).filter((r) => r[0] === X && r[2] === m.width && r[3] === m.height);
    expect(block.length).toBe(0);
  });
});

describe("CanvasRenderer cursor accent glyph", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("re-draws the cursor glyph in theme.cursorAccent over a focused block cursor", () => {
    const { renderer, ctx } = buildRenderer();
    const m = metricsOf(renderer);
    const textX = 2 * m.width;
    const styles = captureFillTextStyles(ctx);

    renderer.render(
      makeSource({ x: 2, y: 0, visible: true, blinking: false, style: "block" }, 10, 1, [
        makeCell(0x20),
        makeCell(0x20),
        makeCell(0x41), // 'A' under the cursor at x=2
      ]),
      true,
      0,
      undefined,
      0,
    );

    const accent = styles.filter((s) => s.text === "A" && s.x === textX && s.style === "#1e1e1e");
    expect(accent.length).toBeGreaterThanOrEqual(1);
  });

  it("covers both cells of a wide glyph and re-draws it in cursorAccent", () => {
    const { renderer, ctx } = buildRenderer();
    const m = metricsOf(renderer);
    const styles = captureFillTextStyles(ctx);
    const line = [
      makeCell(0x20),
      makeCell(0x20),
      { ...makeCell(0x4e16), width: 2 }, // 世 under the cursor at x=2
      { ...makeCell(0), width: 0 },
    ];
    renderer.render(
      makeSource({ x: 2, y: 0, visible: true, blinking: false, style: "block" }, 10, 1, line),
      true,
      0,
      undefined,
      0,
    );

    const X = Math.round(2 * m.width);
    const block = fillRects(ctx).filter(
      (r) => r[0] === X && r[1] === 0 && r[2] === 2 * m.width && r[3] === m.height,
    );
    expect(block.length).toBe(1);
    expect(
      styles.some((s) => s.text === "世" && s.x === 2 * m.width && s.style === "#1e1e1e"),
    ).toBe(true);
  });

  it("outlines both cells of a wide glyph when unfocused", () => {
    const { renderer, ctx } = buildRenderer();
    const m = metricsOf(renderer);
    renderer.setFocused(false);
    renderer.render(
      makeSource({ x: 2, y: 0, visible: true, blinking: false, style: "block" }, 10, 1, [
        makeCell(0x20),
        makeCell(0x20),
        { ...makeCell(0x4e16), width: 2 },
        { ...makeCell(0), width: 0 },
      ]),
      true,
      0,
      undefined,
      0,
    );

    // The right edge sits after the glyph's second cell.
    const right = fillRects(ctx).filter(
      (r) => r[0] === Math.round(4 * m.width) - 1 && r[2] === 1 && r[3] === m.height,
    );
    expect(right.length).toBe(1);
  });

  it("does NOT draw an accent glyph for bar or underline styles", () => {
    for (const style of ["bar", "underline"] as const) {
      const { renderer, ctx } = buildRenderer();
      const styles = captureFillTextStyles(ctx);
      renderer.render(
        makeSource({ x: 2, y: 0, visible: true, blinking: false, style }, 10, 1, [
          makeCell(0x20),
          makeCell(0x20),
          makeCell(0x41),
        ]),
        true,
        0,
        undefined,
        0,
      );
      expect(styles.some((s) => s.style === "#1e1e1e")).toBe(false);
    }
  });

  it("does NOT draw an accent glyph when unfocused (hollow box)", () => {
    const { renderer, ctx } = buildRenderer();
    const styles = captureFillTextStyles(ctx);
    renderer.setFocused(false);
    renderer.render(
      makeSource({ x: 2, y: 0, visible: true, blinking: false, style: "block" }, 10, 1, [
        makeCell(0x20),
        makeCell(0x20),
        makeCell(0x41),
      ]),
      true,
      0,
      undefined,
      0,
    );
    expect(styles.some((s) => s.style === "#1e1e1e")).toBe(false);
  });

  it("runs one blink timer, and none after disposal, when an option repeats the program", () => {
    vi.useFakeTimers();
    const { renderer } = buildRenderer();
    const blinking = { x: 0, y: 0, visible: true, blinking: true, style: "bar" } as const;
    renderer.render(makeSource({ ...blinking }), true);
    expect(vi.getTimerCount()).toBe(1);
    renderer.setCursorBlink(true);
    expect(vi.getTimerCount()).toBe(1);
    renderer.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("draws the hidden cursor again when blinking is turned off", () => {
    vi.useFakeTimers();
    const { renderer, ctx } = buildRenderer({ cursorBlink: true });
    const source = makeSource({ x: 2, y: 0, visible: true, blinking: false, style: "block" });
    const m = metricsOf(renderer);
    const cursor = [2 * m.width, 0, m.width, m.height];
    renderer.render(source, true);
    vi.advanceTimersByTime(530);
    ctx.calls.length = 0;
    renderer.render(source);
    expect(fillRects(ctx)).not.toContainEqual(cursor);

    renderer.setCursorBlink(false);
    ctx.calls.length = 0;
    renderer.render(source);
    expect(fillRects(ctx)).toContainEqual(cursor);
    renderer.dispose();
  });
});
