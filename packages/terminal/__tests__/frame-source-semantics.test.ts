/**
 * OSC 133 row semantics + OSC 12 cursor color override on FrameStateSource.
 *
 * Pure-TS like frame-source.test.ts: FrameUpdates are synthesised inline.
 */

import { beforeEach, describe, expect, test, vi } from "vitest";
import { FrameStateSource } from "../lib/sources/frame-source";
import type {
  ColorOverrides,
  DirtyRow,
  FrameCursor,
  FramePayload,
  FrameRow,
  FrameUpdate,
  HyperlinkEntry,
  WireCell,
} from "../lib/types/frame";

function makeCell(overrides: Partial<WireCell> = {}): WireCell {
  return {
    codepoint: 0x20,
    fg: "Default",
    bg: "Default",
    flags: 0,
    width: 1,
    hyperlink_id: 0,
    grapheme_idx: 0,
    ...overrides,
  };
}

type FrameOverrides = {
  sequence?: number;
  full_redraw?: boolean;
  rows?: FrameRow[];
  dirty_rows?: DirtyRow[];
  scrollback_total?: number;
  scrollback_revision?: number;
  hyperlinks?: HyperlinkEntry[];
  cursor?: FrameCursor;
  modes?: number;
  color_overrides?: ColorOverrides;
};

function makeFrame(overrides: FrameOverrides = {}): FrameUpdate {
  const { full_redraw = false, rows, dirty_rows = [], ...rest } = overrides;
  const payload: FramePayload =
    full_redraw || rows !== undefined ? { Full: rows ?? [] } : { Incremental: dirty_rows };
  return {
    sequence: 1,
    payload,
    hyperlinks: [],
    cursor: { x: 0, y: 0, visible: true, blinking: false, shape: "Block" },
    modes: 0,
    ...rest,
  };
}

function row(semantic?: number): FrameRow {
  return { cells: [makeCell()], wrapped: false, ...(semantic !== undefined ? { semantic } : {}) };
}

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

describe("FrameStateSource row semantics", () => {
  let src: FrameStateSource;

  beforeEach(() => {
    src = new FrameStateSource();
  });

  test("getRowSemantic is 0 before any frame", () => {
    expect(src.getRowSemantic(0)).toBe(0);
  });

  test("decodes semantic marks from full-frame rows (absent = 0)", () => {
    src.onFrame(
      makeFrame({
        sequence: 1,
        full_redraw: true,
        rows: [row(1), row(), row(2), row(0)],
      }),
    );
    expect(src.getRowSemantic(0)).toBe(1);
    expect(src.getRowSemantic(1)).toBe(0);
    expect(src.getRowSemantic(2)).toBe(2);
    expect(src.getRowSemantic(3)).toBe(0);
    expect(src.getRowSemantic(99)).toBe(0);
  });

  test("incremental rows update and reset semantics", () => {
    src.onFrame(makeFrame({ sequence: 1, full_redraw: true, rows: [row(1), row()] }));

    // Row 1 gains a prompt mark; row 0 is rewritten without one (absent = 0).
    src.onFrame(
      makeFrame({
        sequence: 2,
        dirty_rows: [
          { y: 1, cells: [makeCell()], wrapped: false, semantic: 1 },
          { y: 0, cells: [makeCell()], wrapped: false },
        ],
      }),
    );
    expect(src.getRowSemantic(0)).toBe(0);
    expect(src.getRowSemantic(1)).toBe(1);
  });

  test("full redraw replaces the whole semantics table", () => {
    src.onFrame(makeFrame({ sequence: 1, full_redraw: true, rows: [row(1), row(1)] }));
    src.onFrame(makeFrame({ sequence: 2, full_redraw: true, rows: [row(), row()] }));
    expect(src.getRowSemantic(0)).toBe(0);
    expect(src.getRowSemantic(1)).toBe(0);
  });

  test("scrollback rows expose semantics from fetched pages", async () => {
    src.onScrollbackRequest = vi.fn().mockResolvedValue({
      rows: [[makeCell()], [makeCell()], [makeCell()]],
      hyperlinks: [],
      wrapped: [false, false, false],
      semantics: [0, 1, 2],
    });
    src.onFrame(makeFrame({ sequence: 1, full_redraw: true, rows: [row()], scrollback_total: 3 }));

    src.getScrollbackLine(0); // trigger the page fetch
    await flush();

    expect(src.getScrollbackRowSemantic(0)).toBe(0);
    expect(src.getScrollbackRowSemantic(1)).toBe(1);
    expect(src.getScrollbackRowSemantic(2)).toBe(2);
    // Unfetched / out-of-range offsets are unmarked.
    expect(src.getScrollbackRowSemantic(7)).toBe(0);
  });
});

describe("FrameStateSource cursor color override", () => {
  let src: FrameStateSource;

  beforeEach(() => {
    src = new FrameStateSource();
  });

  test("is null before any frame", () => {
    expect(src.getCursorColorOverride()).toBeNull();
  });

  test("adopts the cursor override from color_overrides", () => {
    src.onFrame(
      makeFrame({
        sequence: 1,
        full_redraw: true,
        rows: [row()],
        color_overrides: { palette: [], fg: null, bg: null, cursor: [10, 20, 30] },
      }),
    );
    expect(src.getCursorColorOverride()).toEqual({ r: 10, g: 20, b: 30 });
  });

  test("absent color_overrides keeps the previous cursor override", () => {
    src.onFrame(
      makeFrame({
        sequence: 1,
        full_redraw: true,
        rows: [row()],
        color_overrides: { palette: [], fg: null, bg: null, cursor: [10, 20, 30] },
      }),
    );
    src.onFrame(makeFrame({ sequence: 2, dirty_rows: [] }));
    expect(src.getCursorColorOverride()).toEqual({ r: 10, g: 20, b: 30 });
  });

  test("a full table with cursor null clears the override (replace semantics)", () => {
    src.onFrame(
      makeFrame({
        sequence: 1,
        full_redraw: true,
        rows: [row()],
        color_overrides: { palette: [], fg: null, bg: null, cursor: [10, 20, 30] },
      }),
    );
    src.onFrame(
      makeFrame({
        sequence: 2,
        full_redraw: true,
        rows: [row()],
        color_overrides: { palette: [], fg: null, bg: null, cursor: null },
      }),
    );
    expect(src.getCursorColorOverride()).toBeNull();
  });

  test("a table without a cursor field clears the override", () => {
    src.onFrame(
      makeFrame({
        sequence: 1,
        full_redraw: true,
        rows: [row()],
        color_overrides: { palette: [], fg: null, bg: null, cursor: [10, 20, 30] },
      }),
    );
    src.onFrame(
      makeFrame({
        sequence: 2,
        full_redraw: true,
        rows: [row()],
        color_overrides: { palette: [], fg: null, bg: null } as ColorOverrides,
      }),
    );
    expect(src.getCursorColorOverride()).toBeNull();
  });
});
