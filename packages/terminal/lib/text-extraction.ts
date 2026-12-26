import type { IBuffer, IBufferCell, IBufferLine, IBufferRange } from "./interfaces";
import type { FrameUpdate, WireCell } from "./types/frame";

/** The text of one row, with the buffer column of each character. */
export interface TerminalRowText {
  /** The text of the row. */
  text: string;
  /** Buffer column for each UTF-16 code unit in `text`. */
  columns: number[];
}

/**
 * One physical row of a logical (soft-wrapped) line: its row `y` and where its text starts in the
 * logical text.
 */
export interface LogicalRowSegment {
  /** Row of the physical row that the segment comes from. */
  y: number;
  /** The text of the physical row. */
  text: string;
  /** Offset of the segment in the logical text, in UTF-16 code units. */
  startIndex: number;
  /** End of the segment in the logical text, in UTF-16 code units. */
  endIndex: number;
  /** Buffer column for each UTF-16 code unit in `text`. */
  columns: number[];
}

/** The text of a logical line that spans soft-wrapped rows, with one segment per physical row. */
export interface LogicalRowText {
  /** The joined text of all rows. */
  text: string;
  /** One segment per physical row, in order. */
  segments: LogicalRowSegment[];
}

/** Options of the row-text functions. Every field is optional. */
export interface RowTextOptions {
  /** String used for empty/null cells. Defaults to one blank column. */
  emptyCell?: string;
  /**
   * Trim trailing never-written (null) cells while preserving column mapping.
   * Typed trailing spaces are real content and survive the trim — dropping
   * them would fuse adjacent tokens when soft-wrapped rows are joined.
   * Defaults to true.
   */
  trimRight?: boolean;
  /** Skip spacer cells with width 0. Defaults to true. */
  skipZeroWidth?: boolean;
  /** Optional full-cell text resolver for grapheme clusters. Return undefined
   *  to fall back to IBufferCell.getChars(). */
  cellText?: (column: number, cell: IBufferCell) => string | undefined;
}

/** Options of `frameToVisibleText()`. Every field is optional. */
export interface FrameTextOptions extends RowTextOptions {
  /**
   * Join rows marked as soft-wrap continuations to the preceding emitted row.
   * Useful for regex-like consumers that operate on logical lines rather than
   * physical terminal rows.
   */
  joinWrappedRows?: boolean;
}

/** Options of `joinSoftWrappedRows()`. Every field is optional. */
export interface JoinSoftWrappedRowsOptions {
  /** Drop leading blanks from continuation rows before joining. */
  stripLeadingBlanksOnContinuation?: boolean;
  /** Return null rather than constructing text beyond this limit. */
  maxTextLength?: number;
}

/** Options of `collectSoftWrappedBufferLine()`. Every field is optional. */
export interface CollectSoftWrappedBufferLineOptions extends JoinSoftWrappedRowsOptions {
  /** Maximum physical rows to traverse in either direction. Defaults to Infinity. */
  maxRows?: number;
}

function appendTextWithColumn(
  target: { text: string; columns: number[] },
  value: string,
  column: number,
): void {
  for (let i = 0; i < value.length; i++) {
    target.text += value[i];
    target.columns.push(column);
  }
}

function validCodepoint(codepoint: number): boolean {
  return codepoint >= 0 && codepoint <= 0x10ffff && !(codepoint >= 0xd800 && codepoint <= 0xdfff);
}

function charFromCodepoint(codepoint: number, emptyCell: string): string {
  if (codepoint === 0) return emptyCell;
  if (!validCodepoint(codepoint)) return "\uFFFD";
  return String.fromCodePoint(codepoint);
}

function trimRowTextTo(row: TerminalRowText, keepLength: number): TerminalRowText {
  if (keepLength === row.text.length) return row;
  return {
    text: row.text.slice(0, keepLength),
    columns: row.columns.slice(0, keepLength),
  };
}

/**
 * Text of one buffer line and the buffer column of each UTF-16 code unit. Empty cells become
 * `emptyCell` (a space by default); trailing never-written cells are trimmed unless `trimRight` is false.
 */
