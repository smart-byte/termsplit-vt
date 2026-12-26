import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Terminal } from "./terminal";
import { createIsolatedTerminal } from "./test-helpers";
import { BufferLine } from "./buffer";
import type { IBuffer } from "./interfaces";
import { TERMINAL_RESOURCE_LIMITS } from "./resource-decoder";
import { TerminalSearch, type SearchMatch, type SearchResults } from "./search";
import { FrameStateSource } from "./sources/frame-source";
import type { DirtyRow, FramePayload, FrameRow, FrameUpdate, WireCell } from "./types/frame";

function makeSearch(term: Terminal) {
  const highlights: { matches: SearchMatch[]; activeIndex: number }[] = [];
  let revealed: number | null = null;
  const search = new TerminalSearch({
    getBuffer: () => term.buffer.active,
    getDimensions: () => ({ cols: term.cols, rows: term.rows }),
    getScrollbackLength: () => term.getScrollbackLength(),
    isAlternateScreen: () => term.state?.isAlternateScreen() ?? false,
    // WASM scrollback is fully resident: peek forwards, prefetch is a no-op.
    peekScrollbackLine: (offset) => term.state?.peekScrollbackLine(offset) ?? null,
    isScrollbackRowWrapped: (offset) => term.state?.isScrollbackRowWrapped(offset) ?? false,
    prefetchScrollback: () => term.state?.prefetchScrollback() ?? Promise.resolve(),
    getGraphemeString: (row, col) => term.state?.getGraphemeString(row, col) ?? "",
    getScrollbackGraphemeString: (offset, col) =>
      term.state?.getScrollbackGraphemeString(offset, col) ?? "",
    setHighlights: (matches, activeIndex) => highlights.push({ matches, activeIndex }),
    revealRow: (absoluteRow) => {
      revealed = absoluteRow;
    },
  });
  return {
    search,
    highlights,
    last: () => highlights[highlights.length - 1],
    revealed: () => revealed,
  };
}

