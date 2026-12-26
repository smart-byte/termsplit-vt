/**
 * In-terminal search engine.
 *
 * LAZY-SCROLLBACK CONTRACT
 * ------------------------
 * Incremental / as-you-type highlights (findNext/findPrevious) cover the
 * viewport + already-resident scrollback only. In frame mode history is paged
 * in lazily, so the incremental scan reads scrollback via peekScrollbackLine
 * (resident-only, never fetches) — this keeps typing instant and never starts a
 * fetch storm across the ring. Submitting (Enter) first awaits a bounded
 * scrollback prefetch via prefetchAvailableScrollback() ->
 * state.prefetchScrollback(),
 * then searches all resident history (the complete default ring when it fits
 * the source budget); subsequent searches reuse that residency. The
 * 'View Output Log' (Monaco) viewer remains the exhaustive plain-text search
 * over the full producer dump. In WASM mode all scrollback is in memory, so peek
 * == available and prefetch is a no-op (incremental already covers everything).
 */

import { EventEmitter } from "./event-emitter";
import type { IBuffer, IEvent } from "./interfaces";
import { TERMINAL_RESOURCE_LIMITS } from "./resource-decoder";
import { bufferLineToRowText, type TerminalRowText } from "./text-extraction";
import type { TerminalCell } from "./types";

/** Colors of the search matches. Each entry is a CSS color string. */
export interface ISearchDecorationOptions {
  /** Background of the other matches. */
  matchBackground?: string;
  /** Border of the other matches. */
  matchBorder?: string;
  /** Mark of the other matches on the overview ruler. */
  matchOverviewRuler?: string;
  /** Background of the active match. */
  activeMatchBackground?: string;
  /** Border of the active match. */
  activeMatchBorder?: string;
  /** Mark of the active match on the overview ruler. */
  activeMatchColorOverviewRuler?: string;
}

/** Options of the search functions. Every field is optional. */
export interface ISearchOptions {
  /** Match the case of the query. Default: false. */
  caseSensitive?: boolean;
  /** Match only whole words. Default: false. */
  wholeWord?: boolean;
  /** Read the query as a regular expression. Default: false. */
  regex?: boolean;
  /** Forwarded for xterm parity; the canvas renderer derives colors from the
   *  active theme, so these are accepted and ignored. */
  decorations?: ISearchDecorationOptions;
}

/** A match in ABSOLUTE buffer coordinates (row 0 = top of scrollback on the
 *  normal screen; row 0 = top of the visible grid on the alternate screen). */
export interface SearchMatch {
  /** Row of the first cell, absolute. */
  startRow: number;
  /** Column of the first cell. */
  startCol: number;
  /** Row of the last cell, absolute. */
  endRow: number;
  /** Column after the last cell. */
  endCol: number;
}

/** The terminal members that the search reads. */
export interface TerminalSearchDeps {
  /** The buffer that the search reads through. */
  getBuffer: () => IBuffer;
  /** Grid size in cells. */
  getDimensions: () => { cols: number; rows: number };
  /** Number of scrollback rows. */
  getScrollbackLength: () => number;
  /** Number of rows that the history has dropped, where output can drop rows during a search. */
  getFirstRow?: () => number;
  /** True while the alternate screen is shown; it has no scrollback. */
  isAlternateScreen: () => boolean;
  /**
   * Resident-only scrollback read: returns null (rather than fetching) when a
   * history row is not yet paged in.
   */
  peekScrollbackLine: (offset: number) => TerminalCell[] | null;
  /** Whether a scrollback row continues the row before it. Must not fetch the row. */
  isScrollbackRowWrapped: (offset: number) => boolean;
  /** Bounded prefetch, run before an explicit submit. */
  prefetchScrollback: () => Promise<void>;
  /** Resolve a multi-codepoint grapheme for a live-screen cell. */
  getGraphemeString?: (row: number, col: number) => string;
  /** Resolve a multi-codepoint grapheme for a resident scrollback cell. */
  getScrollbackGraphemeString?: (offset: number, col: number) => string;
  /** Shows the matches; `activeIndex` marks the active one. */
  setHighlights: (matches: SearchMatch[], activeIndex: number) => void;
  /** Reveal the row at the given ABSOLUTE buffer coordinate. The Terminal
   *  converts the absolute row to a viewportY (alt-screen-aware). */
  revealRow: (absoluteRow: number) => void;
}

