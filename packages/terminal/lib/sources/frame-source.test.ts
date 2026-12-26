/**
 * Row-keyed caches (the link detector) scan rows before their scrollback page is
 * resident and cache "no links" for them. The source must announce page arrival so
 * those rows can be invalidated and rescanned.
 */

import { describe, test, expect, vi } from "vitest";
import { FrameStateSource } from "./frame-source";
import {
  BINARY_CELL_WORDS,
  BINARY_ROW_META_WORDS,
  type BinaryFramePayload,
  type FrameUpdate,
} from "../types/frame";

function wireCellsFor(text: string) {
  return Array.from(text, (ch) => ({
    codepoint: ch.codePointAt(0)!,
    fg: "Default" as const,
    bg: "Default" as const,
    flags: 0,
    width: 1,
    hyperlink_id: 0,
    grapheme_idx: 0,
  }));
}

function fullFrame(scrollbackTotal: number): FrameUpdate {
  return {
    sequence: 1,
    payload: {
      Full: [
        { cells: wireCellsFor("live row"), wrapped: false },
        { cells: [], wrapped: false },
      ],
    },
    cursor: { x: 0, y: 0, visible: true, blinking: false, shape: "Block" },
    modes: 0,
    scrollback_total: scrollbackTotal,
    hyperlinks: [],
  } as unknown as FrameUpdate;
}

describe("FrameStateSource — onScrollbackPageLoaded", () => {
  test("shares repeated history cells without mixing page resources as the ring advances", async () => {
    const src = new FrameStateSource();
    const frame = {
      ...fullFrame(3),
      scrollback_origin: 0,
      scrollback_epoch: 1,
      scrollback_revision: 1,
    };
    const [a] = wireCellsFor("a");
    try {
      src.onFrame(frame);
      src.onScrollbackRequest = async () => ({
        rows: [
          wireCellsFor("first"),
          [
            a,
            { ...a },
            { ...a, hyperlink_id: 1 },
            { ...a, grapheme_idx: 1 },
            a,
            { ...a, ul: { Palette: 3 } },
          ],
          wireCellsFor("last"),
        ],
        hyperlinks: [{ id: 1, uri: "https://example.org" }],
        graphemes: ["", "a\u0301"],
      });
      await src.prefetchScrollback();
      const row = src.peekScrollbackLine(1)!;
      expect(row[0]).toBe(row[1]);
      expect(row[2].hyperlink_id).toBe(1);
      expect(row[3].grapheme_len).toBe(1);
      expect(row[4].grapheme_len).toBe(0);
      expect(row[5].ul_colored).toBe(true);

      src.onFrame({ ...frame, sequence: 2, scrollback_origin: 1, scrollback_revision: 2 });
      expect(src.peekScrollbackLine(0)).toBe(row);
      expect(src.getScrollbackHyperlinkUri(0, 1)).toBeNull();
      expect(src.getScrollbackHyperlinkUri(0, 2)).toBe("https://example.org");
      expect(src.getScrollbackGraphemeString(0, 3)).toBe("a\u0301");
      expect(src.getScrollbackGraphemeString(0, 4)).toBe("");

      src.onFrame({ ...frame, sequence: 3, scrollback_epoch: 2, scrollback_revision: 3 });
      src.onScrollbackRequest = async () => ({
        rows: [wireCellsFor("plain"), wireCellsFor("next"), wireCellsFor("last")],
        hyperlinks: [],
      });
      await src.prefetchScrollback();
      expect(src.peekScrollbackLine(0)?.[0].codepoint).toBe(112);
      expect(src.getScrollbackHyperlinkUri(0, 2)).toBeNull();
      expect(src.getScrollbackGraphemeString(0, 3)).toBe("");
    } finally {
      src.dispose();
    }
  });

  test("fires with the resident offset range once a lazy page fetch lands", async () => {
    const src = new FrameStateSource();
    src.onScrollbackRequest = vi.fn(async () => ({
      rows: [wireCellsFor("history head"), wireCellsFor("history tail")],
      hyperlinks: [],
      wrapped: [false, true],
    }));
    src.onFrame(fullFrame(2));

    const seen: Array<[number, number]> = [];
    src.onScrollbackPageLoaded((start, end) => seen.push([start, end]));

    // Pre-residency: the read returns null and triggers the page fetch.
    expect(src.getScrollbackLine(0)).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(seen).toEqual([[0, 1]]);
    // The page (cells + wrap flags) is now resident.
    expect(src.getScrollbackLine(1)).not.toBeNull();
    expect(src.isScrollbackRowWrapped(1)).toBe(true);
  });

  test("does not fire when the fetch hook is unset", async () => {
    const src = new FrameStateSource();
    src.onFrame(fullFrame(1));

    const listener = vi.fn();
    src.onScrollbackPageLoaded(listener);

    expect(src.getScrollbackLine(0)).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(listener).not.toHaveBeenCalled();
  });
});