describe("TerminalSearch", () => {
  let term: Terminal | null = null;
  let container: HTMLElement | null = null;

  beforeEach(async () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    term = await createIsolatedTerminal({ cols: 80, rows: 4 });
    term.open(container);
  });

  afterEach(() => {
    term?.dispose();
    term = null;
    if (container?.parentNode) container.parentNode.removeChild(container);
    container = null;
  });

  test("findNext finds the first match, reports counts, reveals an absolute row", () => {
    term!.write("foo bar foo\r\nbaz foo");
    const { search, last, revealed } = makeSearch(term!);
    const results: SearchResults[] = [];
    search.onDidChangeResults((e) => results.push(e));

    expect(search.findNext("foo")).toBe(true);
    expect(results.at(-1)).toEqual({
      resultIndex: 0,
      resultCount: 3,
      invalidRegex: false,
      isPartial: false,
    });
    const hl = last();
    expect(hl.matches).toHaveLength(3);
    expect(hl.activeIndex).toBe(0);
    // ABSOLUTE coords: no scrollback yet, so row 0 is the top visible line.
    expect(hl.matches[0]).toEqual({ startRow: 0, startCol: 0, endRow: 0, endCol: 3 });
    // revealRow is handed the active match's ABSOLUTE startRow.
    expect(revealed()).toBe(0);
  });

  test("findNext advances and wraps around", () => {
    term!.write("foo bar foo\r\nbaz foo");
    const { search, last } = makeSearch(term!);
    search.findNext("foo");
    expect(search.findNext("foo")).toBe(true);
    expect(last().activeIndex).toBe(1);
    search.findNext("foo");
    expect(last().activeIndex).toBe(2);
    search.findNext("foo");
    expect(last().activeIndex).toBe(0);
  });

  test("findPrevious wraps to the last match", () => {
    term!.write("foo bar foo\r\nbaz foo");
    const { search, last } = makeSearch(term!);
    expect(search.findPrevious("foo")).toBe(true);
    expect(last().activeIndex).toBe(2);
  });

  test("caseSensitive option excludes mismatched case", () => {
    term!.write("Foo foo FOO");
    const { search, last } = makeSearch(term!);
    search.findNext("foo", { caseSensitive: true });
    expect(last().matches).toHaveLength(1);
    expect(last().matches[0].startCol).toBe(4);
  });

  test("wholeWord excludes substrings", () => {
    term!.write("foo foobar foo");
    const { search, last } = makeSearch(term!);
    search.findNext("foo", { wholeWord: true });
    expect(last().matches).toHaveLength(2);
  });

  test("wholeWord ends a word at borders and dashes, and not at letters of any script", () => {
    term!.write(
      "\u2502foo\u2502 \u201cfoo\u201d x\u2014foo\u2014x fooé \u{1d400}foo foo\u{1d400} foo\u0301",
    );
    const { search, last } = makeSearch(term!);
    search.findNext("foo", { wholeWord: true });
    expect(last().matches).toHaveLength(3);
  });

  test("regex matches and counts groups", () => {
    term!.write("a1 b2 c3");
    const { search, last } = makeSearch(term!);
    search.findNext("[a-c][0-9]", { regex: true });
    expect(last().matches).toHaveLength(3);
  });

  test("wholeWord applies to regular expressions, too", () => {
    term!.write("cat concat cat1 (cat)");
    const { search, last } = makeSearch(term!);
    search.findNext("c[a-z]t", { regex: true, wholeWord: true });
    expect(last().matches.map((match) => match.startCol)).toEqual([0, 17]);
  });

  test("a letter whose lowercase form is longer doesn't move the matches after it", () => {
    term!.write("\u0130\u0130 \u{1f600} foo x");
    const { search, last } = makeSearch(term!);
    search.findNext("foo", { wholeWord: true });
    expect(last().matches).toEqual([{ startRow: 0, startCol: 6, endRow: 0, endCol: 9 }]);
    search.findNext("\u0130 ");
    expect(last().matches).toEqual([{ startRow: 0, startCol: 1, endRow: 0, endCol: 3 }]);
  });

  test("moves on from two matches in the same cell", () => {
    // One cell holds the letter and both of its marks.
    term!.write("\x1b[?2027he\u0301\u0301 e\u0301");
    const { search, last } = makeSearch(term!);
    const seen = Array.from({ length: 4 }, () => {
      search.findNext("\u0301");
      return last().activeIndex;
    });
    expect(last().matches.map((match) => match.startCol)).toEqual([0, 0, 2]);
    expect(seen).toEqual([0, 1, 2, 0]);
    search.findPrevious("\u0301");
    search.findPrevious("\u0301");
    expect(last().activeIndex).toBe(1);
  });

  test("valid regex with zero matches returns false and is NOT flagged invalid", () => {
    term!.write("hello");
    const { search } = makeSearch(term!);
    const results: SearchResults[] = [];
    search.onDidChangeResults((e) => results.push(e));
    expect(search.findNext("zzz", { regex: true })).toBe(false);
    expect(results.at(-1)).toEqual({
      resultIndex: -1,
      resultCount: 0,
      invalidRegex: false,
      isPartial: false,
    });
  });

  test("invalid regex returns false and fires invalidRegex:true", () => {
    term!.write("hello");
    const { search } = makeSearch(term!);
    const results: SearchResults[] = [];
    search.onDidChangeResults((e) => results.push(e));
    expect(search.findNext("(", { regex: true })).toBe(false);
    expect(results.at(-1)).toEqual({
      resultIndex: -1,
      resultCount: 0,
      invalidRegex: true,
      isPartial: false,
    });
  });

  test("clearDecorations empties matches and active index", () => {
    term!.write("foo foo foo");
    const { search, last } = makeSearch(term!);
    search.findNext("foo");
    search.clearDecorations();
    expect(last().matches).toEqual([]);
    expect(last().activeIndex).toBe(-1);
  });

  test("rebases retained highlights and drops matches evicted by ring origin", () => {
    term!.write("old foo\r\nkeep foo\r\nscreen foo");
    const { search, last } = makeSearch(term!);
    expect(search.findNext("foo")).toBe(true);
    const before = last().matches;
    expect(before.length).toBeGreaterThanOrEqual(3);
    expect(before[0].startRow).toBe(0);

    search.advanceBufferOrigin(1);

    const after = last();
    expect(after.matches).toHaveLength(before.length - 1);
    expect(after.matches[0].startRow).toBe(before[1].startRow - 1);
    expect(after.activeIndex).toBe(-1);
  });
});

