/**
 * All tests are pure-TS — no WASM, no DOM, no canvas required.
 * We synthesise FrameUpdate objects inline and exercise the state machine.
 */

import { describe, expect, test, vi, beforeEach } from "vitest";
import { FrameStateSource, ModeBits } from "../lib/sources/frame-source";
import { TERMINAL_RESOURCE_LIMITS } from "../lib/resource-decoder";
import {
  CellFlags,
  UL_STYLE_MASK,
  UL_STYLE_SHIFT,
  UlStyle,
  type GraphicsPlacement,
} from "../lib/types";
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

/**
 * Build a minimal WireCell (the shape the producer actually serializes) with
 * sensible defaults. FrameStateSource converts these to GhosttyCells, so
 * tests assert on stable fields (codepoint, hyperlink_id) rather than the
 * resolved RGB.
 */
function makeCell(overrides: Partial<WireCell> = {}): WireCell {
  return {
    codepoint: 0x20, // space
    fg: "Default",
    bg: "Default",
    flags: 0,
    width: 1,
    hyperlink_id: 0,
    grapheme_idx: 0,
    ...overrides,
  };
}

/**
 * Friendly override knobs. `full_redraw`/`rows`/`dirty_rows` are translated into
 * the wire `payload` enum below so the many call sites keep their readable shape.
 */
