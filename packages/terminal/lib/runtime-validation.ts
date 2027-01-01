import type { CellMetrics, FontUnitMetrics } from "./font-metrics";

/** Hard ceilings for host-supplied runtime values before allocation or loops. */
export const TERMINAL_RUNTIME_LIMITS = Object.freeze({
  minCols: 1,
  maxCols: 4_096,
  minRows: 1,
  maxRows: 2_048,
  maxGridCells: 1_048_576,
  maxScrollbackRows: 10_000_000,
  maxImageStorageBytes: 160_000_000,
  maxUnknownSequenceBytes: 1_048_576,
  minFontSize: 1,
  maxFontSize: 512,
  minLineHeight: 0.1,
  maxLineHeight: 10,
  minDevicePixelRatio: 0.1,
  maxDevicePixelRatio: 8,
  maxCanvasDimension: 16_384,
  maxCanvasPixels: 33_554_432,
  maxSmoothScrollDurationMs: 60_000,
  maxFontMetricUnits: 1_000_000,
});

export interface NumericTerminalOptions {
  cols: number;
  rows: number;
  scrollback: number;
  imageStorageLimit: number;
  unknownSequences: number;
  fontSize: number;
  stemDarkening: number;
  lineHeight: number;
  smoothScrollDuration: number;
  fontMetrics?: FontUnitMetrics;
}

interface NumericWasmTerminalConfig {
  scrollbackLimit?: number;
  imageStorageLimit?: number;
  fgColor?: number;
  bgColor?: number;
  cursorColor?: number;
  palette?: (number | undefined)[];
}

function safeInteger(value: unknown, path: string, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) {
    throw new RangeError(`${path} must be a safe integer in [${min}, ${max}]`);
  }
  return value as number;
}

function finiteNumber(
  value: unknown,
  path: string,
  min: number,
  max: number,
  minInclusive = true,
): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    (minInclusive ? value < min : value <= min) ||
    value > max
  ) {
    const lower = minInclusive ? "[" : "(";
    throw new RangeError(`${path} must be a finite number in ${lower}${min}, ${max}]`);
  }
  return value;
}

export function validateGridDimensions(
  colsValue: unknown,
  rowsValue: unknown,
  path = "terminal dimensions",
  allowEmpty = false,
): { cols: number; rows: number } {
  const minCols = allowEmpty ? 0 : TERMINAL_RUNTIME_LIMITS.minCols;
  const minRows = allowEmpty ? 0 : TERMINAL_RUNTIME_LIMITS.minRows;
  const cols = safeInteger(colsValue, `${path}.cols`, minCols, TERMINAL_RUNTIME_LIMITS.maxCols);
  const rows = safeInteger(rowsValue, `${path}.rows`, minRows, TERMINAL_RUNTIME_LIMITS.maxRows);
  if (cols * rows > TERMINAL_RUNTIME_LIMITS.maxGridCells) {
    throw new RangeError(
      `${path} must contain at most ${TERMINAL_RUNTIME_LIMITS.maxGridCells} cells`,
    );
  }
  return { cols, rows };
}

export function clampGridDimensions(
  colsValue: number,
  rowsValue: number,
): {
  cols: number;
  rows: number;
} {
  const boundedInteger = (value: number, min: number, max: number): number => {
    if (Number.isNaN(value)) return min;
    return Math.max(min, Math.min(max, Math.floor(value)));
  };
  const cols = boundedInteger(
    colsValue,
    TERMINAL_RUNTIME_LIMITS.minCols,
    TERMINAL_RUNTIME_LIMITS.maxCols,
  );
  let rows = boundedInteger(
    rowsValue,
    TERMINAL_RUNTIME_LIMITS.minRows,
    TERMINAL_RUNTIME_LIMITS.maxRows,
  );
  if (cols * rows > TERMINAL_RUNTIME_LIMITS.maxGridCells) {
    rows = Math.max(
      TERMINAL_RUNTIME_LIMITS.minRows,
      Math.floor(TERMINAL_RUNTIME_LIMITS.maxGridCells / cols),
    );
  }
  return { cols, rows };
}

