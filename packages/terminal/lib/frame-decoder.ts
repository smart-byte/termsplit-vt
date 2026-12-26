import {
  BINARY_CELL_WORDS,
  BINARY_ROW_META_WORDS,
  FRAME_SCHEMA_VERSION,
  type CellColor,
  type FrameUpdate,
  type WireCell,
} from "./types/frame";
import { TERMINAL_RUNTIME_LIMITS } from "./runtime-validation";

/** Fixed upper bounds applied before a frame can mutate renderer state. */
export const FRAME_DECODE_LIMITS = Object.freeze({
  maxViewportRows: TERMINAL_RUNTIME_LIMITS.maxRows,
  maxRowCells: TERMINAL_RUNTIME_LIMITS.maxCols,
  maxFrameCells: TERMINAL_RUNTIME_LIMITS.maxGridCells,
  maxDirtyRows: TERMINAL_RUNTIME_LIMITS.maxRows,
  maxScrollbackRows: TERMINAL_RUNTIME_LIMITS.maxScrollbackRows,
  maxHyperlinks: 4_096,
  maxUriCodeUnits: 16_384,
  maxHyperlinkCodeUnits: 1_048_576,
  maxGraphemes: 131_072,
  maxGraphemeCodeUnits: 1_024,
  maxGraphemeCodeUnitsTotal: 2_097_152,
  maxGraphicsPlacements: 4_096,
  maxTitleCodeUnits: 8_192,
  maxIdentityCodeUnits: 256,
  maxTraceIdCodeUnits: 256,
});

/** Why a frame was rejected. The decoder raises a `FrameDecodeError` with one of these codes and no content. */
export type FrameDecodeErrorCode =
  | "unsupported_version"
  | "invalid_shape"
  | "invalid_value"
  | "limit_exceeded"
  | "dimension_mismatch"
  | "reference_out_of_range"
  | "apply_failed";

/** A stable, content-free protocol failure suitable for host diagnostics. */
export class FrameDecodeError extends Error {
  /** `path` names the field that failed; the message carries no frame content. */
  constructor(
    public readonly code: FrameDecodeErrorCode,
    public readonly path: string,
    message: string,
  ) {
    super(message);
    this.name = "FrameDecodeError";
  }
}

/** What the frame decoder knows about the current screen, so that it can check a frame against it. Every field is optional. */
export interface FrameDecodeContext {
  /** Current active-grid dimensions, used to validate Incremental rows atomically. */
  readonly rows?: number;
  /** Columns of the current active grid; see `rows`. */
  readonly cols?: number;
}

type UnknownRecord = Record<string, unknown>;

function fail(code: FrameDecodeErrorCode, path: string, detail: string): never {
  throw new FrameDecodeError(code, path, `${path}: ${detail}`);
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(value: unknown, path: string): UnknownRecord {
  if (!isRecord(value)) fail("invalid_shape", path, "expected an object");
  return value;
}

function array(value: unknown, path: string, maxLength: number): unknown[] {
  if (!Array.isArray(value)) fail("invalid_shape", path, "expected an array");
  if (value.length > maxLength) {
    fail("limit_exceeded", path, `contains more than ${maxLength} entries`);
  }
  return value;
}

function integer(value: unknown, path: string, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) {
    fail("invalid_value", path, `expected an integer in [${min}, ${max}]`);
  }
  return value as number;
}

function boolean(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") fail("invalid_value", path, "expected a boolean");
  return value;
}

function string(value: unknown, path: string, maxCodeUnits: number, allowEmpty = true): string {
  if (typeof value !== "string") fail("invalid_value", path, "expected a string");
  if (!allowEmpty && value.length === 0) fail("invalid_value", path, "must not be empty");
  if (value.length > maxCodeUnits) {
    fail("limit_exceeded", path, `contains more than ${maxCodeUnits} UTF-16 code units`);
  }
  return value;
}

