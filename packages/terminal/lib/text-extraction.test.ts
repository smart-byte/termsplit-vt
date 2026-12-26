import { describe, expect, test } from "vitest";
import { BufferLine } from "./buffer";
import type { TerminalCell } from "./types";
import type { FrameUpdate, WireCell } from "./types/frame";
import {
  bufferLineToRowText,
  collectSoftWrappedBufferLine,
  frameToVisibleText,
  rangeForLogicalTextSpan,
  wireCellsToRowText,
} from "./text-extraction";

function ghosttyCell(overrides: Partial<TerminalCell> = {}): TerminalCell {
  return {
    codepoint: 0,
    fg_r: 0,
    fg_g: 0,
    fg_b: 0,
    bg_r: 0,
    bg_g: 0,
    bg_b: 0,
    flags: 0,
    width: 1,
    hyperlink_id: 0,
    grapheme_len: 0,
    ...overrides,
  };
}

function wireCell(overrides: Partial<WireCell> = {}): WireCell {
  return {
    codepoint: 0,
    fg: "Default",
    bg: "Default",
    flags: 0,
    width: 1,
    hyperlink_id: 0,
    grapheme_idx: 0,
    ...overrides,
  };
}

function cellsFor(text: string): WireCell[] {
  return [...text].map((char) => wireCell({ codepoint: char.codePointAt(0)! }));
}

function frame(payload: FrameUpdate["payload"], graphemes: string[] = []): FrameUpdate {
  return {
    sequence: 1,
    payload,
    hyperlinks: [],
    cursor: { x: 0, y: 0, visible: true, blinking: false, shape: "Block" },
    modes: 0,
    graphemes,
  };
}