function validateScrollbackLimit(value: unknown, path: string): number {
  return safeInteger(value, path, 0, TERMINAL_RUNTIME_LIMITS.maxScrollbackRows);
}

function validateImageStorageLimit(value: unknown, path: string): number {
  return safeInteger(value, path, 0, TERMINAL_RUNTIME_LIMITS.maxImageStorageBytes);
}

function validateUnknownSequences(value: unknown, path: string): number {
  return safeInteger(value, path, 0, TERMINAL_RUNTIME_LIMITS.maxUnknownSequenceBytes);
}

function validatePackedRgb(value: unknown, path: string): number {
  return safeInteger(value, path, 0, 0xffffff);
}

export function validateWasmTerminalConfig(
  config: NumericWasmTerminalConfig | undefined,
  path = "VtTerminal config",
): void {
  if (!config) return;
  validateScrollbackLimit(config.scrollbackLimit ?? 10_000, `${path}.scrollbackLimit`);
  validateImageStorageLimit(config.imageStorageLimit ?? 0, `${path}.imageStorageLimit`);
  if (config.fgColor !== undefined) validatePackedRgb(config.fgColor, `${path}.fgColor`);
  if (config.bgColor !== undefined) validatePackedRgb(config.bgColor, `${path}.bgColor`);
  if (config.cursorColor !== undefined) {
    validatePackedRgb(config.cursorColor, `${path}.cursorColor`);
  }
  if (config.palette !== undefined) {
    if (!Array.isArray(config.palette) || config.palette.length > 16) {
      throw new RangeError(`${path}.palette must contain at most 16 colors`);
    }
    for (let index = 0; index < config.palette.length; index++) {
      const color = config.palette[index];
      if (color !== undefined) {
        validatePackedRgb(color, `${path}.palette[${index}]`);
      }
    }
  }
}

export function validateFontMetrics(value: FontUnitMetrics, path: string): void {
  finiteNumber(
    value.unitsPerEm,
    `${path}.unitsPerEm`,
    0,
    TERMINAL_RUNTIME_LIMITS.maxFontMetricUnits,
    false,
  );
  finiteNumber(value.ascent, `${path}.ascent`, 0, TERMINAL_RUNTIME_LIMITS.maxFontMetricUnits);
  finiteNumber(value.descent, `${path}.descent`, 0, TERMINAL_RUNTIME_LIMITS.maxFontMetricUnits);
  finiteNumber(value.lineGap, `${path}.lineGap`, 0, TERMINAL_RUNTIME_LIMITS.maxFontMetricUnits);
  if (value.ascent + value.descent + value.lineGap <= 0) {
    throw new RangeError(`${path} must describe a positive line height`);
  }
}

export function validateCellMetrics(value: CellMetrics, path: string): void {
  safeInteger(value.width, `${path}.width`, 1, TERMINAL_RUNTIME_LIMITS.maxCanvasDimension);
  const height = safeInteger(
    value.height,
    `${path}.height`,
    1,
    TERMINAL_RUNTIME_LIMITS.maxCanvasDimension,
  );
  const baseline = safeInteger(
    value.baseline,
    `${path}.baseline`,
    0,
    TERMINAL_RUNTIME_LIMITS.maxCanvasDimension,
  );
  if (baseline > height) {
    throw new RangeError(`${path}.baseline must not exceed the cell height`);
  }
}

export function validateFontSize(value: unknown, path: string): number {
  return finiteNumber(
    value,
    path,
    TERMINAL_RUNTIME_LIMITS.minFontSize,
    TERMINAL_RUNTIME_LIMITS.maxFontSize,
  );
}

export function validateStemDarkening(value: unknown, path: string): number {
  return finiteNumber(value, path, 0, 1);
}

export function validateLineHeight(value: unknown, path: string): number {
  return finiteNumber(
    value,
    path,
    TERMINAL_RUNTIME_LIMITS.minLineHeight,
    TERMINAL_RUNTIME_LIMITS.maxLineHeight,
  );
}

