/**
 * OSC 12 cursor color override in the renderer.
 *
 * The state source exposes getCursorColorOverride(); when it returns a color
 * the cursor rect must paint in it, and when it returns null (or the source
 * doesn't implement the accessor) the theme cursor color is used.
 *
 * Uses the RecordingCanvasContext fake (9×16 cell) like the other renderer tests.
 */

import { describe, expect, it } from "vitest";
import { CanvasRenderer, type IRenderable } from "../lib/renderer";
import type { TerminalCell, RGB } from "../lib/types";
import { RecordingCanvasContext, makeFakeCanvas } from "./fakes/recording-canvas";

/** RecordingCanvasContext that also captures the fillStyle at each fillRect. */
class StyleRecordingContext extends RecordingCanvasContext {
  readonly fillRectStyles: string[] = [];

  override fillRect(x: number, y: number, w: number, h: number): void {
    // Record cell/decorative fills, excluding the reserved gutter at x=9.
    if (x < 9) this.fillRectStyles.push(String(this.fillStyle));
    super.fillRect(x, y, w, h);
  }
}

/** A blank cell whose bg matches the default theme bg (skipped as transparent). */
function blankCell(): TerminalCell {
  return {
    codepoint: 0x20,
    fg_r: 212,
    fg_g: 212,
    fg_b: 212,
    bg_r: 30,
    bg_g: 30,
    bg_b: 30,
    flags: 0,
    width: 1,
    hyperlink_id: 0,
    grapheme_len: 0,
  };
}

function cursorSource(override?: RGB | null): IRenderable {
  const line = [blankCell()];
  const source: IRenderable = {
    getLine: () => line,
    getCursor: () => ({ x: 0, y: 0, visible: true }),
    getDimensions: () => ({ cols: 1, rows: 1 }),
    isRowDirty: () => true,
    needsFullRedraw: () => false,
    clearDirty: () => {},
  };
  if (override !== undefined) {
    source.getCursorColorOverride = () => override;
  }
  return source;
}

function buildRenderer(theme?: { cursor?: string }): {
  renderer: CanvasRenderer;
  ctx: StyleRecordingContext;
} {
  const ctx = new StyleRecordingContext();
  const renderer = new CanvasRenderer(makeFakeCanvas(ctx), {
    fontSize: 15,
    fontFamily: "monospace",
    devicePixelRatio: 1,
    cursorBlink: false,
    ...(theme ? { theme } : {}),
  });
  renderer.resize(1, 1);
  ctx.calls.splice(0);
  ctx.fillRectStyles.splice(0);
  return { renderer, ctx };
}

/** The cursor block is the last grid fill, before reserved-gutter cleanup. */
function cursorFillStyle(ctx: StyleRecordingContext): string {
  expect(ctx.fillRectStyles.length).toBeGreaterThan(0);
  return ctx.fillRectStyles[ctx.fillRectStyles.length - 1];
}

describe("CanvasRenderer cursor color override (OSC 12)", () => {
  it("paints the cursor in the override color when present", () => {
    const { renderer, ctx } = buildRenderer();
    renderer.render(cursorSource({ r: 10, g: 20, b: 30 }), true);
    expect(cursorFillStyle(ctx)).toBe("rgb(10, 20, 30)");
  });

  it("falls back to the theme cursor when the override is null", () => {
    const { renderer, ctx } = buildRenderer({ cursor: "#123456" });
    renderer.render(cursorSource(null), true);
    expect(cursorFillStyle(ctx)).toBe("#123456");
  });

  it("keeps the theme cursor when the source has no override accessor", () => {
    const { renderer, ctx } = buildRenderer();
    renderer.render(cursorSource(), true);
    // DEFAULT_THEME.cursor
    expect(cursorFillStyle(ctx)).toBe("#ffffff");
  });
});
