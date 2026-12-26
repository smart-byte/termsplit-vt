/**
 * Terminal.jumpToPrompt(direction) — OSC 133 prompt navigation.
 *
 * Layout used by these tests (absolute rows, scrollback length 4, 5 screen rows):
 *
 *   abs 0  scrollback offset 0   semantic 0
 *   abs 1  scrollback offset 1   semantic 1  (prompt)
 *   abs 2  scrollback offset 2   semantic 0
 *   abs 3  scrollback offset 3   semantic 1  (prompt)
 *   abs 4  screen row 0          semantic 0
 *   abs 5  screen row 1          semantic 0
 *   abs 6  screen row 2          semantic 1  (prompt)
 *   abs 7  screen row 3          semantic 0
 *   abs 8  screen row 4          semantic 0
 *
 * jumpToPrompt scans the viewport plus RESIDENT scrollback only (no fetches)
 * and scrolls the found prompt row to the top of the viewport (clamped).
 */

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Terminal } from "../lib/terminal";
import { FrameStateSource } from "../lib/sources/frame-source";
import type { FramePayload, FrameRow, FrameUpdate, WireCell } from "../lib/types/frame";

function makeCell(): WireCell {
  return {
    codepoint: 0x41,
    fg: "Default",
    bg: "Default",
    flags: 0,
    width: 1,
    hyperlink_id: 0,
    grapheme_idx: 0,
  };
}

function row(semantic?: number): FrameRow {
  return {
    cells: [makeCell(), makeCell()],
    wrapped: false,
    ...(semantic !== undefined ? { semantic } : {}),
  };
}

function fullFrame(rows: FrameRow[], sequence: number, scrollbackTotal: number): FrameUpdate {
  const payload: FramePayload = { Full: rows };
  return {
    sequence,
    payload,
    scrollback_total: scrollbackTotal,
    scrollback_revision: 1,
    hyperlinks: [],
    cursor: { x: 0, y: 0, visible: true, blinking: false, shape: "Block" },
    modes: 0,
  };
}

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

describe("Terminal.jumpToPrompt", () => {
  let container: HTMLElement;
  let term: Terminal;
  let src: FrameStateSource;
  let fetcher: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    container = document.createElement("div");
    document.body.appendChild(container);

    src = new FrameStateSource();
    fetcher = vi.fn(async (_offset: number, _len: number) => ({
      rows: [[makeCell()], [makeCell()], [makeCell()], [makeCell()]],
      hyperlinks: [],
      wrapped: [false, false, false, false],
      semantics: [0, 1, 0, 1],
    }));
    src.onScrollbackRequest = fetcher as never;

    term = new Terminal({ state: src, cols: 2, rows: 5 });
    term.open(container);

    src.onFrame(fullFrame([row(), row(), row(1), row(), row()], 1, 4));
    // Make the scrollback page resident so semantics are peekable.
    src.getScrollbackLine(0);
    await flush();
  });

  afterEach(() => {
    term.dispose();
    container.remove();
  });

  test("jumps backward to the previous prompt rows in resident scrollback", () => {
    expect(term.viewportY).toBe(0);

    expect(term.jumpToPrompt(-1)).toBe(true);
    expect(term.viewportY).toBe(1); // prompt at scrollback offset 3 on top

    expect(term.jumpToPrompt(-1)).toBe(true);
    expect(term.viewportY).toBe(3); // prompt at scrollback offset 1 on top

    // No further prompt above — viewport must not move.
    expect(term.jumpToPrompt(-1)).toBe(false);
    expect(term.viewportY).toBe(3);
  });

  test("jumps forward through scrollback and clamps at the bottom for screen prompts", () => {
    term.scrollToLine(term.getScrollbackLength() - 4);

    expect(term.jumpToPrompt(1)).toBe(true);
    expect(term.viewportY).toBe(3);

    expect(term.jumpToPrompt(1)).toBe(true);
    expect(term.viewportY).toBe(1);

    // Next prompt is screen row 2 (absolute 6): scrolling clamps to bottom.
    expect(term.jumpToPrompt(1)).toBe(true);
    expect(term.viewportY).toBe(0);

    // The newest prompt is on screen and the view already shows the bottom.
    expect(term.jumpToPrompt(1)).toBe(false);
    expect(term.viewportY).toBe(0);
  });

  test("returns false when no prompt exists in the requested direction", () => {
    // Replace the screen with promptless rows; the viewport sits at the bottom,
    // so a forward jump has nothing below the current top.
    src.onFrame(fullFrame([row(), row(), row(), row(), row()], 2, 4));
    expect(term.jumpToPrompt(1)).toBe(false);
    expect(term.viewportY).toBe(0);
  });

  test("never triggers scrollback fetches (resident rows only)", () => {
    const calls = fetcher.mock.calls.length;
    term.jumpToPrompt(-1);
    term.jumpToPrompt(-1);
    term.jumpToPrompt(1);
    expect(fetcher.mock.calls.length).toBe(calls);
  });

  test("buffer.active.getRowSemantic resolves scrollback and screen rows by absolute row", () => {
    const buf = term.buffer.active;
    expect(buf.getRowSemantic?.(0)).toBe(0);
    expect(buf.getRowSemantic?.(1)).toBe(1);
    expect(buf.getRowSemantic?.(3)).toBe(1);
    expect(buf.getRowSemantic?.(5)).toBe(0);
    expect(buf.getRowSemantic?.(6)).toBe(1);
    expect(buf.getRowSemantic?.(99)).toBe(0);
  });
});