describe("TerminalSearch over soft-wrapped rows", () => {
  /** A buffer of `rows` rows that all continue the row before, each with `text` in every cell. */
  function wrapped(
    rows: number,
    cols: number,
    text: string | ((row: number) => string),
    getFirstRow?: () => number,
  ) {
    const cells = Array.from({ length: cols }, () => ({
      codepoint: 97,
      width: 1,
      grapheme_len: 1,
    }));
    const results: SearchResults[] = [];
    const search = new TerminalSearch({
      getBuffer: () => ({ getLine: () => undefined }) as unknown as IBuffer,
      getDimensions: () => ({ cols, rows: 0 }),
      getScrollbackLength: () => rows,
      isAlternateScreen: () => false,
      peekScrollbackLine: () => cells as never,
      isScrollbackRowWrapped: () => true,
      prefetchScrollback: () => Promise.resolve(),
      getScrollbackGraphemeString: (row) => (typeof text === "string" ? text : text(row)),
      getFirstRow,
      setHighlights: () => {},
      revealRow: () => {},
    });
    search.onDidChangeResults((result) => results.push(result));
    return { search, results };
  }

  test("bounds the text it searches at once, however long the clusters are", () => {
    const exec = vi.spyOn(RegExp.prototype, "exec");
    const { search, results } = wrapped(20, 80, "a" + "\u0301".repeat(1000));
    search.findNext("b", { regex: true });
    const longest = Math.max(...exec.mock.calls.map(([text]) => text.length));
    exec.mockRestore();
    // A full text, and the row that begins the next one twice: as overlap and as context.
    expect(longest).toBeLessThanOrEqual(3 * 4096);
    expect(results.at(-1)!.isPartial).toBe(true);
  });

  test("does not join a row that was cut with the one after it", () => {
    const { search, results } = wrapped(2, 1, (row) => (row ? "b" : `${"a".repeat(4096)}Z`));
    expect(search.findNext("ab", { regex: true })).toBe(false);
    expect(results.at(-1)!.isPartial).toBe(true);
  });

  test("a new search does not report the matches of the last one again", () => {
    let firstRow = 0;
    const { search, results } = wrapped(4, 1, "a", () => firstRow);
    search.findNext("a");
    firstRow = 1;
    search.findNext("[", { regex: true });
    expect(results.map((result) => result.invalidRegex)).toEqual([false, true]);
  });

  test("matches go when the rows are counted from the start again", () => {
    let firstRow = 5;
    const { search, results } = wrapped(4, 1, "a", () => firstRow);
    search.findNext("a");
    expect(results.at(-1)!.resultCount).toBe(4);
    firstRow = 0;
    search.followRows();
    expect(results.at(-1)).toMatchObject({ resultCount: 0, resultIndex: -1 });
  });

  test("output keeps the report about an invalid expression", () => {
    const { search, results } = wrapped(1, 4, "a");
    search.findNext("[", { regex: true });
    search.advanceBufferOrigin(1);
    expect(results).toHaveLength(1);
    expect(results[0].invalidRegex).toBe(true);
  });

  async function open(cols: number, rows: number, output: string) {
    const term = await createIsolatedTerminal({ cols, rows, scrollback: 1000 });
    term.open(document.createElement("div"));
    term.write(output);
    return { term, ...makeSearch(term) };
  }

  test("finds text across rows, in the history, on the screen and between them", async () => {
    const { term, search, last } = await open(5, 2, "abcdefgh\r\nABcdefgh\r\nxabcdefg");
    expect(term.getScrollbackLength()).toBe(4);
    search.findNext("def");
    expect(last().matches).toEqual([
      { startRow: 0, startCol: 3, endRow: 1, endCol: 1 },
      { startRow: 2, startCol: 3, endRow: 3, endCol: 1 },
      { startRow: 4, startCol: 4, endRow: 5, endCol: 2 },
    ]);

    // The oldest row leaves: the rest of its match stays.
    search.advanceBufferOrigin(1);
    expect(last().matches[0]).toEqual({ startRow: 0, startCol: 0, endRow: 0, endCol: 1 });

    term.resize(5, 1);
    expect(term.getScrollbackLength()).toBe(5);
    search.findNext("abcdefg");
    expect(last().matches.at(-1)).toEqual({ startRow: 4, startCol: 1, endRow: 5, endCol: 3 });
    term.dispose();
  });

  test("doesn't join lines that a program ended", async () => {
    const { term, search } = await open(5, 4, "abc\r\ndef");
    expect(search.findNext("cd")).toBe(false);
    expect(search.findNext("c\\s*d", { regex: true })).toBe(false);
    term.dispose();
  });

  test("knows the words at the edge of a row, and skips a cell that was never written", async () => {
    const { term, search, last } = await open(5, 4, "foobar bar\r\nabcd中x");
    search.findNext("ar", { wholeWord: true });
    expect(last().matches).toEqual([]);
    search.findNext("bar", { wholeWord: true });
    expect(last().matches).toEqual([{ startRow: 1, startCol: 2, endRow: 1, endCol: 5 }]);
    search.findNext("d中x");
    expect(last().matches).toEqual([{ startRow: 2, startCol: 3, endRow: 3, endCol: 3 }]);
    term.dispose();
  });

  test("finds every match once in a line of many rows", async () => {
    // 3,000 characters in 300 rows. A match starts in every row and ends in the next one.
    const { term, search, last } = await open(10, 4, "12345678ab".repeat(300) + "!");
    for (const options of [{}, { regex: true }]) {
      search.findNext("ab1", options);
      expect(last().matches).toEqual(
        Array.from({ length: 299 }, (_, row) => ({
          startRow: row,
          startCol: 8,
          endRow: row + 1,
          endCol: 1,
        })),
      );
    }
    term.dispose();
  });
});