describe("text extraction", () => {
  test("extracts buffer line text with column mapping", () => {
    const line = new BufferLine(
      [
        ghosttyCell({ codepoint: "A".codePointAt(0)! }),
        ghosttyCell({ codepoint: 0 }),
        ghosttyCell({ codepoint: "中".codePointAt(0)!, width: 2 }),
        ghosttyCell({ codepoint: 0, width: 0 }),
        ghosttyCell({ codepoint: "Z".codePointAt(0)! }),
        ghosttyCell({ codepoint: 0 }),
      ],
      false,
      6,
    );

    const extracted = bufferLineToRowText(line);

    expect(extracted.text).toBe("A 中Z");
    expect(extracted.columns).toEqual([0, 1, 2, 4]);
  });

  test("extracts wire cells with grapheme resolution", () => {
    const extracted = wireCellsToRowText(
      [
        wireCell({ codepoint: "A".codePointAt(0)! }),
        wireCell({ codepoint: "e".codePointAt(0)!, grapheme_idx: 1 }),
        wireCell({ codepoint: 0 }),
      ],
      ["", "e\u0301"],
    );

    expect(extracted.text).toBe("Ae\u0301");
    expect(extracted.columns).toEqual([0, 1, 1]);
  });

  test("trimRight drops trailing null cells but keeps typed spaces", () => {
    const line = new BufferLine(
      [
        ghosttyCell({ codepoint: "a".codePointAt(0)! }),
        ghosttyCell({ codepoint: " ".codePointAt(0)! }),
        ghosttyCell({ codepoint: " ".codePointAt(0)! }),
        ghosttyCell({ codepoint: 0 }),
        ghosttyCell({ codepoint: 0 }),
      ],
      false,
      5,
    );

    const extracted = bufferLineToRowText(line);

    expect(extracted.text).toBe("a  ");
    expect(extracted.columns).toEqual([0, 1, 2]);
  });

  test("wire-cell trimRight drops trailing null cells but keeps typed spaces", () => {
    const extracted = wireCellsToRowText([
      wireCell({ codepoint: "a".codePointAt(0)! }),
      wireCell({ codepoint: " ".codePointAt(0)! }),
      wireCell({ codepoint: 0 }),
    ]);

    expect(extracted.text).toBe("a ");
    expect(extracted.columns).toEqual([0, 1]);
  });

  test("collects a soft-wrapped logical buffer line", () => {
    const rows = [
      new BufferLine(
        [
          ghosttyCell({ codepoint: "s".codePointAt(0)! }),
          ghosttyCell({ codepoint: "r".codePointAt(0)! }),
          ghosttyCell({ codepoint: "c".codePointAt(0)! }),
          ghosttyCell({ codepoint: "/".codePointAt(0)! }),
        ],
        false,
        4,
      ),
      new BufferLine(
        [
          ghosttyCell({ codepoint: " ".codePointAt(0)! }),
          ghosttyCell({ codepoint: " ".codePointAt(0)! }),
          ghosttyCell({ codepoint: "f".codePointAt(0)! }),
          ghosttyCell({ codepoint: "o".codePointAt(0)! }),
        ],
        true,
        4,
      ),
    ];
    const buffer = { getLine: (y: number) => rows[y] };

    const logical = collectSoftWrappedBufferLine(buffer, 1, {
      stripLeadingBlanksOnContinuation: true,
    });
    const range = logical ? rangeForLogicalTextSpan(logical.segments, 4, 6) : null;

    expect(logical?.text).toBe("src/fo");
    expect(range).toEqual({ start: { x: 2, y: 1 }, end: { x: 3, y: 1 } });
  });

  test("turns full and incremental frames into visible text", () => {
    const full = frame({
      Full: [
        { cells: cellsFor("Local: http://localhost:"), wrapped: false },
        { cells: cellsFor("5173"), wrapped: true },
      ],
    });
    const incremental = frame({
      Incremental: [{ y: 2, cells: cellsFor("ready http://127.0.0.1:3000"), wrapped: false }],
    });

    expect(frameToVisibleText(full, { joinWrappedRows: true })).toBe(
      "Local: http://localhost:5173",
    );
    expect(frameToVisibleText(incremental, { joinWrappedRows: true })).toBe(
      "ready http://127.0.0.1:3000",
    );
  });

  test("binary frameToVisibleText preserves trailing printed spaces and guards invalid codepoints", () => {
    // 1 row, 4 cols: 'a', ' ', invalid codepoint 0x110000, blank cell 0
    const row_meta = new Uint32Array([4 << 16, 0]);
    const cells = new Uint32Array([
      "a".codePointAt(0)!,
      0,
      0,
      0,
      1 << 16,
      0,
      0,
      " ".codePointAt(0)!,
      0,
      0,
      0,
      1 << 16,
      0,
      0,
      0x110000,
      0,
      0,
      0,
      1 << 16,
      0,
      0,
      0,
      0,
      0,
      0,
      1 << 16,
      0,
      0,
    ]);
    const invalidCpFrame = frame({
      Binary: {
        kind: 0,
        row_count: 1,
        total_cells: 4,
        row_meta,
        cells,
      },
    });
    expect(frameToVisibleText(invalidCpFrame)).toBe("a \uFFFD");

    // Trailing printed space followed by blank null cell: keep the printed space,
    // trim only trailing empty (codepoint === 0) cells to match wireCellsToRowText.
    const spaceRowMeta = new Uint32Array([3 << 16, 0]);
    const spaceCells = new Uint32Array([
      "a".codePointAt(0)!,
      0,
      0,
      0,
      1 << 16,
      0,
      0,
      " ".codePointAt(0)!,
      0,
      0,
      0,
      1 << 16,
      0,
      0,
      0,
      0,
      0,
      0,
      1 << 16,
      0,
      0,
    ]);
    const trailingSpaceFrame = frame({
      Binary: {
        kind: 0,
        row_count: 1,
        total_cells: 3,
        row_meta: spaceRowMeta,
        cells: spaceCells,
      },
    });
    expect(frameToVisibleText(trailingSpaceFrame)).toBe("a ");
  });
});