export function bufferLineToRowText(
  line: IBufferLine,
  options: RowTextOptions = {},
): TerminalRowText {
  const emptyCell = options.emptyCell ?? " ";
  const skipZeroWidth = options.skipZeroWidth ?? true;
  const row: TerminalRowText = { text: "", columns: [] };
  let contentLength = 0;

  for (let x = 0; x < line.length; x++) {
    const cell = line.getCell(x);
    if (!cell) {
      appendTextWithColumn(row, emptyCell, x);
      continue;
    }
    if (skipZeroWidth && cell.getWidth() === 0) continue;
    const chars = options.cellText?.(x, cell) ?? cell.getChars();
    appendTextWithColumn(row, chars || emptyCell, x);
    if (chars) contentLength = row.text.length;
  }

  return (options.trimRight ?? true) ? trimRowTextTo(row, contentLength) : row;
}

/**
 * Text and column map of one frame row given as wire cells. A cell with a grapheme index takes its
 * cluster from `graphemes`. The options are those of `bufferLineToRowText`.
 */
export function wireCellsToRowText(
  cells: readonly WireCell[],
  graphemes: readonly string[] = [],
  options: RowTextOptions = {},
): TerminalRowText {
  const emptyCell = options.emptyCell ?? " ";
  const skipZeroWidth = options.skipZeroWidth ?? true;
  const row: TerminalRowText = { text: "", columns: [] };
  let contentLength = 0;

  for (let x = 0; x < cells.length; x++) {
    const cell = cells[x];
    if (skipZeroWidth && cell.width === 0) continue;
    const cluster = cell.grapheme_idx > 0 ? graphemes[cell.grapheme_idx] : undefined;
    appendTextWithColumn(row, cluster ?? charFromCodepoint(cell.codepoint, emptyCell), x);
    if (cluster || cell.codepoint !== 0) contentLength = row.text.length;
  }

  return (options.trimRight ?? true) ? trimRowTextTo(row, contentLength) : row;
}

/** The row without its leading space cells. Returns the same object when there are none. */
export function stripLeadingBlanksFromRowText(row: TerminalRowText): TerminalRowText {
  let start = 0;
  while (start < row.text.length && row.text[start] === " ") start++;
  if (start === 0) return row;
  return {
    text: row.text.slice(start),
    columns: row.columns.slice(start),
  };
}

/**
 * Joins physical rows into one logical line. Each segment keeps its row number and the columns of
 * its text. Returns null when there are no rows or when the joined text would exceed `maxTextLength`.
 */
export function joinSoftWrappedRows(
  rows: ReadonlyArray<{ y: number; row: TerminalRowText }>,
  options: JoinSoftWrappedRowsOptions = {},
): LogicalRowText | null {
  const maxTextLength = options.maxTextLength ?? Infinity;
  let text = "";
  const segments: LogicalRowSegment[] = [];

  for (let i = 0; i < rows.length; i++) {
    const physical = rows[i];
    const row =
      i > 0 && options.stripLeadingBlanksOnContinuation
        ? stripLeadingBlanksFromRowText(physical.row)
        : physical.row;
    if (text.length + row.text.length > maxTextLength) return null;

    const startIndex = text.length;
    text += row.text;
    segments.push({
      y: physical.y,
      text: row.text,
      startIndex,
      endIndex: text.length,
      columns: row.columns,
    });
  }

  return segments.length > 0 ? { text, segments } : null;
}

/**
 * The logical line that contains buffer row `y`, found by walking up and down through soft-wrapped
 * rows. Returns null when row `y` does not exist, when the line spans more than `maxRows` rows, or
 * when the joined text would exceed `maxTextLength`.
 */