// Frame lazy-scrollback: incremental resident scan must not fetch; an explicit
// submit (prefetchAvailableScrollback) pages the ring in and then finds history.
// Pure-TS — no WASM, no DOM — mirroring __tests__/frame-source.test.ts.

function wireCellsFor(text: string): WireCell[] {
  return [...text].map((ch) => ({
    codepoint: ch.codePointAt(0)!,
    fg: "Default",
    bg: "Default",
    flags: 0,
    width: 1,
    hyperlink_id: 0,
    grapheme_idx: 0,
  }));
}

function makeFrame(
  overrides: {
    sequence?: number;
    full_redraw?: boolean;
    rows?: FrameRow[];
    dirty_rows?: DirtyRow[];
    scrollback_total?: number;
    scrollback_revision?: number;
  } = {},
): FrameUpdate {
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

/** Minimal IBuffer over a FrameStateSource: getLine(absRow) maps the
 *  ABSOLUTE row to the source's resident screen line, matching the real Buffer
 *  on the normal screen (scrollback rows are read via peekScrollbackLine, not
 *  here). Only getLine/getNullCell are exercised by the engine scan. */
function frameBuffer(src: FrameStateSource): IBuffer {
  return {
    type: "normal",
    cursorX: 0,
    cursorY: 0,
    viewportY: 0,
    baseY: 0,
    get length() {
      return src.getScrollbackLength() + src.getDimensions().rows;
    },
    getLine(absRow: number) {
      const sb = src.getScrollbackLength();
      const cells = src.getLine(absRow - sb);
      if (!cells) return undefined;
      return new BufferLine(cells, false, src.getDimensions().cols);
    },
    getNullCell() {
      throw new Error("unused");
    },
  } as unknown as IBuffer;
}

function makeFrameSearch(
  src: FrameStateSource,
  peekScrollbackLine: (offset: number) => ReturnType<FrameStateSource["peekScrollbackLine"]> = (
    offset,
  ) => src.peekScrollbackLine(offset),
) {
  const highlights: { matches: SearchMatch[]; activeIndex: number }[] = [];
  const search = new TerminalSearch({
    getBuffer: () => frameBuffer(src),
    getDimensions: () => src.getDimensions(),
    getScrollbackLength: () => src.getScrollbackLength(),
    isAlternateScreen: () => src.isAlternateScreen(),
    peekScrollbackLine,
    isScrollbackRowWrapped: (offset) => src.isScrollbackRowWrapped(offset),
    prefetchScrollback: () => src.prefetchScrollback(),
    getGraphemeString: (row, col) => src.getGraphemeString(row, col),
    getScrollbackGraphemeString: (offset, col) => src.getScrollbackGraphemeString(offset, col),
    setHighlights: (matches, activeIndex) => highlights.push({ matches, activeIndex }),
    revealRow: () => {},
  });
  return { search, last: () => highlights[highlights.length - 1] };
}

describe("TerminalSearch — producer lazy scrollback", () => {
  test("maps UTF-16 match indices back to terminal cell columns", () => {
    const src = new FrameStateSource();
    // The wire explicitly places this astral codepoint in one terminal cell;
    // JavaScript represents it with two UTF-16 code units.
    src.onFrame(
      makeFrame({
        sequence: 1,
        full_redraw: true,
        rows: [{ cells: wireCellsFor("😀x"), wrapped: false }],
      }),
    );
    const { search, last } = makeFrameSearch(src);

    expect(search.findNext("x")).toBe(true);
    expect(last().matches[0]).toEqual({ startRow: 0, startCol: 1, endRow: 0, endCol: 2 });
  });

  test("resident scan finds an on-screen match without triggering a scrollback fetch", () => {
    const src = new FrameStateSource();
    // Off-screen history (offsets 0..2) holds the only 'OFFSCREEN' line; it is
    // NOT paged in yet. The mock would resolve it, but must not be called.
    const fetch = vi.fn(async () => ({
      rows: [wireCellsFor("OFFSCREEN bar"), wireCellsFor("x"), wireCellsFor("y")],
      hyperlinks: [],
    }));
    src.onScrollbackRequest = fetch;

    // 2 visible rows; 3 rows of (unpaged) scrollback exist in the ring.
    src.onFrame(
      makeFrame({
        sequence: 1,
        full_redraw: true,
        rows: [
          { cells: wireCellsFor("ONSCREEN foo"), wrapped: false },
          { cells: wireCellsFor("second line"), wrapped: false },
        ],
        scrollback_total: 3,
      }),
    );

    const { search, last } = makeFrameSearch(src);
    const results: SearchResults[] = [];
    search.onDidChangeResults((event) => results.push(event));

    // On-screen match: found via the resident screen scan.
    expect(search.findNext("ONSCREEN")).toBe(true);
    expect(last().matches).toHaveLength(1);
    // ABSOLUTE row: sb(3) + visible row 0 = 3.
    expect(last().matches[0].startRow).toBe(3);
    expect(results.at(-1)?.isPartial).toBe(true);
    // The incremental scan swept scrollback via peek only — NO fetch fired.
    expect(fetch).not.toHaveBeenCalled();

    // The off-screen term is invisible to the incremental (resident) scan.
    expect(search.findNext("OFFSCREEN")).toBe(false);
    expect(results.at(-1)?.isPartial).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });

  test("prefetchAvailableScrollback pages the ring in before an explicit search", async () => {
    const src = new FrameStateSource();
    const fetch = vi.fn(async (offset: number) => {
      // Offset 0 page carries the off-screen match at scrollback row 1.
      if (offset === 0) {
        return {
          rows: [wireCellsFor("history top"), wireCellsFor("OFFSCREEN bar"), wireCellsFor("y")],
          hyperlinks: [],
        };
      }
      return { rows: [], hyperlinks: [] };
    });
    src.onScrollbackRequest = fetch;

    src.onFrame(
      makeFrame({
        sequence: 1,
        full_redraw: true,
        rows: [
          { cells: wireCellsFor("ONSCREEN foo"), wrapped: false },
          { cells: wireCellsFor("second line"), wrapped: false },
        ],
        scrollback_total: 3,
      }),
    );

    const { search, last } = makeFrameSearch(src);
    const results: SearchResults[] = [];
    search.onDidChangeResults((event) => results.push(event));

    // Before prefetch: off-screen history is not resident → no match.
    expect(search.findNext("OFFSCREEN")).toBe(false);

    await search.prefetchAvailableScrollback();
    expect(fetch).toHaveBeenCalledWith(0, 200);

    // Now the off-screen scrollback match is found, at its ABSOLUTE row (1).
    expect(search.findNext("OFFSCREEN")).toBe(true);
    expect(results.at(-1)?.isPartial).toBe(false);
    expect(last().matches).toHaveLength(1);
    expect(last().matches[0].startRow).toBe(1);
  });

  test("bounds scans of oversized custom rings and marks the result partial", () => {
    const src = new FrameStateSource();
    const total = TERMINAL_RESOURCE_LIMITS.maxSearchScrollbackRowsPerScan + 5;
    src.onFrame(
      makeFrame({
        sequence: 1,
        full_redraw: true,
        rows: [{ cells: wireCellsFor("ONSCREEN"), wrapped: false }],
        scrollback_total: total,
      }),
    );
    let firstOffset = -1;
    let lastOffset = -1;
    let scans = 0;
    const { search } = makeFrameSearch(src, (offset) => {
      if (scans === 0) firstOffset = offset;
      lastOffset = offset;
      scans++;
      return null;
    });
    const results: SearchResults[] = [];
    search.onDidChangeResults((event) => results.push(event));

    expect(search.findNext("ONSCREEN")).toBe(true);
    expect(scans).toBe(TERMINAL_RESOURCE_LIMITS.maxSearchScrollbackRowsPerScan);
    expect(firstOffset).toBe(5);
    expect(lastOffset).toBe(total - 1);
    expect(results.at(-1)?.isPartial).toBe(true);
  });
});