export function validateDevicePixelRatio(value: unknown, path: string): number {
  return finiteNumber(
    value,
    path,
    TERMINAL_RUNTIME_LIMITS.minDevicePixelRatio,
    TERMINAL_RUNTIME_LIMITS.maxDevicePixelRatio,
  );
}

export function validateCanvasBackingStore(
  cssWidthValue: unknown,
  cssHeightValue: unknown,
  devicePixelRatioValue: unknown,
  path = "canvas backing store",
): { width: number; height: number } {
  const cssWidth = finiteNumber(cssWidthValue, `${path}.cssWidth`, 0, Number.MAX_SAFE_INTEGER);
  const cssHeight = finiteNumber(cssHeightValue, `${path}.cssHeight`, 0, Number.MAX_SAFE_INTEGER);
  const devicePixelRatio = validateDevicePixelRatio(
    devicePixelRatioValue,
    `${path}.devicePixelRatio`,
  );
  const width = Math.ceil(cssWidth * devicePixelRatio);
  const height = Math.ceil(cssHeight * devicePixelRatio);
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width > TERMINAL_RUNTIME_LIMITS.maxCanvasDimension ||
    height > TERMINAL_RUNTIME_LIMITS.maxCanvasDimension
  ) {
    throw new RangeError(
      `${path} must be at most ${TERMINAL_RUNTIME_LIMITS.maxCanvasDimension} pixels per axis`,
    );
  }
  if (width * height > TERMINAL_RUNTIME_LIMITS.maxCanvasPixels) {
    throw new RangeError(
      `${path} must contain at most ${TERMINAL_RUNTIME_LIMITS.maxCanvasPixels} pixels`,
    );
  }
  return { width, height };
}

export function validateTerminalNumericOptions(
  options: NumericTerminalOptions,
  path = "Terminal options",
): void {
  validateGridDimensions(options.cols, options.rows, path);
  validateScrollbackLimit(options.scrollback, `${path}.scrollback`);
  validateImageStorageLimit(options.imageStorageLimit, `${path}.imageStorageLimit`);
  validateUnknownSequences(options.unknownSequences, `${path}.unknownSequences`);
  validateFontSize(options.fontSize, `${path}.fontSize`);
  validateStemDarkening(options.stemDarkening, `${path}.stemDarkening`);
  validateLineHeight(options.lineHeight, `${path}.lineHeight`);
  finiteNumber(
    options.smoothScrollDuration,
    `${path}.smoothScrollDuration`,
    0,
    TERMINAL_RUNTIME_LIMITS.maxSmoothScrollDurationMs,
  );
  if (options.fontMetrics !== undefined)
    validateFontMetrics(options.fontMetrics, `${path}.fontMetrics`);
}

export function validateTerminalNumericOptionMutation(
  key: string,
  candidate: NumericTerminalOptions,
): void {
  switch (key) {
    case "cols":
    case "rows":
      validateGridDimensions(candidate.cols, candidate.rows, "Terminal options");
      break;
    case "scrollback":
      validateScrollbackLimit(candidate.scrollback, "Terminal options.scrollback");
      break;
    case "imageStorageLimit":
      validateImageStorageLimit(candidate.imageStorageLimit, "Terminal options.imageStorageLimit");
      break;
    case "unknownSequences":
      validateUnknownSequences(candidate.unknownSequences, "Terminal options.unknownSequences");
      break;
    case "fontSize":
      validateFontSize(candidate.fontSize, "Terminal options.fontSize");
      break;
    case "stemDarkening":
      validateStemDarkening(candidate.stemDarkening, "Terminal options.stemDarkening");
      break;
    case "lineHeight":
      validateLineHeight(candidate.lineHeight, "Terminal options.lineHeight");
      break;
    case "smoothScrollDuration":
      finiteNumber(
        candidate.smoothScrollDuration,
        "Terminal options.smoothScrollDuration",
        0,
        TERMINAL_RUNTIME_LIMITS.maxSmoothScrollDurationMs,
      );
      break;
    case "fontMetrics":
      if (candidate.fontMetrics !== undefined) {
        validateFontMetrics(candidate.fontMetrics, "Terminal options.fontMetrics");
      }
      break;
  }
}