describe("FrameStateSource — onTitleChange", () => {
  function titleFrame(title: string | undefined, sequence: number, full = false): FrameUpdate {
    return {
      sequence,
      payload: full ? { Full: [{ cells: [], wrapped: false }] } : { Incremental: [] },
      cursor: { x: 0, y: 0, visible: true, blinking: false, shape: "Block" },
      modes: 0,
      scrollback_total: 0,
      hyperlinks: [],
      title,
    } as unknown as FrameUpdate;
  }

  test("incremental omission is sticky while full omission resets", () => {
    const src = new FrameStateSource();
    const seen: string[] = [];
    src.onTitleChange((t) => seen.push(t));

    src.onFrame(titleFrame("build — zsh", 1, true));
    src.onFrame(titleFrame("build — zsh", 2));
    src.onFrame(titleFrame(undefined, 3)); // Incremental absent: unchanged
    src.onFrame(titleFrame("✳ termsplit", 4));
    src.onFrame(titleFrame("", 5)); // cleared: empty string is a real value
    src.onFrame(titleFrame("restored", 6));
    src.onFrame(titleFrame(undefined, 7, true)); // Full absent: authoritative reset

    expect(seen).toEqual(["build — zsh", "✳ termsplit", "", "restored", ""]);
  });

  test("exposes the cached title when a header subscribes after a frame was received", () => {
    const src = new FrameStateSource();
    src.onFrame(titleFrame("existing shell", 1, true));
    const listener = vi.fn();
    const subscription = src.onTitleChange(listener);
    expect(src.getTitle()).toBe("existing shell");
    src.onFrame(titleFrame("existing shell", 2));
    expect(listener).not.toHaveBeenCalled();
    src.onFrame(titleFrame("new title", 3));
    expect(listener).toHaveBeenCalledWith("new title");
    subscription.dispose();
    src.onFrame(titleFrame(undefined, 4, true));
    expect(src.getTitle()).toBe("");
    expect(listener).toHaveBeenCalledTimes(1);
    src.dispose();
  });
});

describe("FrameStateSource — Binary payload", () => {
  function makeBinaryFrame(
    sequence: number,
    kind: 0 | 1 | 2,
    rows: Array<{
      y: number;
      text: string;
      fg?: number;
      bg?: number;
      ul?: number;
      flags?: number;
      wrapped?: boolean;
      semantic?: number;
    }>,
    extra: { base_sequence?: number; offset?: number; scrollback_total?: number } = {},
  ): FrameUpdate {
    const totalCells = rows.reduce((sum, r) => sum + r.text.length, 0);
    const row_meta = new Uint32Array(rows.length * BINARY_ROW_META_WORDS);
    const cells = new Uint32Array(totalCells * BINARY_CELL_WORDS);
    let cellIdx = 0;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      row_meta[i * 2] = (r.y & 0xffff) | ((r.text.length & 0xffff) << 16);
      row_meta[i * 2 + 1] = (r.wrapped ? 1 : 0) | (((r.semantic ?? 0) & 0xff) << 8);
      for (let c = 0; c < r.text.length; c++) {
        const base = cellIdx * BINARY_CELL_WORDS;
        cells[base] = r.text.codePointAt(c)!;
        cells[base + 1] = r.fg ?? 0;
        cells[base + 2] = r.bg ?? 0;
        cells[base + 3] = r.ul ?? 0;
        cells[base + 4] = ((r.flags ?? 0) & 0xffff) | (1 << 16);
        cells[base + 5] = 0;
        cells[base + 6] = 0;
        cellIdx++;
      }
    }
    const binary: BinaryFramePayload = {
      kind,
      row_count: rows.length,
      total_cells: totalCells,
      row_meta,
      cells,
      ...(kind === 2 ? { base_sequence: extra.base_sequence, offset: extra.offset } : {}),
    };
    return {
      schema_version: 1,
      session_id: "bin-session",
      stream_epoch: "bin-epoch",
      sequence,
      payload: { Binary: binary },
      cursor: { x: 0, y: 0, visible: true, blinking: false, shape: "Block" },
      modes: 0,
      scrollback_total: extra.scrollback_total ?? 0,
      hyperlinks: [],
      graphemes: [],
    };
  }

  test("applies Full, Incremental, and Scroll binary frames and reuses TerminalCell objects in place", () => {
    const src = new FrameStateSource();
    src.onFrame(
      makeBinaryFrame(1, 0, [
        { y: 0, text: "abcd", fg: 0x02102030, bg: 0x01000001, flags: 1, wrapped: false },
        { y: 1, text: "efgh", fg: 0, bg: 0, ul: 0x02aa5500, wrapped: true, semantic: 2 },
      ]),
    );

    const row0Before = src.getLine(0)!;
    const cell0Before = row0Before[0];
    expect(row0Before.map((c) => String.fromCodePoint(c.codepoint)).join("")).toBe("abcd");
    expect([cell0Before.fg_r, cell0Before.fg_g, cell0Before.fg_b]).toEqual([0x10, 0x20, 0x30]);
    expect(cell0Before.flags).toBe(1);
    expect(src.isRowWrapped(1)).toBe(true);
    expect(src.getLine(1)![0].ul_r).toBe(0xaa);

    // Incremental update mutates row 0 in place (zero per-cell TerminalCell allocation)
    src.onFrame(makeBinaryFrame(2, 1, [{ y: 0, text: "WXYZ", fg: 0x02445566 }]));
    const row0After = src.getLine(0)!;
    expect(row0After).toBe(row0Before);
    expect(row0After[0]).toBe(cell0Before);
    expect(row0After.map((c) => String.fromCodePoint(c.codepoint)).join("")).toBe("WXYZ");
    expect([row0After[0].fg_r, row0After[0].fg_g, row0After[0].fg_b]).toEqual([0x44, 0x55, 0x66]);

    // Scroll frame shifts row 1 into row 0 and writes exposed row 1
    src.onFrame(
      makeBinaryFrame(3, 2, [{ y: 1, text: "1234" }], {
        base_sequence: 2,
        offset: 1,
        scrollback_total: 1,
      }),
    );
    expect(
      src
        .getLine(0)!
        .map((c) => String.fromCodePoint(c.codepoint))
        .join(""),
    ).toBe("efgh");
    expect(
      src
        .getLine(1)!
        .map((c) => String.fromCodePoint(c.codepoint))
        .join(""),
    ).toBe("1234");
    src.dispose();
  });
});