function hasOwn(value: UnknownRecord, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function optionalInteger(
  value: unknown,
  path: string,
  min: number,
  max: number,
): number | undefined {
  return value === undefined ? undefined : integer(value, path, min, max);
}

function rgb(value: unknown, path: string): void {
  const channels = array(value, path, 3);
  if (channels.length !== 3) fail("invalid_shape", path, "expected exactly three channels");
  for (let index = 0; index < channels.length; index++) {
    integer(channels[index], `${path}[${index}]`, 0, 255);
  }
}

function cellColor(value: unknown, path: string): asserts value is CellColor {
  if (value === "Default") return;
  const tagged = record(value, path);
  const palette = hasOwn(tagged, "Palette");
  const rgbColor = hasOwn(tagged, "Rgb");
  if (palette === rgbColor) {
    fail("invalid_shape", path, "expected exactly one of Palette or Rgb");
  }
  if (palette) {
    integer(tagged.Palette, `${path}.Palette`, 0, 255);
  } else {
    rgb(tagged.Rgb, `${path}.Rgb`);
  }
}

// The success path runs once per cell. Build diagnostic paths only for a failing cell;
// otherwise a full viewport allocates tens of thousands of strings just to discard them.
// The detailed validator below remains the authority for error codes and paths.
function isIntegerInRange(value: unknown, min: number, max: number): boolean {
  return Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max;
}

function isCellColor(value: unknown): boolean {
  if (value === "Default") return true;
  if (!isRecord(value)) return false;
  const palette = hasOwn(value, "Palette");
  const rgbColor = hasOwn(value, "Rgb");
  if (palette === rgbColor) return false;
  if (palette) return isIntegerInRange(value.Palette, 0, 255);
  const channels = value.Rgb;
  return (
    Array.isArray(channels) &&
    channels.length === 3 &&
    isIntegerInRange(channels[0], 0, 255) &&
    isIntegerInRange(channels[1], 0, 255) &&
    isIntegerInRange(channels[2], 0, 255)
  );
}

/** @internal */
export function isWireCell(value: unknown, graphemeTableLength: number): value is WireCell {
  if (!isRecord(value)) return false;
  const cp = value.codepoint;
  const gi = value.grapheme_idx;
  return (
    isIntegerInRange(cp, 0, 0x10ffff) &&
    !((cp as number) >= 0xd800 && (cp as number) <= 0xdfff) &&
    isCellColor(value.fg) &&
    isCellColor(value.bg) &&
    isIntegerInRange(value.flags, 0, 0xffff) &&
    isIntegerInRange(value.width, 0, 2) &&
    isIntegerInRange(value.hyperlink_id, 0, 0xffffffff) &&
    isIntegerInRange(gi, 0, 0xffffffff) &&
    (gi === 0 || (gi as number) < graphemeTableLength) &&
    (value.ul === undefined || isCellColor(value.ul))
  );
}

/** @internal */
export function validateWireCell(
  value: unknown,
  path: string,
  graphemeTableLength: number,
): asserts value is WireCell {
  const cell = record(value, path);
  const codepoint = integer(cell.codepoint, `${path}.codepoint`, 0, 0x10ffff);
  if (codepoint >= 0xd800 && codepoint <= 0xdfff) {
    fail("invalid_value", `${path}.codepoint`, "must be a Unicode scalar value");
  }
  cellColor(cell.fg, `${path}.fg`);
  cellColor(cell.bg, `${path}.bg`);
  integer(cell.flags, `${path}.flags`, 0, 0xffff);
  integer(cell.width, `${path}.width`, 0, 2);
  integer(cell.hyperlink_id, `${path}.hyperlink_id`, 0, 0xffffffff);
  const graphemeIndex = integer(cell.grapheme_idx, `${path}.grapheme_idx`, 0, 0xffffffff);
  if (graphemeIndex >= graphemeTableLength && graphemeIndex !== 0) {
    fail(
      "reference_out_of_range",
      `${path}.grapheme_idx`,
      "does not reference this frame's grapheme table",
    );
  }
  if (cell.ul !== undefined) cellColor(cell.ul, `${path}.ul`);
}

function row(
  value: unknown,
  path: string,
  graphemeTableLength: number,
  expectedCols?: number,
): number {
  const frameRow = record(value, path);
  boolean(frameRow.wrapped, `${path}.wrapped`);
  optionalInteger(frameRow.semantic, `${path}.semantic`, 0, 2);
  const cells = array(frameRow.cells, `${path}.cells`, FRAME_DECODE_LIMITS.maxRowCells);
  if (expectedCols !== undefined && cells.length !== expectedCols) {
    fail(
      "dimension_mismatch",
      `${path}.cells`,
      `contains ${cells.length} cells; expected ${expectedCols}`,
    );
  }
  for (let col = 0; col < cells.length; col++) {
    if (!isWireCell(cells[col], graphemeTableLength)) {
      validateWireCell(cells[col], `${path}.cells[${col}]`, graphemeTableLength);
    }
  }
  return cells.length;
}

/** @internal */
export function validateGraphemeTable(value: unknown, path: string): number {
  if (value === undefined) return 0;
  const graphemes = array(value, path, FRAME_DECODE_LIMITS.maxGraphemes);
  let codeUnits = 0;
  for (let index = 0; index < graphemes.length; index++) {
    const cluster = string(
      graphemes[index],
      `${path}[${index}]`,
      FRAME_DECODE_LIMITS.maxGraphemeCodeUnits,
    );
    codeUnits += cluster.length;
    if (codeUnits > FRAME_DECODE_LIMITS.maxGraphemeCodeUnitsTotal) {
      fail(
        "limit_exceeded",
        path,
        `contains more than ${FRAME_DECODE_LIMITS.maxGraphemeCodeUnitsTotal} UTF-16 code units`,
      );
    }
  }
  return graphemes.length;
}

/** @internal */
export function validateHyperlinkTable(value: unknown, path: string): void {
  const entries = array(value, path, FRAME_DECODE_LIMITS.maxHyperlinks);
  const ids = entries.length > 1 ? new Set<number>() : undefined;
  let codeUnits = 0;
  for (let index = 0; index < entries.length; index++) {
    const entryPath = `${path}[${index}]`;
    const entry = record(entries[index], entryPath);
    const id = integer(entry.id, `${entryPath}.id`, 0, 0xffffffff);
    if (ids?.has(id)) {
      fail("invalid_value", `${entryPath}.id`, "duplicates an earlier hyperlink id");
    }
    ids?.add(id);
    const uri = string(entry.uri, `${entryPath}.uri`, FRAME_DECODE_LIMITS.maxUriCodeUnits);
    codeUnits += uri.length;
    if (codeUnits > FRAME_DECODE_LIMITS.maxHyperlinkCodeUnits) {
      fail(
        "limit_exceeded",
        path,
        `contains more than ${FRAME_DECODE_LIMITS.maxHyperlinkCodeUnits} URI code units`,
      );
    }
  }
}

function cursor(frame: UnknownRecord): void {
  const value = record(frame.cursor, "frame.cursor");
  integer(value.x, "frame.cursor.x", 0, 0xffff);
  integer(value.y, "frame.cursor.y", 0, 0xffff);
  boolean(value.visible, "frame.cursor.visible");
  boolean(value.blinking, "frame.cursor.blinking");
  if (value.follows_defaults !== undefined) {
    boolean(value.follows_defaults, "frame.cursor.follows_defaults");
  }
  if (value.shape !== "Block" && value.shape !== "Bar" && value.shape !== "Underline") {
    fail("invalid_value", "frame.cursor.shape", "expected Block, Bar, or Underline");
  }
}

function colorOverrides(frame: UnknownRecord): void {
  if (frame.color_overrides === undefined) return;
  const overrides = record(frame.color_overrides, "frame.color_overrides");
  const palette = array(overrides.palette, "frame.color_overrides.palette", 256);
  const indices = new Set<number>();
  for (let index = 0; index < palette.length; index++) {
    const path = `frame.color_overrides.palette[${index}]`;
    const entry = array(palette[index], path, 2);
    if (entry.length !== 2) fail("invalid_shape", path, "expected [index, rgb]");
    const paletteIndex = integer(entry[0], `${path}[0]`, 0, 255);
    if (indices.has(paletteIndex)) {
      fail("invalid_value", `${path}[0]`, "duplicates an earlier palette index");
    }
    indices.add(paletteIndex);
    rgb(entry[1], `${path}[1]`);
  }
  if (overrides.fg !== null) rgb(overrides.fg, "frame.color_overrides.fg");
  if (overrides.bg !== null) rgb(overrides.bg, "frame.color_overrides.bg");
  if (overrides.cursor !== undefined && overrides.cursor !== null) {
    rgb(overrides.cursor, "frame.color_overrides.cursor");
  }
}

function tupleIntegers(value: unknown, path: string, length: number, max: number): void {
  const tuple = array(value, path, length);
  if (tuple.length !== length) fail("invalid_shape", path, `expected ${length} entries`);
  for (let index = 0; index < tuple.length; index++) {
    integer(tuple[index], `${path}[${index}]`, 0, max);
  }
}

function graphics(frame: UnknownRecord): void {
  if (frame.graphics === undefined) return;
  const placements = array(
    frame.graphics,
    "frame.graphics",
    FRAME_DECODE_LIMITS.maxGraphicsPlacements,
  );
  for (let index = 0; index < placements.length; index++) {
    const path = `frame.graphics[${index}]`;
    const placement = record(placements[index], path);
    integer(placement.image_id, `${path}.image_id`, 0, 0xffffffff);
    integer(placement.row, `${path}.row`, -0x80000000, 0x7fffffff);
    integer(placement.col, `${path}.col`, 0, 0xffff);
    integer(placement.cols, `${path}.cols`, 0, 0xffff);
    integer(placement.rows, `${path}.rows`, 0, 0xffff);
    integer(placement.z, `${path}.z`, -0x80000000, 0x7fffffff);
    if (placement.src !== undefined) tupleIntegers(placement.src, `${path}.src`, 4, 0xffffffff);
    if (placement.off !== undefined) tupleIntegers(placement.off, `${path}.off`, 2, 0xffff);
  }
}

function isPackedColorValid(packed: number): boolean {
  const tag = packed >>> 24;
  if (tag === 0) return packed === 0;
  if (tag === 1) return (packed & 0x00ffff00) === 0;
  return tag === 2;
}

function binaryPayload(
  frame: UnknownRecord,
  rawBinary: unknown,
  graphemeTableLength: number,
  context: FrameDecodeContext,
  strictDimensions: boolean,
): void {
  const bin = record(rawBinary, "frame.payload.Binary");
  const kind = integer(bin.kind, "frame.payload.Binary.kind", 0, 2);
  const maxRows =
    kind === 0 ? FRAME_DECODE_LIMITS.maxViewportRows : FRAME_DECODE_LIMITS.maxDirtyRows;
  const rowCount = integer(bin.row_count, "frame.payload.Binary.row_count", 0, maxRows);
  const totalCells = integer(
    bin.total_cells,
    "frame.payload.Binary.total_cells",
    0,
    FRAME_DECODE_LIMITS.maxFrameCells,
  );
  if (
    !(bin.row_meta instanceof Uint32Array) ||
    bin.row_meta.length !== rowCount * BINARY_ROW_META_WORDS
  ) {
    fail(
      "invalid_shape",
      "frame.payload.Binary.row_meta",
      "expected Uint32Array matching row_count",
    );
  }
  if (!(bin.cells instanceof Uint32Array) || bin.cells.length !== totalCells * BINARY_CELL_WORDS) {
    fail(
      "invalid_shape",
      "frame.payload.Binary.cells",
      "expected Uint32Array matching total_cells",
    );
  }

  let scrollOffset = 0;
  if (kind === 2) {
    const base = integer(
      bin.base_sequence,
      "frame.payload.Binary.base_sequence",
      1,
      Number.MAX_SAFE_INTEGER,
    );
    if (base >= (frame.sequence as number)) {
      fail("invalid_value", "frame.payload.Binary.base_sequence", "must precede this frame");
    }
    scrollOffset = integer(
      bin.offset,
      "frame.payload.Binary.offset",
      1,
      FRAME_DECODE_LIMITS.maxViewportRows - 1,
    );
    if (context.rows !== undefined && scrollOffset >= context.rows) {
      fail("dimension_mismatch", "frame.payload.Binary.offset", "must preserve at least one row");
    }
  }

  const rowMeta = bin.row_meta;
  const cells = bin.cells;
  const expectedRows = context.rows;
  const expectedCols =
    kind !== 0 && (strictDimensions || kind === 2) && context.cols && context.cols > 0
      ? context.cols
      : undefined;
  let fullCols: number | undefined;
  let countedCells = 0;
  const seenRows = kind !== 0 && (rowCount > 1 || kind === 2) ? new Set<number>() : undefined;

  for (let i = 0; i < rowCount; i++) {
    const w0 = rowMeta[i * 2];
    const w1 = rowMeta[i * 2 + 1];
    const y = w0 & 0xffff;
    const cols = w0 >>> 16;
    const semantic = (w1 >>> 8) & 0xff;
    if ((w1 & ~0xff01) !== 0 || semantic > 2) {
      fail("invalid_value", `frame.payload.Binary.row_meta[${i}]`, "invalid row metadata flags");
    }
    if (cols > FRAME_DECODE_LIMITS.maxRowCells) {
      fail(
        "limit_exceeded",
        `frame.payload.Binary.row_meta[${i}]`,
        `contains more than ${FRAME_DECODE_LIMITS.maxRowCells} cells`,
      );
    }
    if (kind === 0) {
      if (y !== i) {
        fail("invalid_value", `frame.payload.Binary.row_meta[${i}]`, "full row y index mismatch");
      }
      if (strictDimensions && fullCols !== undefined && cols !== fullCols) {
        fail(
          "dimension_mismatch",
          `frame.payload.Binary.row_meta[${i}]`,
          `contains ${cols} cells; expected ${fullCols}`,
        );
      }
      fullCols ??= cols;
    } else {
      if (y >= FRAME_DECODE_LIMITS.maxViewportRows) {
        fail("invalid_value", `frame.payload.Binary.row_meta[${i}]`, "row y out of bounds");
      }
      if (seenRows?.has(y)) {
        fail(
          "invalid_value",
          `frame.payload.Binary.row_meta[${i}]`,
          "duplicates an earlier dirty row",
        );
      }
      seenRows?.add(y);
      if (expectedRows !== undefined && y >= expectedRows) {
        fail(
          "dimension_mismatch",
          `frame.payload.Binary.row_meta[${i}]`,
          `falls outside the ${expectedRows}-row active grid`,
        );
      }
      if (expectedCols !== undefined && cols !== expectedCols) {
        fail(
          "dimension_mismatch",
          `frame.payload.Binary.row_meta[${i}]`,
          `contains ${cols} cells; expected ${expectedCols}`,
        );
      }
    }
    countedCells += cols;
  }

  if (countedCells !== totalCells) {
    fail(
      "invalid_value",
      "frame.payload.Binary.total_cells",
      "cell count does not match row headers",
    );
  }
  if (kind === 2 && expectedRows !== undefined) {
    for (let y = expectedRows - scrollOffset; y < expectedRows; y++) {
      if (!seenRows?.has(y)) {
        fail("invalid_value", "frame.payload.Binary.row_meta", "must replace every exposed row");
      }
    }
  }

  for (let i = 0, base = 0; i < totalCells; i++, base += BINARY_CELL_WORDS) {
    const cp = cells[base];
    if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
      fail("invalid_value", `frame.payload.Binary.cells[${i}].codepoint`, "invalid Unicode scalar");
    }
    if (
      !isPackedColorValid(cells[base + 1]) ||
      !isPackedColorValid(cells[base + 2]) ||
      !isPackedColorValid(cells[base + 3])
    ) {
      fail("invalid_value", `frame.payload.Binary.cells[${i}].color`, "invalid packed cell color");
    }
    if (cells[base + 4] >>> 16 > 2) {
      fail("invalid_value", `frame.payload.Binary.cells[${i}].width`, "expected width in [0, 2]");
    }
    const gi = cells[base + 6];
    if (gi !== 0 && gi >= graphemeTableLength) {
      fail(
        "reference_out_of_range",
        `frame.payload.Binary.cells[${i}].grapheme_idx`,
        "does not reference this frame's grapheme table",
      );
    }
  }
}

