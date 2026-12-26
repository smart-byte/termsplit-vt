import {
  FRAME_DECODE_LIMITS,
  FrameDecodeError,
  isWireCell,
  validateGraphemeTable,
  validateHyperlinkTable,
  validateWireCell,
  type FrameDecodeErrorCode,
} from "./frame-decoder";
import type { HyperlinkEntry, WireCell } from "./types/frame";

/** Default resource ceilings for data decoded outside the frame payload. */
export const TERMINAL_RESOURCE_LIMITS = Object.freeze({
  maxImageEncodedBytes: 16 * 1024 * 1024,
  maxImageDimension: 10_000,
  maxImagePixels: 16_777_216,
  maxImageResidentBytes: 128 * 1024 * 1024,
  maxConcurrentImageDecodes: 32,
  maxResidentImages: 1_024,
  maxImageDropIds: 4_096,
  maxScrollbackPageRows: 200,
  maxScrollbackPageCells: 819_200,
  maxScrollbackCachePages: 64,
  maxScrollbackCacheCells: 2_097_152,
  maxSearchScrollbackRowsPerScan: 100_000,
  maxConcurrentScrollbackRequests: 4,
  maxScrollbackFailureEntries: 64,
  scrollbackRetryBaseMs: 250,
  scrollbackRetryMaxMs: 30_000,
});

/** Pixel format of an image in a frame: PNG-encoded, or raw RGB or RGBA pixels. */
export type ImageTransmissionFormat = "png" | "rgb" | "rgba";

/** A decoded image of a frame, with its id, size and pixel format. */
export interface DecodedImageTransmission {
  /** Id the producer gave the image. */
  readonly imageId: number;
  /** Format of `data`. */
  readonly format: ImageTransmissionFormat;
  /** Width of the image in pixels. */
  readonly width: number;
  /** Height of the image in pixels. */
  readonly height: number;
  /** The transmitted bytes, in `format`. */
  readonly data: Uint8Array;
  /** Estimated decoded bitmap residency (RGBA bytes). */
  readonly decodedBytes: number;
  /** Peak bytes retained while the browser decoder is running. */
  readonly pendingBytes: number;
}

/** A decoded page of scrollback rows of a frame. */
export interface DecodedScrollbackPage {
  /** Session the rows belong to. */
  readonly sessionId?: string;
  /** Index of the first row of the page, counted from the oldest row. */
  readonly offset?: number;
  /** Number of scrollback rows the producer holds. */
  readonly totalRows?: number;
  /** The rows, each a list of cells. */
  readonly rows: WireCell[][];
  /** Hyperlinks the cells refer to. */
  readonly hyperlinks: HyperlinkEntry[];
  /** Per row: whether the row continues the one below it. */
  readonly wrapped?: boolean[];
  /** Cluster table: a cell with `grapheme_idx` > 0 takes the entry at that index. */
  readonly graphemes?: string[];
  /** Per row: the OSC 133 semantic prompt kind. */
  readonly semantics?: number[];
  /** Number of cells in `rows`. */
  readonly cellCount: number;
  /** Origin of the scrollback the page belongs to. */
  readonly scrollbackOrigin?: number;
  /** Epoch of the scrollback the page belongs to. */
  readonly scrollbackEpoch?: number;
}

/** The range of scrollback rows that a page can cover. */
export interface ScrollbackDecodeContext {
  /** First scrollback row that the page must cover. */
  readonly start: number;
  /** Number of rows the page must cover. */
  readonly requestedRows: number;
  /** Number of scrollback rows the producer holds. */
  readonly totalRows: number;
  /** Session the page must belong to. */
  readonly sessionId?: string;
  /** Origin of the scrollback the page must belong to. */
  readonly scrollbackOrigin?: number;
  /** Epoch of the scrollback the page must belong to. */
  readonly scrollbackEpoch?: number;
}

/** Runtime failure for bounded resources carried outside a FrameUpdate. */
export class ResourceDecodeError extends FrameDecodeError {
  /** `path` names the resource field that failed. */
  constructor(code: FrameDecodeErrorCode, path: string, message: string) {
    super(code, path, message);
    this.name = "ResourceDecodeError";
  }
}

function fail(code: FrameDecodeErrorCode, path: string, detail: string): never {
  throw new ResourceDecodeError(code, path, `${path}: ${detail}`);
}

function integer(value: unknown, path: string, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) {
    fail("invalid_value", path, `expected an integer in [${min}, ${max}]`);
  }
  return value as number;
}

function record(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail("invalid_shape", path, "expected an object");
  }
  return value as Record<string, unknown>;
}

function array(value: unknown, path: string, maxLength: number): unknown[] {
  if (!Array.isArray(value)) fail("invalid_shape", path, "expected an array");
  if (value.length > maxLength) {
    fail("limit_exceeded", path, `contains more than ${maxLength} entries`);
  }
  return value;
}