export function collectSoftWrappedBufferLine(
  buffer: Pick<IBuffer, "getLine">,
  y: number,
  options: CollectSoftWrappedBufferLineOptions = {},
): LogicalRowText | null {
  const maxRows = options.maxRows ?? Infinity;
  let startY = y;
  let firstLine = buffer.getLine(startY);
  if (!firstLine) return null;

  for (let rows = 1; startY > 0 && firstLine.isWrapped; rows++) {
    if (rows >= maxRows) return null;
    const previous = buffer.getLine(startY - 1);
    if (!previous) return null;
    startY -= 1;
    firstLine = previous;
  }

  const rows: Array<{ y: number; row: TerminalRowText }> = [];
  for (let currentY = startY, count = 0; count < maxRows; currentY++, count++) {
    const line = buffer.getLine(currentY);
    if (!line) break;
    rows.push({ y: currentY, row: bufferLineToRowText(line) });

    const nextLine = buffer.getLine(currentY + 1);
    if (!nextLine?.isWrapped) break;
    if (count === maxRows - 1) return null;
  }

  return joinSoftWrappedRows(rows, options);
}

/**
 * Buffer position of a UTF-16 index of the joined text, or null when no segment holds that index.
 */
export function positionForLogicalTextIndex(
  segments: readonly LogicalRowSegment[],
  index: number,
): { x: number; y: number } | null {
  for (const segment of segments) {
    if (index >= segment.startIndex && index < segment.endIndex) {
      const column = segment.columns[index - segment.startIndex];
      if (column === undefined) return null;
      return { x: column, y: segment.y };
    }
  }
  return null;
}

/**
 * Buffer range from `startIndex` up to, but not including, `endIndex`. Returns null when either end
 * is outside the segments.
 */
export function rangeForLogicalTextSpan(
  segments: readonly LogicalRowSegment[],
  startIndex: number,
  endIndex: number,
): IBufferRange | null {
  const start = positionForLogicalTextIndex(segments, startIndex);
  const end = positionForLogicalTextIndex(segments, endIndex - 1);
  if (!start || !end) return null;
  return { start, end };
}

/**
 * The visible text of a frame, one line per row, joined with newlines. With `joinWrappedRows`, a
 * soft-wrapped row continues the line before it.
 */
export function frameToVisibleText(frame: FrameUpdate, options: FrameTextOptions = {}): string {
  const graphemes = frame.graphemes ?? [];
  const lines: string[] = [];

  if ("Binary" in frame.payload) {
    const { row_count, row_meta, cells } = frame.payload.Binary;
    const emptyCell = options.emptyCell ?? " ";
    const skipZeroWidth = options.skipZeroWidth ?? true;
    const trimRight = options.trimRight !== false;
    let cellCursor = 0;
    for (let r = 0; r < row_count; r++) {
      const w0 = row_meta[r * 2];
      const w1 = row_meta[r * 2 + 1];
      const cols = w0 >>> 16;
      const wrapped = (w1 & 1) !== 0;
      let text = "";
      let contentLength = 0;
      let base = cellCursor * 7;
      for (let col = 0; col < cols; col++, base += 7) {
        const width = cells[base + 4] >>> 16;
        if (skipZeroWidth && width === 0) continue;
        const cp = cells[base];
        const gi = cells[base + 6];
        const g = gi > 0 ? graphemes[gi] : undefined;
        text += g ?? charFromCodepoint(cp, emptyCell);
        if (g || cp !== 0) contentLength = text.length;
      }
      cellCursor += cols;
      if (trimRight && contentLength !== text.length) {
        text = text.slice(0, contentLength);
      }
      if (options.joinWrappedRows && wrapped && lines.length > 0) {
        lines[lines.length - 1] += text;
      } else {
        lines.push(text);
      }
    }
    return lines.join("\n");
  }

  const rows =
    "Full" in frame.payload
      ? frame.payload.Full
      : "Incremental" in frame.payload
        ? frame.payload.Incremental
        : frame.payload.Scroll.rows;

  for (const row of rows) {
    const text = wireCellsToRowText(row.cells, graphemes, options).text;
    if (options.joinWrappedRows && row.wrapped && lines.length > 0) {
      lines[lines.length - 1] += text;
    } else {
      lines.push(text);
    }
  }

  return lines.join("\n");
}