type FrameOverrides = {
  session_id?: string;
  stream_epoch?: string;
  sequence?: number;
  full_redraw?: boolean;
  rows?: FrameRow[];
  dirty_rows?: DirtyRow[];
  scrollback_total?: number;
  scrollback_revision?: number;
  scrollback_origin?: number;
  scrollback_epoch?: number;
  hyperlinks?: HyperlinkEntry[];
  cursor?: FrameCursor;
  modes?: number;
  graphemes?: string[];
  color_overrides?: ColorOverrides;
  graphics?: GraphicsPlacement[];
  title?: string;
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

describe("FrameStateSource", () => {
  let src: FrameStateSource;

  beforeEach(() => {
    src = new FrameStateSource();
  });

  describe("dimension validation", () => {
    test("requires constructor dimensions as a complete pair", () => {
      expect(() => new FrameStateSource(80)).toThrow(/both initialCols and initialRows/);
      expect(() => new FrameStateSource(undefined, 24)).toThrow(/both initialCols and initialRows/);
    });

    test("rejects unsafe resizes without changing the current grid", () => {
      src.resize(80, 24);

      expect(() => src.resize(Number.POSITIVE_INFINITY, 24)).toThrow(/cols/);
      expect(() => src.resize(80.5, 24)).toThrow(/cols/);
      expect(() => src.resize(4_096, 257)).toThrow(/at most/);
      expect(src.getDimensions()).toEqual({ cols: 80, rows: 24 });
      expect(src.getLine(23)).toHaveLength(80);
    });
  });

  describe("full_redraw=true", () => {
    test("populates active rows from frame.rows", () => {
      const row0 = [makeCell({ codepoint: 0x41 }), makeCell({ codepoint: 0x42 })];
      const row1 = [makeCell({ codepoint: 0x43 }), makeCell({ codepoint: 0x44 })];

      src.onFrame(
        makeFrame({
          sequence: 1,
          full_redraw: true,
          rows: [
            { cells: row0, wrapped: false },
            { cells: row1, wrapped: false },
          ],
        }),
      );

      // getLine returns converted GhosttyCells; assert on the stable codepoints.
      expect(src.getLine(0)?.map((c) => c.codepoint)).toEqual([0x41, 0x42]);
      expect(src.getLine(1)?.map((c) => c.codepoint)).toEqual([0x43, 0x44]);
      expect(src.getLine(2)).toBeNull();
    });

    test("getDimensions reflects loaded rows", () => {
      const col = makeCell();
      src.onFrame(
        makeFrame({
          sequence: 1,
          full_redraw: true,
          rows: [
            { cells: [col, col, col], wrapped: false },
            { cells: [col, col, col], wrapped: false },
          ],
        }),
      );
      expect(src.getDimensions()).toEqual({ cols: 3, rows: 2 });
    });

    test("needsFullRedraw() is true after full_redraw frame", () => {
      src.onFrame(makeFrame({ sequence: 1, full_redraw: true, rows: [] }));
      expect(src.needsFullRedraw()).toBe(true);
    });

    test("clearDirty() resets needsFullRedraw and isRowDirty", () => {
      const col = makeCell();
      src.onFrame(
        makeFrame({
          sequence: 1,
          full_redraw: true,
          rows: [{ cells: [col], wrapped: false }],
        }),
      );
      expect(src.needsFullRedraw()).toBe(true);
      expect(src.isRowDirty(0)).toBe(true);

      src.clearDirty();

      expect(src.needsFullRedraw()).toBe(false);
      expect(src.isRowDirty(0)).toBe(false);
    });
  });

  describe("grapheme clusters", () => {
    // Skin-tone thumbs-up: U+1F44D U+1F3FD — base + modifier, one cell, two cps.
    const cluster = String.fromCodePoint(0x1f44d, 0x1f3fd);

    test("resolves grapheme_len and getGraphemeString from the frame table", () => {
      src.onFrame(
        makeFrame({
          sequence: 1,
          full_redraw: true,
          graphemes: ["", cluster],
          rows: [
            {
              cells: [
                makeCell({ codepoint: 0x1f44d, grapheme_idx: 1 }),
                makeCell({ codepoint: 0x41 }),
              ],
              wrapped: false,
            },
          ],
        }),
      );

      const line = src.getLine(0)!;
      // Clustered cell: grapheme_len counts codepoints beyond the base (2 - 1).
      expect(line[0].grapheme_len).toBe(1);
      expect(src.getGraphemeString(0, 0)).toBe(cluster);
      expect(line[1].grapheme_len).toBe(0);
      expect(src.getGraphemeString(0, 1)).toBe("");
    });

    test("returns empty string for out-of-range positions", () => {
      src.onFrame(
        makeFrame({
          sequence: 1,
          full_redraw: true,
          rows: [{ cells: [makeCell()], wrapped: false }],
        }),
      );
      expect(src.getGraphemeString(5, 5)).toBe("");
    });

    test("partial update refreshes grapheme strings for the dirty row", () => {
      src.onFrame(
        makeFrame({
          sequence: 1,
          full_redraw: true,
          graphemes: ["", cluster],
          rows: [{ cells: [makeCell({ codepoint: 0x1f44d, grapheme_idx: 1 })], wrapped: false }],
        }),
      );
      expect(src.getGraphemeString(0, 0)).toBe(cluster);

      // A later partial frame replaces the row with a plain cell and its own
      // (empty) table; the stale cluster must not linger.
      src.onFrame(
        makeFrame({
          sequence: 2,
          full_redraw: false,
          graphemes: [""],
          dirty_rows: [{ y: 0, cells: [makeCell({ codepoint: 0x41 })], wrapped: false }],
        }),
      );
      expect(src.getGraphemeString(0, 0)).toBe("");
      expect(src.getLine(0)![0].grapheme_len).toBe(0);
    });
  });

  describe("partial update", () => {
    test("updates only the dirty rows, leaves others unchanged", () => {
      const colA = makeCell({ codepoint: 0x41 });
      const colB = makeCell({ codepoint: 0x42 });

      src.onFrame(
        makeFrame({
          sequence: 1,
          full_redraw: true,
          rows: [
            { cells: [colA], wrapped: false },
            { cells: [colA], wrapped: false },
          ],
        }),
      );
      src.clearDirty();

      src.onFrame(
        makeFrame({
          sequence: 2,
          full_redraw: false,
          dirty_rows: [{ y: 1, cells: [colB], wrapped: false }],
        }),
      );

      expect(src.getLine(0)?.map((c) => c.codepoint)).toEqual([0x41]);
      expect(src.getLine(1)?.map((c) => c.codepoint)).toEqual([0x42]);
      expect(src.isRowDirty(0)).toBe(false);
      expect(src.isRowDirty(1)).toBe(true);
    });
  });

  describe("hyperlinks", () => {
    test("getHyperlinkUri returns URI for a cell with a matching hyperlink_id", () => {
      const linkedCell = makeCell({ hyperlink_id: 7 });
      const plainCell = makeCell({ hyperlink_id: 0 });

      src.onFrame(
        makeFrame({
          sequence: 1,
          full_redraw: true,
          rows: [{ cells: [plainCell, linkedCell, plainCell], wrapped: false }],
          hyperlinks: [{ id: 7, uri: "https://example.com" }],
        }),
      );

      expect(src.getHyperlinkUri(0, 1)).toBe("https://example.com");
      expect(src.getHyperlinkUri(0, 0)).toBeNull();
      expect(src.getHyperlinkUri(0, 2)).toBeNull();
    });

    test("returns null for a hyperlink_id not in the map", () => {
      const cell = makeCell({ hyperlink_id: 99 });
      src.onFrame(
        makeFrame({
          sequence: 1,
          full_redraw: true,
          rows: [{ cells: [cell], wrapped: false }],
          hyperlinks: [],
        }),
      );
      expect(src.getHyperlinkUri(0, 0)).toBeNull();
    });

    test("hyperlink map is cleared on full_redraw", () => {
      src.onFrame(
        makeFrame({
          sequence: 1,
          full_redraw: false,
          hyperlinks: [{ id: 5, uri: "https://old.example" }],
        }),
      );

      // Full redraw without the entry — map should be cleared.
      const cell = makeCell({ hyperlink_id: 5 });
      src.onFrame(
        makeFrame({
          sequence: 2,
          full_redraw: true,
          rows: [{ cells: [cell], wrapped: false }],
          hyperlinks: [],
        }),
      );

      expect(src.getHyperlinkUri(0, 0)).toBeNull();
    });

    test("getHyperlinkUri ignores scrollback on the alternate screen", () => {
      // scrollback_total is non-zero, but the alt screen never shows history:
      // an absolute row that would be scrollback on the normal screen must
      // resolve against the LIVE id table here, not the page table.
      src.onFrame(
        makeFrame({
          sequence: 1,
          full_redraw: true,
          modes: 1, // ALT_SCREEN
          // active[0] carries a live link; alt buffer is 0-based.
          rows: [{ cells: [makeCell({ hyperlink_id: 7 })], wrapped: false }],
          hyperlinks: [{ id: 7, uri: "https://alt.example" }],
          scrollback_total: 5,
        }),
      );

      expect(src.isAlternateScreen()).toBe(true);
      // Row 0 is a live alt row (NOT scrollback offset 0) => live id 7.
      expect(src.getHyperlinkUri(0, 0)).toBe("https://alt.example");
    });
  });

  describe("sequence gap detection", () => {
    test("out-of-sequence partial frame is dropped, warns, and requests a resync", () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const resync = vi.fn();
      src.onResyncRequest = resync;

      // Establish expectedSeq = 2 after the first frame.
      src.onFrame(
        makeFrame({
          sequence: 1,
          full_redraw: true,
          rows: [{ cells: [makeCell()], wrapped: false }],
        }),
      );
      expect(src.getDimensions().rows).toBe(1);

      // A gapped PARTIAL (expected 2, got 5) would corrupt stale rows — drop it.
      src.onFrame(
        makeFrame({
          sequence: 5,
          full_redraw: false,
          dirty_rows: [{ y: 0, cells: [makeCell({ codepoint: 0x42 })], wrapped: false }],
        }),
      );

      expect(src.getLine(0)?.[0].codepoint).not.toBe(0x42);
      expect(warnSpy).toHaveBeenCalledOnce();
      expect(warnSpy.mock.calls[0][0]).toContain("sequence gap");
      expect(resync).toHaveBeenCalledOnce();

      warnSpy.mockRestore();
    });

    test("while desynced, partial frames are dropped until a full_redraw recovers", () => {
      expectConsoleWarning(/^\[FrameStateSource\] sequence gap:/);
      src.onFrame(
        makeFrame({
          sequence: 1,
          full_redraw: true,
          rows: [{ cells: [makeCell()], wrapped: false }],
        }),
      );
      src.onFrame(
        makeFrame({
          sequence: 9,
          full_redraw: false,
          dirty_rows: [{ y: 0, cells: [makeCell({ codepoint: 0x42 })], wrapped: false }],
        }),
      );
      // Even an in-sequence-looking partial is dropped while desynced.
      src.onFrame(
        makeFrame({
          sequence: 10,
          full_redraw: false,
          dirty_rows: [{ y: 0, cells: [makeCell({ codepoint: 0x43 })], wrapped: false }],
        }),
      );
      expect(src.getLine(0)?.[0].codepoint).not.toBe(0x43);

      // A full_redraw recovers and applies.
      src.onFrame(
        makeFrame({
          sequence: 50,
          full_redraw: true,
          rows: [{ cells: [makeCell({ codepoint: 0x58 })], wrapped: false }],
        }),
      );
      expect(src.getLine(0)?.[0].codepoint).toBe(0x58);

      // Back in sync: subsequent partials apply again.
      src.onFrame(
        makeFrame({
          sequence: 51,
          full_redraw: false,
          dirty_rows: [{ y: 0, cells: [makeCell({ codepoint: 0x59 })], wrapped: false }],
        }),
      );
      expect(src.getLine(0)?.[0].codepoint).toBe(0x59);
    });

    test("an out-of-sequence full_redraw is accepted immediately (self-contained)", () => {
      const resync = vi.fn();
      src.onResyncRequest = resync;
      src.onFrame(
        makeFrame({
          sequence: 1,
          full_redraw: true,
          rows: [{ cells: [makeCell()], wrapped: false }],
        }),
      );

      // Gapped full_redraw (expected 2, got 42) — applied, no desync/resync.
      src.onFrame(
        makeFrame({
          sequence: 42,
          full_redraw: true,
          rows: [{ cells: [makeCell({ codepoint: 0x58 })], wrapped: false }],
        }),
      );
      expect(src.getLine(0)?.[0].codepoint).toBe(0x58);
      expect(resync).not.toHaveBeenCalled();
    });

    test("a stale full frame in the current epoch cannot roll state backward", () => {
      expectConsoleWarning(/^\[FrameStateSource\] sequence gap:/);
      src.onFrame(
        makeFrame({
          session_id: "session-a",
          stream_epoch: "epoch-a",
          sequence: 10,
          full_redraw: true,
          rows: [{ cells: [makeCell({ codepoint: 0x41 })], wrapped: false }],
        }),
      );
      src.onFrame(
        makeFrame({
          session_id: "session-a",
          stream_epoch: "epoch-a",
          sequence: 11,
          dirty_rows: [{ y: 0, cells: [makeCell({ codepoint: 0x42 })], wrapped: false }],
        }),
      );

      // Delayed recovery snapshot from before sequence 11.
      src.onFrame(
        makeFrame({
          session_id: "session-a",
          stream_epoch: "epoch-a",
          sequence: 9,
          full_redraw: true,
          rows: [{ cells: [makeCell({ codepoint: 0x5a })], wrapped: false }],
        }),
      );

      expect(src.getLine(0)?.[0].codepoint).toBe(0x42);
      expect(src.getDiagnostics().sequence).toBe(11);

      // A gap proves the producer has already reached sequence 20. A Full at
      // 15 is newer than the last APPLIED frame but still stale relative to
      // the stream and must not be used for recovery.
      src.onFrame(
        makeFrame({
          session_id: "session-a",
          stream_epoch: "epoch-a",
          sequence: 20,
          dirty_rows: [{ y: 0, cells: [makeCell({ codepoint: 0x58 })], wrapped: false }],
        }),
      );
      src.onFrame(
        makeFrame({
          session_id: "session-a",
          stream_epoch: "epoch-a",
          sequence: 15,
          full_redraw: true,
          rows: [{ cells: [makeCell({ codepoint: 0x59 })], wrapped: false }],
        }),
      );
      expect(src.getLine(0)?.[0].codepoint).toBe(0x42);
      expect(src.getDiagnostics()).toMatchObject({
        sequence: 11,
        highestObservedSequence: 20,
      });

      src.onFrame(
        makeFrame({
          session_id: "session-a",
          stream_epoch: "epoch-a",
          sequence: 21,
          full_redraw: true,
          rows: [{ cells: [makeCell({ codepoint: 0x43 })], wrapped: false }],
        }),
      );
      expect(src.getLine(0)?.[0].codepoint).toBe(0x43);
      expect(src.getDiagnostics().sequence).toBe(21);
    });

    test("a new epoch requires Full, resets sticky state, and retires the old epoch", () => {
      expectConsoleWarning(/^\[FrameStateSource\] sequence gap:/);
      const resync = vi.fn();
      const titles: string[] = [];
      src.onResyncRequest = resync;
      src.onTitleChange((title) => titles.push(title));

      const oldPlacement: GraphicsPlacement = {
        image_id: 7,
        row: 0,
        col: 0,
        cols: 1,
        rows: 1,
        z: 0,
      };
      src.onFrame(
        makeFrame({
          session_id: "session-a",
          stream_epoch: "epoch-a",
          sequence: 50,
          full_redraw: true,
          rows: [{ cells: [makeCell({ codepoint: 0x41 })], wrapped: false }],
          color_overrides: { palette: [], fg: null, bg: null, cursor: [1, 2, 3] },
          graphics: [oldPlacement],
          title: "old title",
        }),
      );

      // An Incremental cannot establish a different producer incarnation.
      src.onFrame(
        makeFrame({
          session_id: "session-a",
          stream_epoch: "epoch-b",
          sequence: 5,
          dirty_rows: [{ y: 0, cells: [makeCell({ codepoint: 0x58 })], wrapped: false }],
        }),
      );
      expect(src.getLine(0)?.[0].codepoint).toBe(0x41);
      expect(resync).toHaveBeenCalledOnce();

      // A delayed Full from before the observed Incremental is not a safe
      // baseline: applying later deltas would omit the state between 3 and 5.
      src.onFrame(
        makeFrame({
          session_id: "session-a",
          stream_epoch: "epoch-b",
          sequence: 2,
          full_redraw: true,
          rows: [{ cells: [makeCell({ codepoint: 0x5a })], wrapped: false }],
        }),
      );
      expect(src.getLine(0)?.[0].codepoint).toBe(0x41);

      // Full omissions are resets, not "keep state from epoch A".
      src.onFrame(
        makeFrame({
          session_id: "session-a",
          stream_epoch: "epoch-b",
          sequence: 6,
          full_redraw: true,
          rows: [{ cells: [makeCell({ codepoint: 0x42 })], wrapped: false }],
        }),
      );
      expect(src.getLine(0)?.[0].codepoint).toBe(0x42);
      expect(src.getCursorColorOverride()).toBeNull();
      expect(src.getGraphicsPlacements()).toEqual([]);
      expect(titles).toEqual(["old title", ""]);
      expect(src.getDiagnostics()).toMatchObject({
        sequence: 6,
        sessionId: "session-a",
        streamEpoch: "epoch-b",
        awaitingFullFrame: false,
      });

      // Epoch A is now retired even though this frame is newer in A's own
      // sequence space.
      src.onFrame(
        makeFrame({
          session_id: "session-a",
          stream_epoch: "epoch-a",
          sequence: 51,
          full_redraw: true,
          rows: [{ cells: [makeCell({ codepoint: 0x5a })], wrapped: false }],
        }),
      );
      expect(src.getLine(0)?.[0].codepoint).toBe(0x42);
      expect(src.getDiagnostics().streamEpoch).toBe("epoch-b");
    });

    test("a retired epoch may return with a Full after the handoff window", () => {
      // A view leaves the producer of epoch R for another one (epoch L retires R)
      // and comes back. R never restarted, so it sends the SAME epoch again. The
      // tombstone must expire so that R can be adopted again; only stale frames that
      // were in flight during the handoff should be blocked.
      vi.useFakeTimers();
      try {
        vi.setSystemTime(1_000_000);
        src.onFrame(
          makeFrame({
            session_id: "session-a",
            stream_epoch: "epoch-remote",
            sequence: 50,
            full_redraw: true,
            rows: [{ cells: [makeCell({ codepoint: 0x52 })], wrapped: false }],
          }),
        );
        src.onFrame(
          makeFrame({
            session_id: "session-a",
            stream_epoch: "epoch-local",
            sequence: 1,
            full_redraw: true,
            rows: [{ cells: [makeCell({ codepoint: 0x4c })], wrapped: false }],
          }),
        );
        expect(src.getDiagnostics().streamEpoch).toBe("epoch-local");

        // Within the handoff window a stale remote Full must still lose.
        vi.setSystemTime(1_001_000);
        src.onFrame(
          makeFrame({
            session_id: "session-a",
            stream_epoch: "epoch-remote",
            sequence: 51,
            full_redraw: true,
            rows: [{ cells: [makeCell({ codepoint: 0x58 })], wrapped: false }],
          }),
        );
        expect(src.getDiagnostics().streamEpoch).toBe("epoch-local");
        expect(src.getLine(0)?.[0].codepoint).toBe(0x4c);

        // After the window the returning epoch re-adopts via its Full.
        vi.setSystemTime(1_004_100);
        src.onFrame(
          makeFrame({
            session_id: "session-a",
            stream_epoch: "epoch-remote",
            sequence: 52,
            full_redraw: true,
            rows: [{ cells: [makeCell({ codepoint: 0x42 })], wrapped: false }],
          }),
        );
        expect(src.getDiagnostics().streamEpoch).toBe("epoch-remote");
        expect(src.getLine(0)?.[0].codepoint).toBe(0x42);
      } finally {
        vi.useRealTimers();
      }
    });

    test("an explicit re-subscription re-adopts a session retired moments ago", () => {
      // A view that switches A → B → A within the tombstone window. The
      // second switch is a deliberate new subscription, not a stale producer
      // racing the handoff, so its Full must be applied — otherwise the view
      // keeps showing B while the header says A.
      vi.useFakeTimers();
      try {
        vi.setSystemTime(2_000_000);
        src.onFrame(
          makeFrame({
            session_id: "session-a",
            stream_epoch: "epoch-a",
            sequence: 10,
            full_redraw: true,
            rows: [{ cells: [makeCell({ codepoint: 0x41 })], wrapped: false }],
          }),
        );
        src.beginFrameStream();
        src.onFrame(
          makeFrame({
            session_id: "session-b",
            stream_epoch: "epoch-b",
            sequence: 3,
            full_redraw: true,
            rows: [{ cells: [makeCell({ codepoint: 0x42 })], wrapped: false }],
          }),
        );
        expect(src.getLine(0)?.[0].codepoint).toBe(0x42);

        vi.setSystemTime(2_000_900);
        src.beginFrameStream();
        src.onFrame(
          makeFrame({
            session_id: "session-a",
            stream_epoch: "epoch-a",
            sequence: 11,
            full_redraw: true,
            rows: [{ cells: [makeCell({ codepoint: 0x41 })], wrapped: false }],
          }),
        );
        expect(src.getDiagnostics()).toMatchObject({
          sessionId: "session-a",
          streamEpoch: "epoch-a",
          awaitingFullFrame: false,
        });
        expect(src.getLine(0)?.[0].codepoint).toBe(0x41);
      } finally {
        vi.useRealTimers();
      }
    });

    test("beginFrameStream holds incrementals until a newer full snapshot arrives", () => {
      expectConsoleWarning(/^\[FrameStateSource\] sequence gap:/);
      const resync = vi.fn();
      src.onResyncRequest = resync;
      src.onFrame(
        makeFrame({
          session_id: "session-a",
          stream_epoch: "epoch-a",
          sequence: 1,
          full_redraw: true,
          rows: [{ cells: [makeCell({ codepoint: 0x41 })], wrapped: false }],
        }),
      );

      src.beginFrameStream();
      expect(src.getDiagnostics()).toMatchObject({ sequence: 0, awaitingFullFrame: true });
      src.onFrame(
        makeFrame({
          session_id: "session-a",
          stream_epoch: "epoch-a",
          sequence: 2,
          dirty_rows: [{ y: 0, cells: [makeCell({ codepoint: 0x42 })], wrapped: false }],
        }),
      );
      expect(src.getLine(0)?.[0].codepoint).toBe(0x41);
      expect(resync).toHaveBeenCalledOnce();

      src.onFrame(
        makeFrame({
          session_id: "session-a",
          stream_epoch: "epoch-a",
          sequence: 3,
          full_redraw: true,
          rows: [{ cells: [makeCell({ codepoint: 0x43 })], wrapped: false }],
        }),
      );
      expect(src.getLine(0)?.[0].codepoint).toBe(0x43);
      expect(src.getDiagnostics()).toMatchObject({ sequence: 3, awaitingFullFrame: false });
    });

    test("first frame (expectedSeq=0) is accepted regardless of sequence number", () => {
      // No prior frame → expectedSeq === 0 → accept any sequence.
      src.onFrame(
        makeFrame({
          sequence: 999,
          full_redraw: true,
          rows: [{ cells: [makeCell({ codepoint: 0x5a })], wrapped: false }],
        }),
      );
      expect(src.getLine(0)?.[0].codepoint).toBe(0x5a);
    });
  });

  describe("desync resync throttling", () => {
    const fullFrame = (sequence: number, cp = 0x41) =>
      makeFrame({
        sequence,
        full_redraw: true,
        rows: [{ cells: [makeCell({ codepoint: cp })], wrapped: false }],
      });
    const partialFrame = (sequence: number, cp = 0x42) =>
      makeFrame({
        sequence,
        full_redraw: false,
        dirty_rows: [{ y: 0, cells: [makeCell({ codepoint: cp })], wrapped: false }],
      });

    test("repeated partials while desynced re-request a resync per throttle window (no strand, no spam)", () => {
      vi.useFakeTimers();
      // Realistic wall-clock so the first request isn't gated by lastResyncRequest's 0-init.
      vi.setSystemTime(1_000_000);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const resync = vi.fn();
      src.onResyncRequest = resync;

      // In sequence → expectedSeq = 2.
      src.onFrame(fullFrame(1));

      src.onFrame(partialFrame(5));
      expect(resync).toHaveBeenCalledTimes(1);

      // Another partial within the 500ms window → dropped, no extra request (no spam).
      vi.setSystemTime(1_000_100);
      src.onFrame(partialFrame(6));
      expect(resync).toHaveBeenCalledTimes(1);

      // Past the window → re-request. The recovering redraw may have been lost too,
      // so a stuck session must keep asking rather than strand.
      vi.setSystemTime(1_000_600);
      src.onFrame(partialFrame(7));
      expect(resync).toHaveBeenCalledTimes(2);

      // A full_redraw recovers; later in-sequence partials apply and don't resync.
      src.onFrame(fullFrame(99));
      vi.setSystemTime(2_000_000);
      src.onFrame(partialFrame(100, 0x59));
      expect(src.getLine(0)?.[0].codepoint).toBe(0x59);
      expect(resync).toHaveBeenCalledTimes(2);

      warn.mockRestore();
      vi.useRealTimers();
    });
  });

  describe("scrollback eviction", () => {
    const flush = () => new Promise((r) => setTimeout(r, 0));

    const ringFrame = (sequence: number, fullRedraw: boolean, scrollbackTotal: number) =>
      makeFrame({
        sequence,
        full_redraw: fullRedraw,
        rows: fullRedraw ? [{ cells: [makeCell()], wrapped: false }] : undefined,
        dirty_rows: fullRedraw ? [] : [{ y: 0, cells: [makeCell()], wrapped: false }],
        scrollback_total: scrollbackTotal,
      });

    test("cached pages survive ring growth and steady-total redraws, invalidate on shrink", async () => {
      expectConsoleError(/^\[FrameStateSource\] resource rejected/, 2);
      const req = vi.fn(async () => ({ rows: [[makeCell()]], hyperlinks: [] }));
      src.onScrollbackRequest = req;

      // Ring at 200 (under cap) → fetch offset 0.
      src.onFrame(ringFrame(1, true, 200));
      src.getScrollbackLine(0);
      await flush();
      expect(req).toHaveBeenCalledTimes(1);

      // Ring GROWS to 250 (offsets stable) → cached page stays valid, no refetch.
      src.onFrame(ringFrame(2, false, 250));
      src.getScrollbackLine(0);
      await flush();
      expect(req).toHaveBeenCalledTimes(1);

      // Ring HOLDS at 250 with a content change (an in-place screen redraw — NOT
      // necessarily an eviction; the two are indistinguishable from the total
      // alone). The cache must stay valid: bumping here starved scrollback under
      // redrawing apps. So no refetch.
      src.onFrame(ringFrame(3, false, 250));
      src.getScrollbackLine(0);
      await flush();
      expect(req).toHaveBeenCalledTimes(1);

      // A shrink (e.g. screen reset) makes offsets suspect → invalidate → refetch.
      src.onFrame(ringFrame(4, false, 100));
      src.getScrollbackLine(0);
      await flush();
      expect(req).toHaveBeenCalledTimes(2);
    });
  });

  describe("isRowWrapped", () => {
    test("full_redraw sets wrapped rows from frame.rows[].wrapped", () => {
      src.onFrame(
        makeFrame({
          sequence: 1,
          full_redraw: true,
          rows: [
            { cells: [makeCell()], wrapped: true },
            { cells: [makeCell()], wrapped: false },
          ],
        }),
      );
      expect(src.isRowWrapped(0)).toBe(true);
      expect(src.isRowWrapped(1)).toBe(false);
    });

    test("partial update can set and clear wrapped on individual rows", () => {
      src.onFrame(
        makeFrame({
          sequence: 1,
          full_redraw: true,
          rows: [
            { cells: [makeCell()], wrapped: true },
            { cells: [makeCell()], wrapped: true },
          ],
        }),
      );

      src.onFrame(
        makeFrame({
          sequence: 2,
          full_redraw: false,
          dirty_rows: [
            { y: 0, cells: [makeCell()], wrapped: false },
            { y: 1, cells: [makeCell()], wrapped: true },
          ],
        }),
      );

      expect(src.isRowWrapped(0)).toBe(false);
      expect(src.isRowWrapped(1)).toBe(true);
    });

    test("full_redraw clears previous wrapped set", () => {
      src.onFrame(
        makeFrame({
          sequence: 1,
          full_redraw: true,
          rows: [{ cells: [makeCell()], wrapped: true }],
        }),
      );
      expect(src.isRowWrapped(0)).toBe(true);

      src.onFrame(
        makeFrame({
          sequence: 2,
          full_redraw: true,
          rows: [{ cells: [makeCell()], wrapped: false }],
        }),
      );
      expect(src.isRowWrapped(0)).toBe(false);
    });
  });

  describe("cursor and modes", () => {
    test("getCursor() reflects the last frame cursor", () => {
      src.onFrame(
        makeFrame({
          sequence: 1,
          cursor: { x: 5, y: 3, visible: false, blinking: true, shape: "Bar" },
        }),
      );
      // Wire `shape: 'Bar'` maps to renderer `style: 'bar'`.
      expect(src.getCursor()).toEqual({ x: 5, y: 3, visible: false, blinking: true, style: "bar" });
    });

    test("isAlternateScreen uses ModeBits.ALT_SCREEN (bit 0)", () => {
      src.onFrame(makeFrame({ sequence: 1, modes: 1 /* ALT_SCREEN */ }));
      expect(src.isAlternateScreen()).toBe(true);

      src.onFrame(makeFrame({ sequence: 2, modes: 0 }));
      expect(src.isAlternateScreen()).toBe(false);
    });

    test("hasBracketedPaste uses ModeBits.BRACKETED_PASTE (bit 1)", () => {
      src.onFrame(makeFrame({ sequence: 1, modes: 0b10 }));
      expect(src.hasBracketedPaste()).toBe(true);
    });

    test("hasFocusEvents uses ModeBits.FOCUS_EVENTS (bit 2)", () => {
      src.onFrame(makeFrame({ sequence: 1, modes: 0b100 }));
      expect(src.hasFocusEvents()).toBe(true);
    });

    test("getMode(1) reflects DECCKM via CURSOR_KEY_APP (bit 9)", () => {
      src.onFrame(makeFrame({ sequence: 1, modes: 1 << 9 }));
      expect(src.getMode(1, false)).toBe(true); // application cursor keys on

      src.onFrame(makeFrame({ sequence: 2, modes: 0 }));
      expect(src.getMode(1, false)).toBe(false);

      // ANSI-mode (not DEC private) queries are not tracked here.
      src.onFrame(makeFrame({ sequence: 3, modes: 1 << 9 }));
      expect(src.getMode(1, true)).toBe(false);
    });

    test("getMode(66) reflects DECKPAM via KEYPAD_APP (bit 10)", () => {
      src.onFrame(makeFrame({ sequence: 1, modes: 1 << 10 }));
      expect(src.getMode(66, false)).toBe(true); // application keypad on

      src.onFrame(makeFrame({ sequence: 2, modes: 0 }));
      expect(src.getMode(66, false)).toBe(false);

      // ANSI-mode queries are not tracked.
      src.onFrame(makeFrame({ sequence: 3, modes: 1 << 10 }));
      expect(src.getMode(66, true)).toBe(false);
    });

    test("hasMouseTracking returns true for any mouse bit set", () => {
      // MOUSE_X10 = bit 3
      src.onFrame(makeFrame({ sequence: 1, modes: 0b1000 }));
      expect(src.hasMouseTracking()).toBe(true);

      // MOUSE_ANY_EVENT = bit 6
      src.onFrame(makeFrame({ sequence: 2, modes: 0b1000000 }));
      expect(src.hasMouseTracking()).toBe(true);

      src.onFrame(makeFrame({ sequence: 3, modes: 0 }));
      expect(src.hasMouseTracking()).toBe(false);
    });

    test("getMode reports each negotiated mouse mode exactly", () => {
      src.onFrame(makeFrame({ sequence: 1, modes: ModeBits.MOUSE_VT200 }));
      expect(src.getMode(9, false)).toBe(false);
      expect(src.getMode(1000, false)).toBe(true);
      expect(src.getMode(1002, false)).toBe(false);
      expect(src.getMode(1003, false)).toBe(false);

      src.onFrame(makeFrame({ sequence: 2, modes: ModeBits.MOUSE_ANY_EVENT }));
      expect(src.getMode(1000, false)).toBe(false);
      expect(src.getMode(1003, false)).toBe(true);
    });

    test("getKittyFlags decodes KITTY_KBD_* mode bits into KittyKeyFlags space", () => {
      // KITTY_KBD_1 (bit 11) | KITTY_KBD_4 (bit 14) = disambiguate(1) | report-all(8).
      src.onFrame(makeFrame({ sequence: 1, modes: (1 << 11) | (1 << 14) }));
      expect(src.getKittyFlags()).toBe(0b1001);

      // KITTY_KBD_2 (bit 12) | KITTY_KBD_3 (bit 13) | KITTY_KBD_5 (bit 15)
      // = report-events(2) | report-alternates(4) | report-associated(16).
      src.onFrame(makeFrame({ sequence: 2, modes: (1 << 12) | (1 << 13) | (1 << 15) }));
      expect(src.getKittyFlags()).toBe(2 | 4 | 16);

      src.onFrame(makeFrame({ sequence: 3, modes: 1 /* ALT_SCREEN, not Kitty */ }));
      expect(src.getKittyFlags()).toBe(0);
    });
  });

  describe("on-demand scrollback", () => {
    /** Flush pending microtasks so a resolved onScrollbackRequest populates the cache. */
    const flush = () => new Promise<void>((r) => setTimeout(r, 0));

    test("getScrollbackLength reflects frame.scrollback_total", () => {
      src.onFrame(makeFrame({ sequence: 1, scrollback_total: 7 }));
      expect(src.getScrollbackLength()).toBe(7);
    });

    describe("when a capped ring evicts its oldest rows", () => {
      const history = (origin: number) => ({
        scrollback_total: 4,
        scrollback_origin: origin,
        scrollback_epoch: 1,
      });
      const letters = (offset: number, len: number) =>
        Array.from({ length: len }, (_, index) => [
          makeCell({ codepoint: 0x41 + 100 + offset + index }),
        ]);

      beforeEach(async () => {
        src.onScrollbackRequest = vi.fn(async (offset: number, len: number) => ({
          rows: letters(offset, Math.min(len, 4 - offset)),
          hyperlinks: [],
        }));
        src.onFrame(makeFrame({ sequence: 1, rows: [], ...history(100) }));
        src.getScrollbackLine(0);
        await flush();
      });

      test("keeps the rows that survived at their new offsets", () => {
        src.onFrame(makeFrame({ sequence: 2, ...history(102) }));

        expect(src.getScrollbackLine(0)?.[0].codepoint).toBe(0x41 + 102);
        expect(src.getScrollbackLine(1)?.[0].codepoint).toBe(0x41 + 103);
        expect(src.getScrollbackLine(2)).toBeNull();
      });

      test("drops everything when the ring is rebuilt", () => {
        src.onFrame(makeFrame({ sequence: 2, ...history(100), scrollback_epoch: 2 }));

        expect(src.getScrollbackLine(0)).toBeNull();
      });
    });

    test("getScrollbackLine fetches the enclosing page on miss, then serves cache", async () => {
      const page: WireCell[][] = [[makeCell({ codepoint: 0x41 })], [makeCell({ codepoint: 0x42 })]];
      const fetcher = vi.fn().mockResolvedValue({ rows: page, hyperlinks: [] });
      const invalidated = vi.fn();
      src.onRenderInvalidated(invalidated);
      src.onScrollbackRequest = fetcher;

      src.onFrame(makeFrame({ sequence: 1, scrollback_total: 2 }));
      invalidated.mockClear();

      // First access misses → returns null and triggers a page fetch.
      expect(src.getScrollbackLine(0)).toBeNull();
      expect(fetcher).toHaveBeenCalledWith(0, 200);

      await flush();

      // Now served from cache (converted to renderer cells).
      expect(invalidated).toHaveBeenCalledOnce();
      expect(src.getScrollbackLine(0)?.[0].codepoint).toBe(0x41);
      expect(src.getScrollbackLine(1)?.[0].codepoint).toBe(0x42);

      // A cached, current-generation access does not refetch.
      fetcher.mockClear();
      src.getScrollbackLine(0);
      expect(fetcher).not.toHaveBeenCalled();
    });

    test("prefetchScrollback awaits a page whose fetch is already in flight", async () => {
      // Deferred fetch so we can interleave an in-flight requestScrollbackPage
      // (fired by getScrollbackLine) with an awaited prefetchScrollback on the
      // SAME page. Prefetch must wait for residency, not resolve immediately on an
      // in-flight page (else the resident-only search scan misses matches on it).
      let resolveFetch!: (v: { rows: WireCell[][]; hyperlinks: [] }) => void;
      const fetcher = vi.fn(() => new Promise((r) => (resolveFetch = r)));
      src.onScrollbackRequest = fetcher as never;
      src.onFrame(makeFrame({ sequence: 1, scrollback_total: 1 }));

      expect(src.getScrollbackLine(0)).toBeNull();
      expect(fetcher).toHaveBeenCalledTimes(1);

      // prefetch coalesces onto the in-flight promise; it must stay pending.
      let prefetchDone = false;
      const prefetch = src.prefetchScrollback().then(() => (prefetchDone = true));
      await new Promise((r) => setTimeout(r, 0));
      expect(prefetchDone).toBe(false);
      expect(src.peekScrollbackLine(0)).toBeNull();

      // Resolve the single fetch → prefetch completes and the page is resident.
      resolveFetch({ rows: [[makeCell({ codepoint: 0x5a })]], hyperlinks: [] });
      await prefetch;
      expect(prefetchDone).toBe(true);
      expect(fetcher).toHaveBeenCalledTimes(1); // coalesced, not fetched twice
      expect(src.peekScrollbackLine(0)?.[0].codepoint).toBe(0x5a);
    });

    test("rejects malformed pages atomically and backs off render-triggered retries", async () => {
      let now = 1_000;
      const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const errors: Array<{ code: string; path: string }> = [];
      const fetcher = vi.fn().mockResolvedValue({
        rows: [[makeCell({ codepoint: 0x41 })], [null]],
        hyperlinks: [],
      });
      src.onScrollbackRequest = fetcher as never;
      src.onProtocolError = (error) => errors.push(error);
      src.onFrame(makeFrame({ sequence: 1, scrollback_total: 2 }));

      expect(src.getScrollbackLine(0)).toBeNull();
      await flush();
      // The valid first row was not committed before the nested failure.
      expect(src.peekScrollbackLine(0)).toBeNull();
      expect(errors.map(({ code, path }) => ({ code, path }))).toEqual([
        { code: "invalid_shape", path: "scrollback.rows[1][0]" },
      ]);

      // A paint-loop read during the retry window does not issue another request.
      src.getScrollbackLine(0);
      expect(fetcher).toHaveBeenCalledOnce();
      now += TERMINAL_RESOURCE_LIMITS.scrollbackRetryBaseMs;
      src.getScrollbackLine(0);
      expect(fetcher).toHaveBeenCalledTimes(2);
      await flush();

      nowSpy.mockRestore();
      errorSpy.mockRestore();
    });

    test("contains provider exceptions without logging their content", async () => {
      const secret = "terminal-controlled-provider-error";
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const errors: Array<{ code: string; path: string }> = [];
      src.onScrollbackRequest = vi.fn().mockRejectedValue(new Error(secret));
      src.onProtocolError = (error) => errors.push(error);
      src.onFrame(makeFrame({ sequence: 1, scrollback_total: 1 }));

      src.getScrollbackLine(0);
      await flush();

      expect(errors.map(({ code, path }) => ({ code, path }))).toEqual([
        { code: "invalid_value", path: "scrollback" },
      ]);
      expect(errorSpy.mock.calls.flat().join(" ")).not.toContain(secret);
      errorSpy.mockRestore();
    });

    test("caps concurrent page requests", async () => {
      const resolutions: Array<(value: { rows: WireCell[][]; hyperlinks: [] }) => void> = [];
      const fetcher = vi.fn(
        () =>
          new Promise<{ rows: WireCell[][]; hyperlinks: [] }>((resolve) => {
            resolutions.push(resolve);
          }),
      );
      src.onScrollbackRequest = fetcher;
      const pages = TERMINAL_RESOURCE_LIMITS.maxConcurrentScrollbackRequests + 1;
      src.onFrame(
        makeFrame({
          sequence: 1,
          scrollback_total: pages * TERMINAL_RESOURCE_LIMITS.maxScrollbackPageRows,
        }),
      );

      for (let page = 0; page < pages; page++) {
        src.getScrollbackLine(page * TERMINAL_RESOURCE_LIMITS.maxScrollbackPageRows);
      }
      expect(fetcher).toHaveBeenCalledTimes(
        TERMINAL_RESOURCE_LIMITS.maxConcurrentScrollbackRequests,
      );

      for (const resolve of resolutions) {
        resolve({
          rows: Array.from({ length: TERMINAL_RESOURCE_LIMITS.maxScrollbackPageRows }, () => [
            makeCell(),
          ]),
          hyperlinks: [],
        });
      }
      await flush();
      src.getScrollbackLine(
        TERMINAL_RESOURCE_LIMITS.maxConcurrentScrollbackRequests *
          TERMINAL_RESOURCE_LIMITS.maxScrollbackPageRows,
      );
      expect(fetcher).toHaveBeenCalledTimes(pages);
      resolutions.at(-1)!({
        rows: Array.from({ length: TERMINAL_RESOURCE_LIMITS.maxScrollbackPageRows }, () => [
          makeCell(),
        ]),
        hyperlinks: [],
      });
      await flush();
    });

    test("evicts the least-recently-used page at the resident page cap", async () => {
      const pageRows = TERMINAL_RESOURCE_LIMITS.maxScrollbackPageRows;
      const pageCount = TERMINAL_RESOURCE_LIMITS.maxScrollbackCachePages + 1;
      const evictions = vi.fn();
      src.onResourceEviction = evictions;
      src.onScrollbackRequest = vi.fn(async (offset) => ({
        rows: Array.from({ length: pageRows }, () => [
          makeCell({ codepoint: 0x41 + ((offset / pageRows) % 26) }),
        ]),
        hyperlinks: [],
      }));
      src.onFrame(makeFrame({ sequence: 1, scrollback_total: pageCount * pageRows }));

      for (let page = 0; page < pageCount - 1; page++) {
        src.getScrollbackLine(page * pageRows);
        // eslint-disable-next-line no-await-in-loop
        await flush();
      }
      // Refresh page 0; page 1 is now the LRU entry.
      expect(src.peekScrollbackLine(0)).not.toBeNull();
      src.getScrollbackLine((pageCount - 1) * pageRows);
      await flush();

      expect(src.peekScrollbackLine(0)).not.toBeNull();
      expect(src.peekScrollbackLine(pageRows)).toBeNull();
      expect(src.peekScrollbackLine((pageCount - 1) * pageRows)).not.toBeNull();
      expect(evictions).toHaveBeenCalledWith({
        resource: "scrollback-page",
        reason: "resident-budget",
        total: 1,
      });
      expect(src.getDiagnostics()).toMatchObject({
        scrollbackPageEvictionCount: 1,
        residentScrollbackPageCount: TERMINAL_RESOURCE_LIMITS.maxScrollbackCachePages,
      });
    });

    test("prefetches the newest bounded window when the full ring cannot fit", async () => {
      const fetcher = vi.fn().mockResolvedValue({
        rows: Array.from({ length: TERMINAL_RESOURCE_LIMITS.maxScrollbackPageRows }, () => [
          makeCell(),
        ]),
        hyperlinks: [],
      });
      src.onScrollbackRequest = fetcher;
      src.onFrame(
        makeFrame({
          sequence: 1,
          scrollback_total:
            (TERMINAL_RESOURCE_LIMITS.maxScrollbackCachePages + 1) *
            TERMINAL_RESOURCE_LIMITS.maxScrollbackPageRows,
        }),
      );

      await src.prefetchScrollback();

      expect(fetcher).toHaveBeenCalledTimes(TERMINAL_RESOURCE_LIMITS.maxScrollbackCachePages);
      expect(fetcher).toHaveBeenNthCalledWith(
        1,
        TERMINAL_RESOURCE_LIMITS.maxScrollbackPageRows,
        TERMINAL_RESOURCE_LIMITS.maxScrollbackPageRows,
      );
      expect(fetcher).toHaveBeenLastCalledWith(
        TERMINAL_RESOURCE_LIMITS.maxScrollbackCachePages *
          TERMINAL_RESOURCE_LIMITS.maxScrollbackPageRows,
        TERMINAL_RESOURCE_LIMITS.maxScrollbackPageRows,
      );
      expect(src.peekScrollbackLine(0)).toBeNull();
      expect(src.peekScrollbackLine(TERMINAL_RESOURCE_LIMITS.maxScrollbackPageRows)).not.toBeNull();
      expect(src.getDiagnostics()).toMatchObject({
        resourceRejectionCount: 0,
        residentScrollbackPageCount: TERMINAL_RESOURCE_LIMITS.maxScrollbackCachePages,
      });
    });

    test("out-of-range offsets never fetch", () => {
      const fetcher = vi.fn().mockResolvedValue({ rows: [], hyperlinks: [] });
      src.onScrollbackRequest = fetcher;
      src.onFrame(makeFrame({ sequence: 1, scrollback_total: 3 }));
      expect(src.getScrollbackLine(3)).toBeNull();
      expect(src.getScrollbackLine(-1)).toBeNull();
      expect(fetcher).not.toHaveBeenCalled();
    });

    test("getScrollbackHyperlinkUri resolves from a fetched page", async () => {
      // The URI is carried by the scrollback window's own table, not the live
      // frame — scrollback ids are window-local.
      src.onScrollbackRequest = vi.fn().mockResolvedValue({
        rows: [[makeCell({ hyperlink_id: 3 })]],
        hyperlinks: [{ id: 3, uri: "https://scrollback.example" }],
      });
      src.onFrame(makeFrame({ sequence: 1, scrollback_total: 1 }));

      expect(src.getScrollbackLine(0)).toBeNull(); // triggers fetch
      await flush();

      expect(src.getScrollbackHyperlinkUri(0, 0)).toBe("https://scrollback.example");
    });

    test("resolves scrollback grapheme clusters from the fetched window table", async () => {
      const cluster = String.fromCodePoint(0x1f44d, 0x1f3fd);
      src.onScrollbackRequest = vi.fn().mockResolvedValue({
        rows: [[makeCell({ codepoint: 0x1f44d, grapheme_idx: 1 })]],
        hyperlinks: [],
        graphemes: ["", cluster],
      });
      src.onFrame(makeFrame({ sequence: 1, scrollback_total: 1 }));

      expect(src.getScrollbackLine(0)).toBeNull(); // triggers fetch
      await flush();

      // Cluster resolves, and the cached cell flags extra codepoints.
      expect(src.getScrollbackGraphemeString(0, 0)).toBe(cluster);
      expect(src.getScrollbackLine(0)?.[0].grapheme_len).toBe(1);
      expect(src.getScrollbackGraphemeString(0, 99)).toBe("");
    });

    test("getHyperlinkUri dispatches an absolute scrollback row to the page table", async () => {
      // Scrollback ids are window-local: the URI lives in the fetched page's
      // own hyperlink table, not the live frame's hyperlinks map.
      src.onScrollbackRequest = vi.fn().mockResolvedValue({
        rows: [[makeCell({ hyperlink_id: 9 })]],
        hyperlinks: [{ id: 9, uri: "https://history.example" }],
      });
      src.onFrame(
        makeFrame({
          sequence: 1,
          full_redraw: true,
          // 1 live row whose only cell ALSO uses id 9 but is NOT in the live map.
          rows: [{ cells: [makeCell({ hyperlink_id: 9 })], wrapped: false }],
          hyperlinks: [],
          scrollback_total: 1,
        }),
      );

      // Prime the scrollback page fetch (offset 0 = oldest history line).
      expect(src.getScrollbackLine(0)).toBeNull();
      await flush();

      // Absolute row 0 < scrollbackLength(1) => resolves via the page table.
      expect(src.getHyperlinkUri(0, 0)).toBe("https://history.example");
      // Absolute row 1 == scrollbackLength => live screen; id 9 not in live map.
      expect(src.getHyperlinkUri(1, 0)).toBeNull();
    });

    test("full_redraw with stable scrollback_revision keeps cached pages", async () => {
      const fetcher = vi
        .fn()
        .mockResolvedValue({ rows: [[makeCell({ codepoint: 0x41 })]], hyperlinks: [] });
      src.onScrollbackRequest = fetcher;

      src.onFrame(makeFrame({ sequence: 1, scrollback_total: 1, scrollback_revision: 1 }));
      src.getScrollbackLine(0);
      await flush();
      expect(src.getScrollbackLine(0)?.[0].codepoint).toBe(0x41);

      // Resize/attach/resync full redraws replace only the viewport. History
      // pages remain valid when the producer says the scrollback offsets did not
      // move.
      fetcher.mockClear();
      src.onFrame(
        makeFrame({
          sequence: 2,
          full_redraw: true,
          rows: [],
          scrollback_total: 1,
          scrollback_revision: 1,
        }),
      );
      src.getScrollbackLine(0);
      expect(fetcher).not.toHaveBeenCalled();
    });

    test("a full redraw without scrollback_revision invalidates cached pages", async () => {
      const fetcher = vi
        .fn()
        .mockResolvedValue({ rows: [[makeCell({ codepoint: 0x41 })]], hyperlinks: [] });
      src.onScrollbackRequest = fetcher;

      src.onFrame(makeFrame({ sequence: 1, scrollback_total: 1 }));
      src.getScrollbackLine(0);
      await flush();

      fetcher.mockClear();
      src.onFrame(makeFrame({ sequence: 2, full_redraw: true, rows: [], scrollback_total: 1 }));
      src.getScrollbackLine(0);
      expect(fetcher).toHaveBeenCalledWith(0, 200);
    });

    test("scrollback_revision invalidates capped-ring pages even when total is steady", async () => {
      const fetcher = vi
        .fn()
        .mockResolvedValueOnce({
          rows: Array.from({ length: 10 }, () => [makeCell({ codepoint: 0x41 })]),
          hyperlinks: [],
        })
        .mockResolvedValueOnce({
          rows: Array.from({ length: 10 }, () => [makeCell({ codepoint: 0x42 })]),
          hyperlinks: [],
        });
      src.onScrollbackRequest = fetcher;

      src.onFrame(makeFrame({ sequence: 1, scrollback_total: 10, scrollback_revision: 1 }));
      expect(src.getScrollbackLine(0)).toBeNull();
      await flush();
      expect(src.getScrollbackLine(0)?.[0].codepoint).toBe(0x41);

      // At scrollback cap, a new history line evicts the oldest line while the
      // total remains unchanged. The producer revision is the precise invalidation
      // signal; dirty rows alone are not reliable because TUIs redraw in place.
      fetcher.mockClear();
      src.onFrame(makeFrame({ sequence: 2, scrollback_total: 10, scrollback_revision: 2 }));

      // Never expose a row under a revision it was not fetched from.
      expect(src.getScrollbackLine(0)).toBeNull();
      expect(fetcher).toHaveBeenCalledWith(0, 200);

      await flush();
      expect(src.getScrollbackLine(0)?.[0].codepoint).toBe(0x42);
    });

    test("scrollback_revision invalidates cached offsets while total grows", async () => {
      const fetcher = vi
        .fn()
        .mockResolvedValueOnce({
          rows: Array.from({ length: 10 }, () => [makeCell({ codepoint: 0x41 })]),
          hyperlinks: [],
        })
        .mockResolvedValueOnce({
          rows: Array.from({ length: 11 }, () => [makeCell({ codepoint: 0x42 })]),
          hyperlinks: [],
        });
      src.onScrollbackRequest = fetcher;

      src.onFrame(makeFrame({ sequence: 1, scrollback_total: 10, scrollback_revision: 1 }));
      expect(src.getScrollbackLine(0)).toBeNull();
      await flush();
      expect(src.getScrollbackLine(0)?.[0].codepoint).toBe(0x41);

      fetcher.mockClear();
      src.onFrame(makeFrame({ sequence: 2, scrollback_total: 11, scrollback_revision: 2 }));
      expect(src.getScrollbackLine(0)).toBeNull();
      expect(fetcher).toHaveBeenCalledWith(0, 200);
      await flush();
      expect(src.getScrollbackLine(0)?.[0].codepoint).toBe(0x42);
    });

    test("isScrollbackRowWrapped reflects per-row wrapped flags from the fetched page", async () => {
      src.onScrollbackRequest = vi.fn().mockResolvedValue({
        rows: [[makeCell()], [makeCell()]],
        hyperlinks: [],
        wrapped: [true, false],
      });
      src.onFrame(makeFrame({ sequence: 1, scrollback_total: 2 }));

      expect(src.getScrollbackLine(0)).toBeNull(); // triggers fetch
      await flush();

      expect(src.isScrollbackRowWrapped(0)).toBe(true);
      expect(src.isScrollbackRowWrapped(1)).toBe(false);
      // Unfetched / out-of-range offsets default to not-wrapped.
      expect(src.isScrollbackRowWrapped(99)).toBe(false);
    });

    test("no fetch and null line when onScrollbackRequest is unset", () => {
      src.onFrame(makeFrame({ sequence: 1, scrollback_total: 2 }));
      expect(src.getScrollbackLine(0)).toBeNull();
    });
  });

  describe("theme palette", () => {
    test("setTheme ansi overrides palette indices 0-15 for SGR colors", () => {
      // Palette index 1 = ANSI red. Override it to a theme-specific red.
      const ansi = Array.from({ length: 16 }, () => ({ r: 0, g: 0, b: 0 }));
      ansi[1] = { r: 200, g: 30, b: 40 };
      src.setTheme({ r: 255, g: 255, b: 255 }, { r: 0, g: 0, b: 0 }, ansi);

      src.onFrame(
        makeFrame({
          sequence: 1,
          full_redraw: true,
          rows: [{ cells: [makeCell({ codepoint: 0x41, fg: { Palette: 1 } })], wrapped: false }],
        }),
      );

      const cell = src.getLine(0)?.[0];
      expect([cell?.fg_r, cell?.fg_g, cell?.fg_b]).toEqual([200, 30, 40]);
    });

    test("palette indices >= 16 keep the standard xterm colors after setTheme", () => {
      src.setTheme(
        { r: 255, g: 255, b: 255 },
        { r: 0, g: 0, b: 0 },
        Array.from({ length: 16 }, () => ({ r: 1, g: 2, b: 3 })),
      );
      src.onFrame(
        makeFrame({
          sequence: 1,
          full_redraw: true,
          // Palette 196 is xterm bright red (255,0,0) — must be unaffected.
          rows: [{ cells: [makeCell({ codepoint: 0x41, fg: { Palette: 196 } })], wrapped: false }],
        }),
      );
      const cell = src.getLine(0)?.[0];
      expect([cell?.fg_r, cell?.fg_g, cell?.fg_b]).toEqual([255, 0, 0]);
    });
  });

  describe("underline style and color", () => {
    test("curly + Palette(196) ul decodes to ul_colored xterm-cube red with style bits intact", () => {
      const flags = CellFlags.UNDERLINE | (UlStyle.CURLY << UL_STYLE_SHIFT);
      src.onFrame(
        makeFrame({
          sequence: 1,
          full_redraw: true,
          rows: [{ cells: [makeCell({ flags, ul: { Palette: 196 } })], wrapped: false }],
        }),
      );

      const cell = src.getLine(0)![0];
      expect(cell.ul_colored).toBe(true);
      // Palette 196 is xterm bright red (255, 0, 0).
      expect([cell.ul_r, cell.ul_g, cell.ul_b]).toEqual([255, 0, 0]);
      // u16 flags pass through untouched: style value + UNDERLINE bit both survive.
      expect((cell.flags & UL_STYLE_MASK) >> UL_STYLE_SHIFT).toBe(UlStyle.CURLY);
      expect(cell.flags & CellFlags.UNDERLINE).not.toBe(0);
    });

    test("absent ul leaves ul_colored false (underline inherits fg at draw time)", () => {
      src.onFrame(
        makeFrame({
          sequence: 1,
          full_redraw: true,
          rows: [{ cells: [makeCell({ flags: CellFlags.UNDERLINE })], wrapped: false }],
        }),
      );
      expect(src.getLine(0)![0].ul_colored).toBe(false);
    });

    test('explicit "Default" ul behaves like absent (use fg)', () => {
      src.onFrame(
        makeFrame({
          sequence: 1,
          full_redraw: true,
          rows: [
            { cells: [makeCell({ flags: CellFlags.UNDERLINE, ul: "Default" })], wrapped: false },
          ],
        }),
      );
      expect(src.getLine(0)![0].ul_colored).toBe(false);
    });

    test("Rgb ul resolves directly", () => {
      src.onFrame(
        makeFrame({
          sequence: 1,
          full_redraw: true,
          rows: [
            {
              cells: [makeCell({ flags: CellFlags.UNDERLINE, ul: { Rgb: [12, 34, 56] } })],
              wrapped: false,
            },
          ],
        }),
      );
      const cell = src.getLine(0)![0];
      expect(cell.ul_colored).toBe(true);
      expect([cell.ul_r, cell.ul_g, cell.ul_b]).toEqual([12, 34, 56]);
    });

    test("Palette ul resolution goes through the override-aware palette path", () => {
      src.onFrame(
        makeFrame({
          sequence: 1,
          full_redraw: true,
          color_overrides: { palette: [[196, [7, 8, 9]]], fg: null, bg: null },
          rows: [
            {
              cells: [makeCell({ flags: CellFlags.UNDERLINE, ul: { Palette: 196 } })],
              wrapped: false,
            },
          ],
        }),
      );
      const cell = src.getLine(0)![0];
      expect(cell.ul_colored).toBe(true);
      expect([cell.ul_r, cell.ul_g, cell.ul_b]).toEqual([7, 8, 9]);
    });
  });

  describe("color overrides", () => {
    test("a frame's overrides apply BEFORE its rows are baked", () => {
      // Single frame carrying both the override and a row using the overridden
      // index — the row must resolve against the new table.
      src.onFrame(
        makeFrame({
          sequence: 1,
          full_redraw: true,
          color_overrides: { palette: [[1, [9, 19, 29]]], fg: null, bg: null },
          rows: [{ cells: [makeCell({ fg: { Palette: 1 } })], wrapped: false }],
        }),
      );
      const cell = src.getLine(0)![0];
      expect([cell.fg_r, cell.fg_g, cell.fg_b]).toEqual([9, 19, 29]);
    });

    test("absent color_overrides keeps the previous table for subsequent bakes", () => {
      src.onFrame(
        makeFrame({
          sequence: 1,
          full_redraw: true,
          color_overrides: { palette: [[1, [9, 19, 29]]], fg: null, bg: null },
          rows: [{ cells: [makeCell()], wrapped: false }],
        }),
      );
      // Next frame omits color_overrides — the table must persist.
      src.onFrame(
        makeFrame({
          sequence: 2,
          dirty_rows: [{ y: 0, cells: [makeCell({ fg: { Palette: 1 } })], wrapped: false }],
        }),
      );
      const cell = src.getLine(0)![0];
      expect([cell.fg_r, cell.fg_g, cell.fg_b]).toEqual([9, 19, 29]);
    });

    test("present color_overrides replaces the WHOLE table (no merge)", () => {
      src.onFrame(
        makeFrame({
          sequence: 1,
          full_redraw: true,
          color_overrides: { palette: [[1, [9, 19, 29]]], fg: null, bg: null },
          rows: [{ cells: [makeCell()], wrapped: false }],
        }),
      );
      // New table covers only index 2 — index 1 must revert to the theme/xterm
      // resolution (ANSI red 205,0,0 by default).
      src.onFrame(
        makeFrame({
          sequence: 2,
          full_redraw: true,
          color_overrides: { palette: [[2, [1, 2, 3]]], fg: null, bg: null },
          rows: [
            {
              cells: [makeCell({ fg: { Palette: 1 } }), makeCell({ fg: { Palette: 2 } })],
              wrapped: false,
            },
          ],
        }),
      );
      const line = src.getLine(0)!;
      expect([line[0].fg_r, line[0].fg_g, line[0].fg_b]).toEqual([205, 0, 0]);
      expect([line[1].fg_r, line[1].fg_g, line[1].fg_b]).toEqual([1, 2, 3]);
    });

    test("overrides.fg/bg take precedence over theme defaults for Default resolution", () => {
      src.setTheme({ r: 10, g: 20, b: 30 }, { r: 40, g: 50, b: 60 });
      src.onFrame(
        makeFrame({
          sequence: 1,
          full_redraw: true,
          color_overrides: { palette: [], fg: [101, 102, 103], bg: [104, 105, 106] },
          rows: [{ cells: [makeCell()], wrapped: false }],
        }),
      );
      const cell = src.getLine(0)![0];
      expect([cell.fg_r, cell.fg_g, cell.fg_b]).toEqual([101, 102, 103]);
      expect([cell.bg_r, cell.bg_g, cell.bg_b]).toEqual([104, 105, 106]);
    });

    test("null fg/bg in the override table falls back to the theme defaults", () => {
      src.setTheme({ r: 10, g: 20, b: 30 }, { r: 40, g: 50, b: 60 });
      // OSC 10 set, then OSC 110 reset → fg back to null while palette persists.
      src.onFrame(
        makeFrame({
          sequence: 1,
          full_redraw: true,
          color_overrides: { palette: [], fg: null, bg: [104, 105, 106] },
          rows: [{ cells: [makeCell()], wrapped: false }],
        }),
      );
      const cell = src.getLine(0)![0];
      expect([cell.fg_r, cell.fg_g, cell.fg_b]).toEqual([10, 20, 30]);
      expect([cell.bg_r, cell.bg_g, cell.bg_b]).toEqual([104, 105, 106]);
    });
  });

  describe("REVERSE_COLORS (DECSCNM)", () => {
    test("swaps Default fg/bg resolution; explicit per-cell colors unchanged", () => {
      src.setTheme({ r: 10, g: 20, b: 30 }, { r: 40, g: 50, b: 60 });
      // The producer sends a FULL frame when the bit toggles; modes must apply
      // before the same frame's rows are baked.
      src.onFrame(
        makeFrame({
          sequence: 1,
          full_redraw: true,
          modes: ModeBits.REVERSE_COLORS,
          rows: [
            {
              cells: [makeCell(), makeCell({ fg: { Rgb: [1, 2, 3] }, bg: { Rgb: [4, 5, 6] } })],
              wrapped: false,
            },
          ],
        }),
      );
      const line = src.getLine(0)!;
      expect([line[0].fg_r, line[0].fg_g, line[0].fg_b]).toEqual([40, 50, 60]);
      expect([line[0].bg_r, line[0].bg_g, line[0].bg_b]).toEqual([10, 20, 30]);
      expect([line[1].fg_r, line[1].fg_g, line[1].fg_b]).toEqual([1, 2, 3]);
      expect([line[1].bg_r, line[1].bg_g, line[1].bg_b]).toEqual([4, 5, 6]);
    });

    test("swaps the OVERRIDDEN defaults when OSC 10/11 overrides are active", () => {
      src.onFrame(
        makeFrame({
          sequence: 1,
          full_redraw: true,
          modes: ModeBits.REVERSE_COLORS,
          color_overrides: { palette: [], fg: [101, 102, 103], bg: [104, 105, 106] },
          rows: [{ cells: [makeCell()], wrapped: false }],
        }),
      );
      const cell = src.getLine(0)![0];
      expect([cell.fg_r, cell.fg_g, cell.fg_b]).toEqual([104, 105, 106]);
      expect([cell.bg_r, cell.bg_g, cell.bg_b]).toEqual([101, 102, 103]);
    });

    test("clearing the bit restores normal Default resolution (producer sends a full frame)", () => {
      src.setTheme({ r: 10, g: 20, b: 30 }, { r: 40, g: 50, b: 60 });
      src.onFrame(
        makeFrame({
          sequence: 1,
          full_redraw: true,
          modes: ModeBits.REVERSE_COLORS,
          rows: [{ cells: [makeCell()], wrapped: false }],
        }),
      );
      src.onFrame(
        makeFrame({
          sequence: 2,
          full_redraw: true,
          modes: 0,
          rows: [{ cells: [makeCell()], wrapped: false }],
        }),
      );
      const cell = src.getLine(0)![0];
      expect([cell.fg_r, cell.fg_g, cell.fg_b]).toEqual([10, 20, 30]);
      expect([cell.bg_r, cell.bg_g, cell.bg_b]).toEqual([40, 50, 60]);
    });
  });

  describe("edge cases", () => {
    test("getLine out of bounds returns null", () => {
      src.onFrame(makeFrame({ sequence: 1, full_redraw: true, rows: [] }));
      expect(src.getLine(0)).toBeNull();
      expect(src.getLine(-1)).toBeNull();
    });

    test("getScrollbackLine out of bounds returns null", () => {
      expect(src.getScrollbackLine(0)).toBeNull();
    });

    test("initial getDimensions is zero before any frame", () => {
      expect(src.getDimensions()).toEqual({ cols: 0, rows: 0 });
    });

    test("onScrollbackRequest hook is undefined by default", () => {
      expect(src.onScrollbackRequest).toBeUndefined();
    });
  });

  // Scrollback must keep populating while a continuously-redrawing app redraws in place.
  // An in-place redraw must not bump the scrollback generation. Each bump discards the
  // in-flight page fetches on resolve, so the cache never fills and getScrollbackLine()
  // keeps returning null. The renderer skips null lines, which leaves stale pixels.

  describe("in-place redraw starves scrollback fetch", () => {
    const flush = () => new Promise<void>((r) => setTimeout(r, 0));

    test("a steady-total dirty frame must NOT invalidate the scrollback cache", () => {
      expectConsoleError(/^\[FrameStateSource\] resource rejected/);
      const req = vi.fn().mockResolvedValue({ rows: [], hyperlinks: [] });
      src.onScrollbackRequest = req;

      src.onFrame(
        makeFrame({
          sequence: 1,
          full_redraw: true,
          rows: [{ cells: [makeCell()], wrapped: false }],
          scrollback_total: 10,
        }),
      );
      src.getScrollbackLine(0);
      src.onFrame(
        makeFrame({
          sequence: 2,
          full_redraw: false,
          dirty_rows: [{ y: 0, cells: [makeCell()], wrapped: false }],
          scrollback_total: 10,
        }),
      );

      // Nothing scrolled into history, so the cached page is still valid: a
      // current-generation cached offset must NOT trigger a refetch.
      req.mockClear();
      src.getScrollbackLine(0);
      expect(req).not.toHaveBeenCalled();
    });

    test("an in-flight fetch survives in-place redraws and populates the cache", async () => {
      // Controllable fetch so we can resolve it AFTER several redraw frames.
      let resolveFetch: ((v: { rows: unknown[]; hyperlinks: unknown[] }) => void) | null = null;
      const req = vi.fn(
        () =>
          new Promise<{ rows: unknown[]; hyperlinks: unknown[] }>((res) => {
            resolveFetch = res;
          }),
      );
      src.onScrollbackRequest = req as never;

      src.onFrame(
        makeFrame({
          sequence: 1,
          full_redraw: true,
          rows: [{ cells: [makeCell()], wrapped: false }],
          scrollback_total: 10,
        }),
      );

      // Scroll up → miss → fetch fires.
      expect(src.getScrollbackLine(0)).toBeNull();
      expect(req).toHaveBeenCalledTimes(1);

      // TUI redraws in place for several frames while the fetch is in flight.
      for (let s = 2; s < 8; s++) {
        src.onFrame(
          makeFrame({
            sequence: s,
            full_redraw: false,
            dirty_rows: [{ y: 0, cells: [makeCell()], wrapped: false }],
            scrollback_total: 10,
          }),
        );
      }

      resolveFetch!({
        rows: Array.from({ length: 10 }, () => [makeCell({ codepoint: 0x41 })]),
        hyperlinks: [],
      });
      await flush();

      // The scrollback line must be served from the cache once the fetch resolves.
      // Redraw frames must not discard the resolved fetch by advancing the generation.
      expect(src.getScrollbackLine(0)?.[0].codepoint).toBe(0x41);
    });
  });

  describe("malformed frames", () => {
    test("a frame with no payload is dropped, requests resync, applies nothing", () => {
      expectConsoleError(/^\[FrameStateSource\] frame rejected/);
      const resync = vi.fn();
      src.onResyncRequest = resync;
      expect(() => src.onFrame({ sequence: 1 } as unknown as FrameUpdate)).not.toThrow();
      expect(resync).toHaveBeenCalledOnce();
      expect(src.getLine(0)).toBeNull();
    });

    test("a frame with no cursor is dropped without throwing", () => {
      expectConsoleError(/^\[FrameStateSource\] frame rejected/);
      const resync = vi.fn();
      src.onResyncRequest = resync;
      const bad = {
        sequence: 1,
        payload: { Full: [] },
        hyperlinks: [],
        modes: 0,
      } as unknown as FrameUpdate;
      expect(() => src.onFrame(bad)).not.toThrow();
      expect(resync).toHaveBeenCalledOnce();
    });

    test("nested decode failure is reported before mutation and requests a resync", () => {
      const resync = vi.fn();
      const errors: Array<{ code: string; path: string }> = [];
      src.onResyncRequest = resync;
      src.onProtocolError = (error) => errors.push(error);
      src.onFrame(
        makeFrame({
          sequence: 1,
          full_redraw: true,
          rows: [{ cells: [makeCell({ codepoint: 0x41 })], wrapped: false }],
        }),
      );
      expect(src.getLine(0)?.map((c) => c.codepoint)).toEqual([0x41]);

      // A null cell is rejected by the complete decoder before applyFrame can
      // replace any part of the previous snapshot.
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      expect(() =>
        src.onFrame(
          makeFrame({
            sequence: 2,
            full_redraw: true,
            rows: [{ cells: [null as unknown as WireCell], wrapped: false }],
          }),
        ),
      ).not.toThrow();
      errSpy.mockRestore();

      expect(resync).toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
      warnSpy.mockRestore();
      expect(errors.map(({ code, path }) => ({ code, path }))).toEqual([
        { code: "invalid_shape", path: "frame.payload.Full[0].cells[0]" },
      ]);
      expect(src.getDiagnostics()).toMatchObject({
        frameRejectionCount: 1,
        resourceRejectionCount: 0,
        lastRejection: {
          kind: "frame",
          code: "invalid_shape",
          path: "frame.payload.Full[0].cells[0]",
        },
      });
      expect(src.getLine(0)?.map((c) => c.codepoint)).toEqual([0x41]);

      // A valid Full recovers normal operation.
      src.onFrame(
        makeFrame({
          sequence: 7,
          full_redraw: true,
          rows: [{ cells: [makeCell({ codepoint: 0x42 })], wrapped: false }],
        }),
      );
      expect(src.getLine(0)?.map((c) => c.codepoint)).toEqual([0x42]);
    });
  });

  describe("incremental bounds", () => {
    test("a dirty row past the grid requests resync instead of punching a hole", () => {
      expectConsoleError(/^\[FrameStateSource\] frame rejected/);
      src.onFrame(
        makeFrame({
          sequence: 1,
          full_redraw: true,
          rows: [
            { cells: [makeCell()], wrapped: false },
            { cells: [makeCell()], wrapped: false },
          ],
        }),
      );
      const resync = vi.fn();
      src.onResyncRequest = resync;

      src.onFrame(
        makeFrame({ sequence: 2, dirty_rows: [{ y: 5, cells: [makeCell()], wrapped: false }] }),
      );

      expect(resync).toHaveBeenCalledOnce();
      expect(src.getDimensions().rows).toBe(2); // no sparse growth
      expect(src.getLine(5)).toBeNull();
    });

    test("an Incremental first frame (empty grid) requests resync, applies nothing", () => {
      expectConsoleError(/^\[FrameStateSource\] frame rejected/);
      const resync = vi.fn();
      src.onResyncRequest = resync;
      // First frame ever is Incremental — active.length is 0, so y=0 is already
      // out of range and must recover via a full redraw, not write a hole.
      src.onFrame(
        makeFrame({ sequence: 1, dirty_rows: [{ y: 0, cells: [makeCell()], wrapped: false }] }),
      );
      expect(resync).toHaveBeenCalledOnce();
      expect(src.getLine(0)).toBeNull();
    });

    test("a Full frame recovers normal operation after a desync", () => {
      expectConsoleWarning(/^\[FrameStateSource\] sequence gap:/);
      src.onResyncRequest = vi.fn();
      src.onFrame(
        makeFrame({
          sequence: 1,
          full_redraw: true,
          rows: [{ cells: [makeCell({ codepoint: 0x41 })], wrapped: false }],
        }),
      );
      // Out-of-sequence incremental → desync (partial frames dropped).
      src.onFrame(
        makeFrame({
          sequence: 99,
          dirty_rows: [{ y: 0, cells: [makeCell({ codepoint: 0x5a })], wrapped: false }],
        }),
      );
      expect(src.getLine(0)?.map((c) => c.codepoint)).toEqual([0x41]);

      // Recovery must be newer than the highest frame observed for the stream.
      src.onFrame(
        makeFrame({
          sequence: 100,
          full_redraw: true,
          rows: [{ cells: [makeCell({ codepoint: 0x42 })], wrapped: false }],
        }),
      );
      expect(src.getLine(0)?.map((c) => c.codepoint)).toEqual([0x42]);
    });
  });

  describe("render invalidation", () => {
    test("notifies for applied frames and synchronous source-side visual changes", () => {
      const invalidated = vi.fn();
      const subscription = src.onRenderInvalidated(invalidated);

      src.onFrame(
        makeFrame({
          sequence: 1,
          full_redraw: true,
          rows: [{ cells: [makeCell()], wrapped: false }],
        }),
      );
      src.setTheme({ r: 10, g: 20, b: 30 }, { r: 40, g: 50, b: 60 });
      src.resize(2, 2);
      expect(invalidated).toHaveBeenCalledTimes(3);

      subscription.dispose();
      src.onFrame(
        makeFrame({
          sequence: 2,
          full_redraw: true,
          rows: [{ cells: [makeCell({ codepoint: 0x42 })], wrapped: false }],
        }),
      );
      expect(invalidated).toHaveBeenCalledTimes(3);
    });
  });

  describe("dispose", () => {
    test("clears frame-applied and render-invalidation listeners and is idempotent", () => {
      const applied = vi.fn();
      const invalidated = vi.fn();
      src.onFrameApplied(applied);
      src.onRenderInvalidated(invalidated);
      src.dispose();

      // A stray late frame after teardown must not notify cleared listeners.
      src.onFrame(
        makeFrame({
          sequence: 1,
          full_redraw: true,
          rows: [{ cells: [makeCell()], wrapped: false }],
        }),
      );
      expect(applied).not.toHaveBeenCalled();
      expect(invalidated).not.toHaveBeenCalled();
      expect(() => src.dispose()).not.toThrow();
    });

    test("an in-flight scrollback fetch cannot repopulate caches after dispose", async () => {
      let resolveFetch!: (value: { rows: ReturnType<typeof makeCell>[][]; hyperlinks: [] }) => void;
      src.onScrollbackRequest = () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        });
      src.onFrame(makeFrame({ sequence: 1, scrollback_total: 1, scrollback_revision: 1 }));
      expect(src.getScrollbackLine(0)).toBeNull();

      src.dispose();
      resolveFetch({ rows: [[makeCell({ codepoint: 0x41 })]], hyperlinks: [] });
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      expect(
        (src as unknown as { scrollbackCache: Map<number, unknown> }).scrollbackCache.size,
      ).toBe(0);
      expect(src.getScrollbackLength()).toBe(0);
    });

    test("a throwing frame listener cannot desynchronize state or starve later listeners", () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const later = vi.fn();
      src.onFrameApplied(() => {
        throw new Error("embedder failure");
      });
      src.onFrameApplied(later);

      src.onFrame(
        makeFrame({
          sequence: 1,
          full_redraw: true,
          rows: [{ cells: [makeCell({ codepoint: 0x41 })], wrapped: false }],
        }),
      );
      src.onFrame(
        makeFrame({
          sequence: 2,
          dirty_rows: [{ y: 0, cells: [makeCell({ codepoint: 0x42 })], wrapped: false }],
        }),
      );

      expect(src.getLine(0)?.[0].codepoint).toBe(0x42);
      expect(later).toHaveBeenCalledTimes(2);
      expect(error).toHaveBeenCalledTimes(2);
      error.mockRestore();
    });
  });
});