/**
 * Result of the last search: `resultIndex` is the active match and `resultCount` the number of
 * matches.
 */
export interface SearchResults {
  /** Index of the active match, counted from 0; -1 when there is none. */
  resultIndex: number;
  /** Number of matches found. */
  resultCount: number;
  /** True ONLY when a regex pattern failed to compile. A valid pattern with
   *  zero matches reports invalidRegex:false. */
  invalidRegex: boolean;
  /**
   * True when addressable rows were omitted because they were non-resident or outside the scan
   * budget.
   */
  isPartial: boolean;
}

/** Characters of a word, combining marks included, at the end and at the start of a text. */
const WORD_BEFORE = /[\p{L}\p{M}\p{N}_]$/u;
const WORD_AFTER = /^[\p{L}\p{M}\p{N}_]/u;

interface SearchMatchSpan {
  start: number;
  end: number;
}

interface SearchRow {
  row: number;
  content: TerminalRowText;
  cellWidth: (column: number) => number;
}

/**
 * How many soft-wrapped rows are searched as one text. Two such texts share `overlap` rows, so matches
 * of up to that many rows are found whole. A text ends sooner once it has `length` UTF-16 code units,
 * and a row counts only up to there: a cell can hold a long cluster.
 */
const TEXT_ROWS = { max: 256, overlap: 32, length: 1 << 18 };
/** The same for regular expressions, whose time can grow with the square of the length or worse. */
const REGEX_TEXT_ROWS = { max: 8, overlap: 4, length: 4096 };

/**
 * Searches the rows and the scrollback of a terminal. `findNext` and `findPrevious` move to a
 * match and return whether one was found; `onDidChangeResults` reports the match list.
 */
export class TerminalSearch {
  private deps: TerminalSearchDeps;
  private resultEmitter = new EventEmitter<SearchResults>();
  private activeIndex = -1;
  private lastTerm = "";
  private currentMatches: SearchMatch[] = [];
  private currentIsPartial = false;
  /** What the rows of the matches count from, as of the last `followRows()`. */
  private firstRow = 0;
  // Remembered anchor (absolute coords) so toggling options keeps the active match.
  private anchor: { row: number; col: number } | null = null;

  /** `deps` are the terminal members that the search reads. */
  constructor(deps: TerminalSearchDeps) {
    this.deps = deps;
  }

  /** Fires with the match list after a search that changed it. */
  get onDidChangeResults(): IEvent<SearchResults> {
    return this.resultEmitter.event;
  }

  /**
   * Moves to the first match after the current one. Returns `false` when there is no match,
   * and clears the highlights when `term` is empty.
   */
  findNext(term: string, options?: ISearchOptions): boolean {
    return this.find(term, options, 1);
  }

  /** Like `findNext`, but moves to the match before the current one. */
  findPrevious(term: string, options?: ISearchOptions): boolean {
    return this.find(term, options, -1);
  }

  /**
   * Prefetch bounded scrollback residency, then return. The incremental find*
   * methods only scan resident rows (instant, no fetch storm). The default ring
   * fits in full; oversized custom rings remain a resident subset. Resolves
   * immediately in WASM mode (already in memory).
   */
  async prefetchAvailableScrollback(): Promise<void> {
    await this.deps.prefetchScrollback();
  }

  /** @deprecated Use prefetchAvailableScrollback(); a bounded source may remain partial. */
  async ensureFullyLoaded(): Promise<void> {
    await this.prefetchAvailableScrollback();
  }

  /** Removes the highlights and forgets the current match. */
  clearDecorations(): void {
    this.activeIndex = -1;
    this.anchor = null;
    this.lastTerm = "";
    this.currentMatches = [];
    this.currentIsPartial = false;
    this.deps.setHighlights([], -1);
  }

  /** Moves the matches with their text when the history has dropped its oldest rows. */
  followRows(): void {
    const dropped = this.takeDroppedRows();
    if (dropped >= 0) {
      this.advanceBufferOrigin(dropped);
      return;
    }
    // A reset terminal counts its rows from the start again.
    const hadMatches = this.currentMatches.length > 0;
    this.clearDecorations();
    if (hadMatches) this.reportResults();
  }

  /** How many rows the history has dropped since the last call. Negative after a reset. */
  private takeDroppedRows(): number {
    const firstRow = this.deps.getFirstRow?.() ?? 0;
    const dropped = firstRow - this.firstRow;
    this.firstRow = firstRow;
    return dropped;
  }