function pngDimensions(data: Uint8Array): { width: number; height: number } {
  if (
    data.byteLength < 24 ||
    data[0] !== 0x89 ||
    data[1] !== 0x50 ||
    data[2] !== 0x4e ||
    data[3] !== 0x47 ||
    data[4] !== 0x0d ||
    data[5] !== 0x0a ||
    data[6] !== 0x1a ||
    data[7] !== 0x0a ||
    data[8] !== 0 ||
    data[9] !== 0 ||
    data[10] !== 0 ||
    data[11] !== 13 ||
    data[12] !== 0x49 ||
    data[13] !== 0x48 ||
    data[14] !== 0x44 ||
    data[15] !== 0x52
  ) {
    fail("invalid_value", "image.data", "expected a PNG signature followed by IHDR");
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

/**
 * Validate image metadata and byte lengths before Blob, ImageData, RGBA, or
 * ImageBitmap allocation. PNG dimensions come from IHDR rather than trusting
 * the transport metadata, closing compressed-image expansion bypasses.
 */
export function decodeImageTransmission(
  imageIdValue: unknown,
  formatValue: unknown,
  widthValue: unknown,
  heightValue: unknown,
  dataValue: unknown,
): DecodedImageTransmission {
  const imageId = integer(imageIdValue, "image.imageId", 0, 0xffffffff);
  if (formatValue !== "png" && formatValue !== "rgb" && formatValue !== "rgba") {
    fail("invalid_value", "image.format", "expected png, rgb, or rgba");
  }
  if (!(dataValue instanceof Uint8Array)) {
    fail("invalid_shape", "image.data", "expected a Uint8Array");
  }
  if (dataValue.byteLength > TERMINAL_RESOURCE_LIMITS.maxImageEncodedBytes) {
    fail(
      "limit_exceeded",
      "image.data",
      `contains more than ${TERMINAL_RESOURCE_LIMITS.maxImageEncodedBytes} bytes`,
    );
  }

  const width = integer(widthValue, "image.width", 1, TERMINAL_RESOURCE_LIMITS.maxImageDimension);
  const height = integer(
    heightValue,
    "image.height",
    1,
    TERMINAL_RESOURCE_LIMITS.maxImageDimension,
  );
  const pixels = width * height;
  if (pixels > TERMINAL_RESOURCE_LIMITS.maxImagePixels) {
    fail(
      "limit_exceeded",
      "image.width",
      `declares more than ${TERMINAL_RESOURCE_LIMITS.maxImagePixels} pixels`,
    );
  }

  if (formatValue === "png") {
    const png = pngDimensions(dataValue);
    if (png.width !== width || png.height !== height) {
      fail("dimension_mismatch", "image.data", "PNG IHDR differs from transport dimensions");
    }
  } else {
    const bytesPerPixel = formatValue === "rgb" ? 3 : 4;
    if (dataValue.byteLength !== pixels * bytesPerPixel) {
      fail("dimension_mismatch", "image.data", "raw byte length differs from pixel dimensions");
    }
  }

  const decodedBytes = pixels * 4;
  return {
    imageId,
    format: formatValue,
    width,
    height,
    data: dataValue,
    decodedBytes,
    pendingBytes: decodedBytes + dataValue.byteLength,
  };
}

/** Validate an image-eviction command before iterating producer-owned data. */
export function decodeImageDropIds(value: unknown): readonly number[] {
  if (!Array.isArray(value)) {
    fail("invalid_shape", "imageDrop.imageIds", "expected an array");
  }
  if (value.length > TERMINAL_RESOURCE_LIMITS.maxImageDropIds) {
    fail(
      "limit_exceeded",
      "imageDrop.imageIds",
      `contains more than ${TERMINAL_RESOURCE_LIMITS.maxImageDropIds} entries`,
    );
  }
  for (let index = 0; index < value.length; index++) {
    integer(value[index], `imageDrop.imageIds[${index}]`, 0, 0xffffffff);
  }
  return value as number[];
}

/** Validate one normalized scrollback response against its exact request. */
export function decodeScrollbackPage(
  value: unknown,
  context: ScrollbackDecodeContext,
): DecodedScrollbackPage {
  const start = integer(
    context.start,
    "scrollback.request.start",
    0,
    FRAME_DECODE_LIMITS.maxScrollbackRows,
  );
  const requestedRows = integer(
    context.requestedRows,
    "scrollback.request.rows",
    1,
    TERMINAL_RESOURCE_LIMITS.maxScrollbackPageRows,
  );
  const totalRows = integer(
    context.totalRows,
    "scrollback.request.totalRows",
    0,
    FRAME_DECODE_LIMITS.maxScrollbackRows,
  );
  const expectedRows = Math.min(requestedRows, Math.max(0, totalRows - start));
  const page = record(value, "scrollback");
  const rows = array(page.rows, "scrollback.rows", expectedRows);
  if (rows.length !== expectedRows) {
    fail("dimension_mismatch", "scrollback.rows", "row count differs from the requested window");
  }

  let sessionId: string | undefined;
  if (page.sessionId !== undefined) {
    if (typeof page.sessionId !== "string" || page.sessionId.length === 0) {
      fail("invalid_value", "scrollback.sessionId", "expected a non-empty string");
    }
    if (page.sessionId.length > FRAME_DECODE_LIMITS.maxIdentityCodeUnits) {
      fail(
        "limit_exceeded",
        "scrollback.sessionId",
        `contains more than ${FRAME_DECODE_LIMITS.maxIdentityCodeUnits} UTF-16 code units`,
      );
    }
    sessionId = page.sessionId;
    if (context.sessionId !== undefined && sessionId !== context.sessionId) {
      fail("dimension_mismatch", "scrollback.sessionId", "does not match the active session");
    }
  }
  const offset =
    page.offset === undefined
      ? undefined
      : integer(page.offset, "scrollback.offset", 0, FRAME_DECODE_LIMITS.maxScrollbackRows);
  if (offset !== undefined && offset !== start) {
    fail("dimension_mismatch", "scrollback.offset", "does not match the requested offset");
  }
  const responseTotal =
    page.totalRows === undefined
      ? undefined
      : integer(page.totalRows, "scrollback.totalRows", 0, FRAME_DECODE_LIMITS.maxScrollbackRows);
  if (responseTotal !== undefined && responseTotal !== totalRows) {
    fail("dimension_mismatch", "scrollback.totalRows", "does not match the active revision");
  }
  const scrollbackOrigin =
    page.scrollbackOrigin === undefined
      ? undefined
      : integer(page.scrollbackOrigin, "scrollback.scrollbackOrigin", 0, Number.MAX_SAFE_INTEGER);
  if (
    scrollbackOrigin !== undefined &&
    context.scrollbackOrigin !== undefined &&
    scrollbackOrigin !== context.scrollbackOrigin
  ) {
    fail("dimension_mismatch", "scrollback.scrollbackOrigin", "does not match the active origin");
  }
  const scrollbackEpoch =
    page.scrollbackEpoch === undefined
      ? undefined
      : integer(page.scrollbackEpoch, "scrollback.scrollbackEpoch", 0, Number.MAX_SAFE_INTEGER);
  if (
    scrollbackEpoch !== undefined &&
    context.scrollbackEpoch !== undefined &&
    scrollbackEpoch !== context.scrollbackEpoch
  ) {
    fail("dimension_mismatch", "scrollback.scrollbackEpoch", "does not match the active epoch");
  }

  validateHyperlinkTable(page.hyperlinks, "scrollback.hyperlinks");
  const hyperlinks = page.hyperlinks as HyperlinkEntry[];
  const hyperlinkIds = new Set(hyperlinks.map((entry) => entry.id));
  const graphemeCount = validateGraphemeTable(page.graphemes, "scrollback.graphemes");

  let cellCount = 0;
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
    const rowPath = `scrollback.rows[${rowIndex}]`;
    const cells = array(rows[rowIndex], rowPath, FRAME_DECODE_LIMITS.maxRowCells);
    cellCount += cells.length;
    if (cellCount > TERMINAL_RESOURCE_LIMITS.maxScrollbackPageCells) {
      fail(
        "limit_exceeded",
        "scrollback.rows",
        `contains more than ${TERMINAL_RESOURCE_LIMITS.maxScrollbackPageCells} cells`,
      );
    }
    for (let col = 0; col < cells.length; col++) {
      const cell = cells[col];
      if (!isWireCell(cell, graphemeCount)) {
        validateWireCell(cell, `${rowPath}[${col}]`, graphemeCount);
      }
      const hyperlinkId = cell.hyperlink_id;
      if (hyperlinkId !== 0 && !hyperlinkIds.has(hyperlinkId)) {
        fail(
          "reference_out_of_range",
          `${rowPath}[${col}].hyperlink_id`,
          "does not reference this scrollback page's hyperlink table",
        );
      }
    }
  }

  const wrapped = decodeParallelArray(
    page.wrapped,
    "scrollback.wrapped",
    rows.length,
    (entry, path) => {
      if (typeof entry !== "boolean") fail("invalid_value", path, "expected a boolean");
    },
  );
  const semantics = decodeParallelArray(
    page.semantics,
    "scrollback.semantics",
    rows.length,
    (entry, path) => integer(entry, path, 0, 2),
  );

  return {
    sessionId,
    offset,
    totalRows: responseTotal,
    rows: rows as WireCell[][],
    hyperlinks,
    graphemes: page.graphemes as string[] | undefined,
    wrapped: wrapped as boolean[] | undefined,
    semantics: semantics as number[] | undefined,
    cellCount,
    scrollbackOrigin,
    scrollbackEpoch,
  };
}

function decodeParallelArray(
  value: unknown,
  path: string,
  rowCount: number,
  validate: (entry: unknown, path: string) => void,
): unknown[] | undefined {
  if (value === undefined) return undefined;
  const entries = array(value, path, rowCount);
  for (let index = 0; index < entries.length; index++) {
    validate(entries[index], `${path}[${index}]`);
  }
  return entries;
}