function payload(
  frame: UnknownRecord,
  count: number,
  context: FrameDecodeContext,
  strictDimensions: boolean,
): void {
  const value = record(frame.payload, "frame.payload");
  const hasFull = hasOwn(value, "Full");
  const hasIncremental = hasOwn(value, "Incremental");
  const hasScroll = hasOwn(value, "Scroll");
  const hasBinary = hasOwn(value, "Binary");
  if (Number(hasFull) + Number(hasIncremental) + Number(hasScroll) + Number(hasBinary) !== 1) {
    fail(
      "invalid_shape",
      "frame.payload",
      "expected exactly one of Full, Incremental, Scroll, or Binary",
    );
  }
  if (hasBinary) {
    binaryPayload(frame, value.Binary, count, context, strictDimensions);
    return;
  }
  const scroll = hasScroll ? record(value.Scroll, "frame.payload.Scroll") : undefined;
  let scrollOffset = 0;
  if (scroll) {
    const base = integer(
      scroll.base_sequence,
      "frame.payload.Scroll.base_sequence",
      1,
      Number.MAX_SAFE_INTEGER,
    );
    if (base >= (frame.sequence as number))
      fail("invalid_value", "frame.payload.Scroll.base_sequence", "must precede this frame");
    scrollOffset = integer(
      scroll.offset,
      "frame.payload.Scroll.offset",
      1,
      FRAME_DECODE_LIMITS.maxViewportRows - 1,
    );
    if (context.rows !== undefined && scrollOffset >= context.rows)
      fail("dimension_mismatch", "frame.payload.Scroll.offset", "must preserve at least one row");
  }

  let totalCells = 0;
  if (hasFull) {
    const rows = array(value.Full, "frame.payload.Full", FRAME_DECODE_LIMITS.maxViewportRows);
    let cols: number | undefined;
    for (let index = 0; index < rows.length; index++) {
      const rowCells = row(
        rows[index],
        `frame.payload.Full[${index}]`,
        count,
        strictDimensions ? cols : undefined,
      );
      cols ??= rowCells;
      totalCells += rowCells;
      if (totalCells > FRAME_DECODE_LIMITS.maxFrameCells) {
        fail(
          "limit_exceeded",
          "frame.payload.Full",
          `contains more than ${FRAME_DECODE_LIMITS.maxFrameCells} cells`,
        );
      }
    }
    return;
  }

  const rowsPath = scroll ? "frame.payload.Scroll.rows" : "frame.payload.Incremental";
  const rows = array(
    scroll ? scroll.rows : value.Incremental,
    rowsPath,
    FRAME_DECODE_LIMITS.maxDirtyRows,
  );
  const seenRows = rows.length > 1 || scroll ? new Set<number>() : undefined;
  const expectedRows = context.rows !== undefined ? context.rows : undefined;
  const expectedCols =
    (strictDimensions || scroll) && context.cols && context.cols > 0 ? context.cols : undefined;
  for (let index = 0; index < rows.length; index++) {
    const path = `${rowsPath}[${index}]`;
    const dirty = record(rows[index], path);
    const y = integer(dirty.y, `${path}.y`, 0, FRAME_DECODE_LIMITS.maxViewportRows - 1);
    if (seenRows?.has(y)) fail("invalid_value", `${path}.y`, "duplicates an earlier dirty row");
    seenRows?.add(y);
    if (expectedRows !== undefined && y >= expectedRows) {
      fail("dimension_mismatch", `${path}.y`, `falls outside the ${expectedRows}-row active grid`);
    }
    const rowCells = row(dirty, path, count, expectedCols);
    totalCells += rowCells;
    if (totalCells > FRAME_DECODE_LIMITS.maxFrameCells) {
      fail(
        "limit_exceeded",
        rowsPath,
        `contains more than ${FRAME_DECODE_LIMITS.maxFrameCells} cells`,
      );
    }
  }
  if (scroll && expectedRows !== undefined) {
    for (let y = expectedRows - scrollOffset; y < expectedRows; y++) {
      if (!seenRows?.has(y))
        fail("invalid_value", "frame.payload.Scroll.rows", "must replace every exposed row");
    }
  }
}