  private moveAnchor(dropped: number): void {
    if (!this.anchor || dropped === 0) return;
    const row = this.anchor.row - dropped;
    this.anchor = dropped < 0 || row < 0 ? null : { row, col: this.anchor.col };
  }

  private reportResults(): void {
    this.resultEmitter.fire({
      resultIndex: this.activeIndex,
      resultCount: this.currentMatches.length,
      invalidRegex: false,
      isPartial: this.currentIsPartial,
    });
  }

  /**
   * Rebase retained search coordinates when the bounded history ring evicts
   * from its head. Search rows are ring-relative absolute buffer coordinates,
   * so every retained row (history and live screen) moves toward zero by the
   * same origin delta. Evicted matches are removed.
   */
  advanceBufferOrigin(delta: number): void {
    if (!Number.isSafeInteger(delta) || delta <= 0) return;
    if (this.currentMatches.length === 0 && !this.anchor) return;

    const shifted: SearchMatch[] = [];
    let shiftedActiveIndex = -1;
    for (let index = 0; index < this.currentMatches.length; index++) {
      const match = this.currentMatches[index];
      if (match.endRow < delta) continue;
      const next = {
        ...match,
        startRow: Math.max(0, match.startRow - delta),
        startCol: match.startRow < delta ? 0 : match.startCol,
        endRow: match.endRow - delta,
      };
      if (index === this.activeIndex) shiftedActiveIndex = shifted.length;
      shifted.push(next);
    }

    this.moveAnchor(delta);
    this.currentMatches = shifted;
    this.activeIndex = shiftedActiveIndex;
    this.deps.setHighlights(shifted, shiftedActiveIndex);
    this.reportResults();
  }

  /** Releases the result listeners. */
  dispose(): void {
    this.resultEmitter.dispose();
  }

  private find(term: string, options: ISearchOptions | undefined, direction: 1 | -1): boolean {
    if (!term) {
      this.clearDecorations();
      return false;
    }

    this.moveAnchor(this.takeDroppedRows());
    const sameTerm = term === this.lastTerm;
    let matcher: (line: string) => SearchMatchSpan[];
    try {
      matcher = this.buildMatcher(term, options);
    } catch {
      // Regex construction failed: this is the ONLY invalid-regex signal.
      this.activeIndex = -1;
      this.anchor = null;
      this.lastTerm = term;
      this.currentMatches = [];
      this.currentIsPartial = false;
      this.deps.setHighlights([], -1);
      this.resultEmitter.fire({
        resultIndex: -1,
        resultCount: 0,
        invalidRegex: true,
        isPartial: false,
      });
      return false;
    }

    const { matches, isPartial } = this.scan(matcher, options?.regex ? REGEX_TEXT_ROWS : TEXT_ROWS);
    this.lastTerm = term;

    if (matches.length === 0) {
      // Valid pattern, zero matches — NOT an invalid regex.
      this.activeIndex = -1;
      this.anchor = null;
      this.currentMatches = [];
      this.currentIsPartial = isPartial;
      this.deps.setHighlights([], -1);
      this.resultEmitter.fire({
        resultIndex: -1,
        resultCount: 0,
        invalidRegex: false,
        isPartial,
      });
      return false;
    }

    // Preserve the active match across option toggles / incremental re-search:
    // if the previous anchor still exists, advance from it; otherwise start fresh.
    let nextIndex: number;
    if (sameTerm && this.anchor) {
      const anchor = this.anchor;
      const isAnchor = (m?: SearchMatch) => m?.startRow === anchor.row && m.startCol === anchor.col;
      // Two matches can start in one cell: a cell can hold several characters.
      const found = isAnchor(matches[this.activeIndex])
        ? this.activeIndex
        : matches.findIndex(isAnchor);
      nextIndex =
        found >= 0
          ? (found + direction + matches.length) % matches.length
          : direction === -1
            ? matches.length - 1
            : 0;
    } else {
      nextIndex = direction === -1 ? matches.length - 1 : 0;
    }

    this.activeIndex = nextIndex;
    this.currentMatches = matches;
    this.currentIsPartial = isPartial;
    this.anchor = { row: matches[nextIndex].startRow, col: matches[nextIndex].startCol };
    this.deps.setHighlights(matches, this.activeIndex);
    // Reveal with an ABSOLUTE row; Terminal converts to viewportY.
    this.deps.revealRow(matches[nextIndex].startRow);
    this.resultEmitter.fire({
      resultIndex: this.activeIndex,
      resultCount: matches.length,
      invalidRegex: false,
      isPartial,
    });
    return true;
  }