describe("scroll-compressed snapshots", () => {
  function initial(): FrameUpdate {
    return makeFrame({
      session_id: "s",
      stream_epoch: "e",
      rows: [
        { cells: [makeCell({ codepoint: 65 })], wrapped: false },
        {
          cells: [makeCell({ codepoint: 66, grapheme_idx: 1, hyperlink_id: 7 })],
          wrapped: true,
          semantic: 1,
        },
        { cells: [makeCell({ codepoint: 67 })], wrapped: false, semantic: 2 },
      ],
      graphemes: ["", "B́"],
      hyperlinks: [{ id: 7, uri: "https://example.test" }],
      title: "old",
    });
  }
  function scroll(sequence = 2): FrameUpdate {
    return {
      ...makeFrame({
        session_id: "s",
        stream_epoch: "e",
        sequence,
        graphemes: ["", "D́"],
        hyperlinks: [{ id: 7, uri: "https://example.test" }],
      }),
      payload: {
        Scroll: {
          base_sequence: sequence - 1,
          offset: 1,
          rows: [{ y: 2, cells: [makeCell({ codepoint: 68, grapheme_idx: 1 })], wrapped: false }],
        },
      },
    };
  }
  test("composes renderer damage until the last painted baseline is acknowledged", () => {
    const source = new FrameStateSource();
    source.onFrame(initial());
    source.clearDirty();
    source.onFrame(scroll(2));
    source.onFrame({
      ...scroll(3),
      payload: { Incremental: [{ y: 0, cells: [makeCell({ codepoint: 88 })], wrapped: false }] },
    });
    source.onFrame(scroll(4));
    expect(source.getRenderScrollDamage()?.offset).toBe(2);
    expect([...source.getRenderScrollDamage()!.dirtyRows]).toEqual([1, 2]);
    expect(source.needsFullRedraw()).toBe(true);
    source.clearDirty();
    expect(source.getRenderScrollDamage()).toBeNull();
    source.dispose();
  });

  test("requires a painted baseline and discards reuse when all rows move out", () => {
    const source = new FrameStateSource();
    source.onFrame(initial());
    source.onFrame(scroll(2));
    expect(source.getRenderScrollDamage()).toBeNull();
    source.clearDirty();
    source.onFrame(scroll(3));
    source.onFrame(scroll(4));
    source.onFrame(scroll(5));
    expect(source.getRenderScrollDamage()).toBeNull();
    expect(source.needsFullRedraw()).toBe(true);
    source.dispose();
  });

  test("Full snapshots and subscription replacement invalidate renderer scroll damage", () => {
    const source = new FrameStateSource();
    source.onFrame(initial());
    source.clearDirty();
    source.onFrame(scroll(2));
    expect(source.getRenderScrollDamage()).not.toBeNull();
    source.onFrame({ ...initial(), sequence: 3 });
    expect(source.getRenderScrollDamage()).toBeNull();
    source.clearDirty();
    source.onFrame(scroll(4));
    source.beginFrameStream();
    expect(source.getRenderScrollDamage()).toBeNull();
    source.dispose();
  });

  test("reuses resolved rows, moves wrap and semantics, and invalidates every moved row", () => {
    const source = new FrameStateSource();
    source.onFrame(initial());
    const oldRow = source.getLine(1);
    source.clearDirty();
    const applied = vi.fn();
    source.onFrameApplied(applied);
    source.onFrame(scroll());
    expect(source.getLine(0)).toBe(oldRow);
    expect(source.getGraphemeString(0, 0)).toBe("B́");
    expect(source.getGraphemeString(2, 0)).toBe("D́");
    expect(source.isRowWrapped(0)).toBe(true);
    expect(source.getRowSemantic(0)).toBe(1);
    expect(source.getRowSemantic(1)).toBe(2);
    expect(source.getRowSemantic(2)).toBe(0);
    expect(source.getHyperlinkUriById(7)).toBe("https://example.test");
    expect(source.getTitle()).toBe("");
    expect(source.needsFullRedraw()).toBe(true);
    expect(applied).toHaveBeenLastCalledWith({ full: false, dirtyRows: [0, 1, 2] });
    source.dispose();
  });
  test("v2 retains rows across producer gaps when the applied baseline matches", () => {
    const source = new FrameStateSource();
    source.onFrame(initial());
    const retained = source.getLine(1);
    const resync = vi.fn();
    source.onResyncRequest = resync;
    const delta = scroll(8);
    if ("Scroll" in delta.payload) delta.payload.Scroll.base_sequence = 1;
    source.onFrame(delta);
    expect(resync).not.toHaveBeenCalled();
    expect(source.getLine(0)).toBe(retained);
    expect(source.getGraphemeString(0, 0)).toBe("B́");
    expect(source.getGraphemeString(2, 0)).toBe("D́");
    expect(source.isRowWrapped(0)).toBe(true);
    expect(source.getRowSemantic(0)).toBe(1);
    expect(source.getHyperlinkUriById(7)).toBe("https://example.test");
    source.onFrame({ ...scroll(9), payload: { Incremental: [] } });
    expect(resync).not.toHaveBeenCalled();
    expect(source.getDiagnostics().sequence).toBe(9);
    source.onFrame(scroll(10));
    expect(resync).not.toHaveBeenCalled();
    expect(source.getLine(0)?.[0].codepoint).toBe(67);
    // An already-applied baseline cannot be replayed after later updates.
    source.onFrame(delta);
    expect(source.getLine(0)?.[0].codepoint).toBe(67);
    source.dispose();
  });

  test("v2 cannot bypass an attach or a previously rejected incremental", () => {
    for (const attach of [false, true]) {
      const source = new FrameStateSource();
      source.onFrame(initial());
      if (attach) source.beginFrameStream();
      else {
        expectConsoleWarning(/sequence gap/);
        source.onFrame({ ...initial(), sequence: 3, payload: { Incremental: [] } });
      }
      const retained = source.getLine(0);
      const delta = scroll(8);
      if ("Scroll" in delta.payload) delta.payload.Scroll.base_sequence = 1;
      if (attach) expectConsoleWarning(/sequence gap/);
      source.onFrame(delta);
      expect(source.getLine(0)).toBe(retained);
      expect(source.getDiagnostics().sequence).toBe(attach ? 0 : 1);
      source.onFrame({ ...initial(), sequence: 9 });
      expect(source.getDiagnostics().sequence).toBe(9);
      expect(source.getDiagnostics().awaitingFullFrame).toBe(false);
      source.dispose();
    }
  });

  test("rejects a missing exposed row atomically", () => {
    const source = new FrameStateSource();
    source.onFrame(initial());
    const oldRow = source.getLine(0);
    const resync = vi.fn();
    source.onResyncRequest = resync;
    const invalid = scroll();
    if ("Scroll" in invalid.payload) invalid.payload.Scroll.rows = [];
    expectConsoleError(/frame rejected/);
    source.onFrame(invalid);
    expect(source.getLine(0)).toBe(oldRow);
    expect(resync).toHaveBeenCalledOnce();
    source.dispose();
  });
  test("a scroll cannot recover a gap or establish a subscription baseline", () => {
    for (const attach of [false, true]) {
      const source = new FrameStateSource();
      source.onFrame(initial());
      if (attach) source.beginFrameStream();
      const oldRow = source.getLine(0);
      const resync = vi.fn();
      source.onResyncRequest = resync;
      expectConsoleWarning(/sequence gap/);
      source.onFrame(scroll(3));
      expect(source.getLine(0)).toBe(oldRow);
      expect(resync).toHaveBeenCalledOnce();
      source.onFrame({ ...initial(), sequence: 4 });
      expect(source.getDiagnostics().awaitingFullFrame).toBe(false);
      source.dispose();
    }
  });
});