/**
 * Validate an unknown frame completely before it is applied. The returned
 * object is the original wire object (no cloning/JSON pass); callers may then
 * normalize it into renderer state knowing every nested field is bounded.
 */
export function decodeFrameUpdate(value: unknown, context: FrameDecodeContext = {}): FrameUpdate {
  const frame = record(value, "frame");
  const version = integer(frame.schema_version ?? 0, "frame.schema_version", 0, 0xffff);
  if (version !== 0 && version !== FRAME_SCHEMA_VERSION) {
    fail(
      "unsupported_version",
      "frame.schema_version",
      `supports only version ${FRAME_SCHEMA_VERSION} and frames without a version`,
    );
  }

  const currentSchema = version === FRAME_SCHEMA_VERSION;
  if (frame.session_id !== undefined || currentSchema) {
    string(
      frame.session_id,
      "frame.session_id",
      FRAME_DECODE_LIMITS.maxIdentityCodeUnits,
      !currentSchema,
    );
  }
  if (frame.stream_epoch !== undefined || currentSchema) {
    string(
      frame.stream_epoch,
      "frame.stream_epoch",
      FRAME_DECODE_LIMITS.maxIdentityCodeUnits,
      !currentSchema,
    );
  }

  integer(frame.sequence, "frame.sequence", 1, Number.MAX_SAFE_INTEGER);
  cursor(frame);
  integer(frame.modes, "frame.modes", 0, 0xffffffff);
  optionalInteger(
    frame.scrollback_total,
    "frame.scrollback_total",
    0,
    FRAME_DECODE_LIMITS.maxScrollbackRows,
  );
  optionalInteger(
    frame.scrollback_revision,
    "frame.scrollback_revision",
    0,
    Number.MAX_SAFE_INTEGER,
  );
  optionalInteger(frame.scrollback_origin, "frame.scrollback_origin", 0, Number.MAX_SAFE_INTEGER);
  optionalInteger(frame.scrollback_epoch, "frame.scrollback_epoch", 0, Number.MAX_SAFE_INTEGER);
  validateHyperlinkTable(frame.hyperlinks, "frame.hyperlinks");
  const count = validateGraphemeTable(frame.graphemes, "frame.graphemes");
  colorOverrides(frame);
  graphics(frame);
  if (frame.title !== undefined) {
    string(frame.title, "frame.title", FRAME_DECODE_LIMITS.maxTitleCodeUnits);
  }
  if (frame.input_trace_id !== undefined) {
    string(frame.input_trace_id, "frame.input_trace_id", FRAME_DECODE_LIMITS.maxTraceIdCodeUnits);
  }
  optionalInteger(frame.input_to_output_ms, "frame.input_to_output_ms", 0, Number.MAX_SAFE_INTEGER);
  optionalInteger(frame.input_to_frame_ms, "frame.input_to_frame_ms", 0, Number.MAX_SAFE_INTEGER);
  payload(frame, count, context, currentSchema);

  return frame as unknown as FrameUpdate;
}