  private buildMatcher(
    term: string,
    options: ISearchOptions | undefined,
  ): (line: string) => SearchMatchSpan[] {
    const caseSensitive = !!options?.caseSensitive;
    const wholeWord = !!options?.wholeWord;
    if (options?.regex) {
      const flags = caseSensitive ? "g" : "gi";
      const re = new RegExp(term, flags); // throws on invalid pattern -> caught in find()
      return (line) => {
        const spans: SearchMatchSpan[] = [];
        re.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = re.exec(line)) !== null) {
          if (m[0].length === 0) {
            re.lastIndex++;
            continue;
          }
          const end = m.index + m[0].length;
          if (!wholeWord || this.isWholeWord(line, m.index, end)) {
            spans.push({ start: m.index, end });
          }
        }
        return spans;
      };
    }

    const needle = caseSensitive ? term : term.toLowerCase();
    return (line) => {
      const hay = caseSensitive ? line : line.toLowerCase();
      const offsets = hay.length === line.length ? undefined : lowerCaseOffsets(line);
      const spans: SearchMatchSpan[] = [];
      let from = 0;
      for (;;) {
        const idx = hay.indexOf(needle, from);
        if (idx === -1) break;
        const last = idx + needle.length - 1;
        const start = offsets ? offsets[idx] : idx;
        const end = (offsets ? offsets[last] : last) + 1;
        if (!wholeWord || this.isWholeWord(line, start, end)) {
          spans.push({ start, end });
        }
        from = idx + 1;
      }
      return spans;
    };
  }

  private isWholeWord(line: string, start: number, end: number): boolean {
    // Two code units, because a character can take that many.
    return (
      !WORD_BEFORE.test(line.slice(Math.max(0, start - 2), start)) &&
      !WORD_AFTER.test(line.slice(end, end + 2))
    );
  }

  /**
   * Scan the addressable buffer for the matcher. SCREEN rows (absolute range
   * [sb, sb+rows)) are read via buffer.getLine, which hits the always-resident
   * screen path. SCROLLBACK rows ([0, sb)) are read via peekScrollbackLine,
   * which returns null (and is skipped) for rows not yet paged in — so the
   * incremental scan never triggers a producer fetch. Explicit prefetch fills the
   * source's bounded resident budget before a submitted search.
   */
  private scan(
    matcher: (line: string) => SearchMatchSpan[],
    textRows: typeof TEXT_ROWS,
  ): {
    matches: SearchMatch[];
    isPartial: boolean;
  } {
    const buffer = this.deps.getBuffer();
    const { rows } = this.deps.getDimensions();
    // Alt-screen-aware: the alternate buffer has no scrollback, so addressable
    // rows are 0..rows-1 there; on the normal screen they are 0..sb+rows-1.
    const sb = this.deps.isAlternateScreen() ? 0 : this.deps.getScrollbackLength();
    const matches: SearchMatch[] = [];
    const scrollbackStart = Math.max(
      0,
      sb - TERMINAL_RESOURCE_LIMITS.maxSearchScrollbackRowsPerScan,
    );
    let isPartial = scrollbackStart > 0;

    let line: SearchRow[] = [];
    let length = 0;
    // Rows before this one have been searched for the start of a match.
    let nextRow = scrollbackStart;
    const search = (endRow: number, keep = 0) => {
      this.collect(matcher, line, nextRow, endRow, matches);
      nextRow = endRow;
      line = keep > 0 ? line.slice(-keep) : [];
      length = line.reduce((sum, row) => sum + row.content.text.length, 0);
    };
    const add = (row: SearchRow, continues: boolean) => {
      const { content } = row;
      const isCut = content.text.length > textRows.length;
      if (isCut) {
        isPartial = true;
        content.text = content.text.slice(0, textRows.length);
      }
      line.push(row);
      length += content.text.length;
      if (!continues || isCut) {
        search(row.row + 1);
      } else if (line.length > textRows.max || length > textRows.length) {
        const overlap = Math.min(textRows.overlap, line.length >> 1);
        // The row before the next one tells whether a word starts there.
        search(row.row + 1 - overlap, overlap + 1);
      }
    };

    let screenLine = buffer.getLine(sb);

    // Scrollback rows: resident-only (peek). Not-yet-paged rows are skipped.
    // Oversized custom rings scan the newest bounded window; isPartial makes
    // both non-residency and rows outside that window explicit to callers.
    for (let row = scrollbackStart; row < sb; row++) {
      const cells = this.deps.peekScrollbackLine(row);
      if (!cells) {
        isPartial = true;
        if (line.length > 0) search(row);
        continue;
      }
      const continues =
        row + 1 < sb ? this.deps.isScrollbackRowWrapped(row + 1) : !!screenLine?.isWrapped;
      const content = cellsToRowText(cells, continues, (col) =>
        this.deps.getScrollbackGraphemeString?.(row, col),
      );
      add({ row, content, cellWidth: (col) => cells[col]?.width ?? 1 }, continues);
    }

    // Screen rows: absolute [sb, sb+rows). buffer.getLine on the normal screen
    // maps these to the live grid (always resident); on the alternate screen
    // sb=0 so this is rows 0..rows-1.
    for (let i = 0; i < rows; i++) {
      const row = sb + i;
      const current = screenLine;
      screenLine = i + 1 < rows ? buffer.getLine(row + 1) : undefined;
      if (!current) {
        isPartial = true;
        continue;
      }
      const continues = !!screenLine?.isWrapped;
      const content = bufferLineToRowText(current, {
        trimRight: continues,
        // Without this check, a cell that was never written reads as a written space.
        cellText: (col, cell) =>
          (cell.getChars() && this.deps.getGraphemeString?.(i, col)) || undefined,
      });
      add({ row, content, cellWidth: (col) => current.getCell(col)?.getWidth() ?? 1 }, continues);
    }
    return { matches, isPartial };
  }

  /** Adds the matches in the joined `line` that start in the rows from `startRow` up to `endRow`. */
  private collect(
    matcher: (line: string) => SearchMatchSpan[],
    line: SearchRow[],
    startRow: number,
    endRow: number,
    out: SearchMatch[],
  ): void {
    const text =
      line.length === 1 ? line[0].content.text : line.map((row) => row.content.text).join("");
    let first = 0;
    let firstOffset = 0;
    for (const span of matcher(text)) {
      while (span.start >= firstOffset + line[first].content.text.length) {
        firstOffset += line[first++].content.text.length;
      }
      if (line[first].row < startRow) continue;
      if (line[first].row >= endRow) break;
      let last = first;
      let lastOffset = firstOffset;
      while (span.end > lastOffset + line[last].content.text.length) {
        lastOffset += line[last++].content.text.length;
      }
      const lastCol = line[last].content.columns[span.end - 1 - lastOffset];
      out.push({
        startRow: line[first].row,
        startCol: line[first].content.columns[span.start - firstOffset],
        endRow: line[last].row,
        endCol: lastCol + Math.max(1, line[last].cellWidth(lastCol)),
      });
    }
  }
}