test("scroll snapshots cannot reuse cells across a palette change", () => {
  const source = new FrameStateSource();
  source.onFrame(
    makeFrame({
      rows: [
        { cells: [makeCell()], wrapped: false },
        { cells: [makeCell()], wrapped: false },
      ],
    }),
  );
  const before = source.getLine(0);
  const resync = vi.fn();
  source.onResyncRequest = resync;
  expectConsoleError(/frame rejected/);
  source.onFrame({
    ...makeFrame({ sequence: 2, color_overrides: { fg: [1, 2, 3], bg: null, palette: [] } }),
    payload: {
      Scroll: {
        base_sequence: 1,
        offset: 1,
        rows: [{ y: 1, cells: [makeCell()], wrapped: false }],
      },
    },
  });
  expect(source.getLine(0)).toBe(before);
  expect(resync).toHaveBeenCalledOnce();
  source.dispose();
});

test("a link on a row that scrolls up keeps its target", () => {
  const source = new FrameStateSource();
  source.onFrame({
    ...makeFrame({
      rows: [
        { cells: [makeCell()], wrapped: false },
        { cells: [makeCell({ hyperlink_id: 1 })], wrapped: false },
      ],
    }),
    hyperlinks: [{ id: 1, uri: "https://example.com" }],
  });
  source.onFrame({
    ...makeFrame({ sequence: 2 }),
    payload: {
      Scroll: {
        base_sequence: 1,
        offset: 1,
        rows: [{ y: 1, cells: [makeCell()], wrapped: false }],
      },
    },
  });
  expect(source.getLine(0)?.[0].hyperlink_id).toBe(1);
  expect(source.getHyperlinkUri(0, 0)).toBe("https://example.com");
  source.dispose();
});

test("links of rows that scrolled away do not pile up", () => {
  const source = new FrameStateSource();
  const row = { cells: [makeCell()], wrapped: false };
  source.onFrame(makeFrame({ rows: [row, row] }));
  for (let id = 1; id <= 1000; id++) {
    source.onFrame({
      ...makeFrame({ sequence: id + 1 }),
      hyperlinks: [{ id, uri: `https://example.com/${id}` }],
      payload: {
        Scroll: {
          base_sequence: id,
          offset: 1,
          rows: [{ y: 1, cells: [makeCell({ hyperlink_id: id })], wrapped: false }],
        },
      },
    });
  }
  expect(source.getHyperlinkUri(0, 0)).toBe("https://example.com/999");
  expect(source.getHyperlinkUri(1, 0)).toBe("https://example.com/1000");
  expect(source["hyperlinks"].size).toBeLessThanOrEqual(256);
  source.dispose();
});

describe("lost frames, color changes and long streams", () => {
  test("invalidates cached scrollback when color_overrides or REVERSE_COLORS change", async () => {
    const source = new FrameStateSource();
    let requests = 0;
    source.onScrollbackRequest = async () => {
      requests++;
      return {
        rows: [[makeCell({ codepoint: 65, fg: "Default", bg: "Default" })]],
        hyperlinks: [],
        totalRows: 1,
        offset: 0,
      };
    };

    source.onFrame(
      makeFrame({
        sequence: 1,
        scrollback_total: 1,
        rows: [{ cells: [makeCell({ codepoint: 66 })], wrapped: false }],
      }),
    );
    await source.prefetchScrollback();
    expect(requests).toBe(1);
    const beforeLine = source.peekScrollbackLine(0);
    expect(beforeLine).not.toBeNull();

    // OSC 11 single-channel background override should invalidate cached scrollback
    // so pages re-resolve against the updated default background.
    source.onFrame(
      makeFrame({
        sequence: 2,
        scrollback_total: 1,
        color_overrides: { fg: null, bg: [10, 20, 30], palette: [] },
        rows: [{ cells: [makeCell({ codepoint: 66 })], wrapped: false }],
      }),
    );
    expect(source.peekScrollbackLine(0)).toBeNull();
    await source.prefetchScrollback();
    expect(requests).toBe(2);
    const afterBg = source.peekScrollbackLine(0)!;
    expect([afterBg[0].bg_r, afterBg[0].bg_g, afterBg[0].bg_b]).toEqual([10, 20, 30]);

    // DECSCNM (REVERSE_COLORS) flip should also invalidate cached scrollback.
    source.onFrame(
      makeFrame({
        sequence: 3,
        scrollback_total: 1,
        modes: ModeBits.REVERSE_COLORS,
        color_overrides: { fg: null, bg: [10, 20, 30], palette: [] },
        rows: [{ cells: [makeCell({ codepoint: 66 })], wrapped: false }],
      }),
    );
    expect(source.peekScrollbackLine(0)).toBeNull();
    await source.prefetchScrollback();
    expect(requests).toBe(3);
    const afterReverse = source.peekScrollbackLine(0)!;
    expect([afterReverse[0].fg_r, afterReverse[0].fg_g, afterReverse[0].fg_b]).toEqual([
      10, 20, 30,
    ]);
    source.dispose();
  });

  test("second sequence gap within throttle window still requests resync after Full recovery", () => {
    vi.useFakeTimers();
    try {
      const source = new FrameStateSource();
      const resync = vi.fn();
      source.onResyncRequest = resync;

      source.onFrame(makeFrame({ sequence: 1 }));
      // First gap -> immediate resync request #1.
      expectConsoleWarning(/sequence gap/);
      source.onFrame({ ...makeFrame({ sequence: 3 }), payload: { Incremental: [] } });
      expect(resync).toHaveBeenCalledTimes(1);

      // Recover with Full within 100ms (well inside 500ms throttle window).
      vi.advanceTimersByTime(100);
      source.onFrame(makeFrame({ sequence: 4 }));

      // Second gap immediately after recovery -> must request resync #2 rather than
      // stalling indefinitely when no more frames arrive.
      vi.advanceTimersByTime(50);
      source.onFrame({ ...makeFrame({ sequence: 6 }), payload: { Incremental: [] } });
      vi.advanceTimersByTime(600);
      expect(resync).toHaveBeenCalledTimes(2);
      source.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  test("rejected decode frame still advances observed sequence watermark", () => {
    const source = new FrameStateSource();
    source.onFrame(
      makeFrame({
        session_id: "s1",
        stream_epoch: "e1",
        sequence: 5,
        rows: [{ cells: [makeCell({ codepoint: 65 })], wrapped: false }],
      }),
    );
    // Frame 10 has a malformed payload so decodeFrameUpdate rejects it.
    expectConsoleError(/frame rejected/);
    source.onFrame({
      ...makeFrame({
        session_id: "s1",
        stream_epoch: "e1",
        sequence: 10,
      }),
      payload: { Scroll: { base_sequence: 5, offset: 1, rows: [] } },
    });
    // A delayed older Full (seq 7 < rejected seq 10) must NOT be accepted.
    source.onFrame(
      makeFrame({
        session_id: "s1",
        stream_epoch: "e1",
        sequence: 7,
        rows: [{ cells: [makeCell({ codepoint: 90 })], wrapped: false }],
      }),
    );
    expect(source.getDiagnostics().sequence).toBe(5);
    expect(source.getLine(0)?.[0].codepoint).toBe(65);
    source.dispose();
  });

  test("prunes unreferenced hyperlinks across long incremental streams", () => {
    const source = new FrameStateSource();
    source.onFrame(
      makeFrame({
        sequence: 1,
        rows: [{ cells: [makeCell({ codepoint: 65, hyperlink_id: 0 })], wrapped: false }],
      }),
    );
    for (let i = 1; i <= 400; i++) {
      source.onFrame({
        ...makeFrame({
          sequence: i + 1,
          hyperlinks: [{ id: i, uri: `https://example.com/${i}` }],
        }),
        payload: {
          Incremental: [
            {
              y: 0,
              cells: [makeCell({ codepoint: 65, hyperlink_id: i })],
              wrapped: false,
            },
          ],
        },
      });
    }
    // Latest link must still resolve; dead overwritten links must be pruned.
    expect(source.getHyperlinkUriById(400)).toBe("https://example.com/400");
    expect(source.getHyperlinkUriById(1)).toBeNull();
    source.dispose();
  });

  test("rebakes palette-indexed cells on incremental palette overrides and theme swaps", () => {
    const source = new FrameStateSource(2, 1);
    source.onFrame(
      makeFrame({
        sequence: 1,
        full_redraw: true,
        rows: [
          {
            cells: [
              makeCell({
                codepoint: 65,
                fg: { Palette: 1 },
                bg: { Palette: 2 },
                ul: { Palette: 3 },
              }),
              makeCell({ codepoint: 66 }),
            ],
            wrapped: false,
          },
        ],
      }),
    );

    // Incremental frame updates palette overrides without rewriting row 0.
    source.onFrame(
      makeFrame({
        sequence: 2,
        full_redraw: false,
        dirty_rows: [],
        color_overrides: {
          fg: null,
          bg: null,
          cursor: null,
          palette: [
            [1, [10, 20, 30]],
            [2, [40, 50, 60]],
            [3, [70, 80, 90]],
          ],
        },
      }),
    );
    expect(source.getLine(0)?.[0]).toMatchObject({
      fg_r: 10,
      fg_g: 20,
      fg_b: 30,
      bg_r: 40,
      bg_g: 50,
      bg_b: 60,
      ul_r: 70,
      ul_g: 80,
      ul_b: 90,
    });

    // Clearing palette overrides falls back to the active theme palette.
    source.setTheme({ r: 220, g: 220, b: 220 }, { r: 10, g: 10, b: 10 }, [
      { r: 0, g: 0, b: 0 },
      { r: 201, g: 11, b: 12 },
      { r: 13, g: 202, b: 14 },
      { r: 15, g: 16, b: 203 },
    ]);
    source.onFrame(
      makeFrame({
        sequence: 3,
        full_redraw: false,
        dirty_rows: [],
        color_overrides: { fg: null, bg: null, cursor: null, palette: [] },
      }),
    );
    expect(source.getLine(0)?.[0]).toMatchObject({
      fg_r: 201,
      fg_g: 11,
      fg_b: 12,
      bg_r: 13,
      bg_g: 202,
      bg_b: 14,
      ul_r: 15,
      ul_g: 16,
      ul_b: 203,
    });
    source.dispose();
  });

  test("a frame applied from an onFrameApplied listener keeps its title", () => {
    const source = new FrameStateSource();
    const titles: string[] = [];
    source.onTitleChange((title) => titles.push(title));
    const seen: string[] = [];
    const subscription = source.onFrameApplied(() => {
      subscription.dispose();
      seen.push(source.getTitle());
      source.onFrame(makeFrame({ sequence: 2, title: "B" }));
    });
    source.onFrame(
      makeFrame({ sequence: 1, rows: [{ cells: [makeCell()], wrapped: false }], title: "A" }),
    );
    expect(seen).toEqual(["A"]);
    expect(source.getTitle()).toBe("B");
    expect(titles).toEqual(["A", "B"]);
    source.dispose();
  });
});