/** The offset in `line` for each UTF-16 code unit of its lowercase form, which can be longer. */
function lowerCaseOffsets(line: string): number[] {
  const offsets: number[] = [];
  let offset = 0;
  for (const char of line) {
    const { length } = char.toLowerCase();
    for (let i = 0; i < length; i++) offsets.push(offset + Math.min(i, char.length - 1));
    offset += char.length;
  }
  return offsets;
}

/**
 * Render a resident scrollback row (raw cells) with one UTF-16-to-cell
 * mapping entry per code unit. Empty cells remain spaces, zero-width spacer
 * cells are skipped, and page-local grapheme clusters are resolved by callback.
 * `trimRight` leaves out the cells at the end that were never written.
 */
function cellsToRowText(
  cells: TerminalCell[],
  trimRight: boolean,
  getGrapheme: (column: number) => string | undefined,
): TerminalRowText {
  let text = "";
  const columns: number[] = [];
  let end = cells.length;
  if (trimRight) while (end > 0 && cells[end - 1].codepoint === 0) end--;
  for (let col = 0; col < end; col++) {
    const cell = cells[col];
    if (cell.width === 0) continue;
    const cp = cell.codepoint;
    const chars =
      (cell.grapheme_len > 0 ? getGrapheme(col) : undefined) ||
      (cp === 0
        ? " "
        : cp < 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)
          ? "�"
          : String.fromCodePoint(cp));
    text += chars;
    for (let i = 0; i < chars.length; i++) columns.push(col);
  }
  return { text, columns };
}
