import { describe, expect, test } from "vitest";
import {
  clampGridDimensions,
  TERMINAL_RUNTIME_LIMITS,
  validateCanvasBackingStore,
  validateCellMetrics,
  validateGridDimensions,
  validateTerminalNumericOptionMutation,
  validateTerminalNumericOptions,
  validateWasmTerminalConfig,
  type NumericTerminalOptions,
} from "./runtime-validation";

const validOptions = (): NumericTerminalOptions => ({
  cols: 80,
  rows: 24,
  scrollback: 10_000,
  imageStorageLimit: 0,
  unknownSequences: 0,
  fontSize: 15,
  stemDarkening: 0,
  lineHeight: 1,
  smoothScrollDuration: 100,
});

describe("runtime numeric validation", () => {
  test("checks the memory for images when it is set and when it changes", () => {
    for (const imageStorageLimit of [-1, 1.5, Number.NaN, 160_000_001]) {
      const options = { ...validOptions(), imageStorageLimit };
      expect(() => validateTerminalNumericOptions(options)).toThrow(RangeError);
      expect(() => validateTerminalNumericOptionMutation("imageStorageLimit", options)).toThrow(
        RangeError,
      );
      expect(() => validateWasmTerminalConfig({ imageStorageLimit })).toThrow(RangeError);
    }
    validateTerminalNumericOptionMutation("imageStorageLimit", validOptions());
  });

  test("checks how much of an unknown sequence to keep", () => {
    for (const unknownSequences of [-1, 1.5, Number.NaN, 2 ** 20 + 1]) {
      const options = { ...validOptions(), unknownSequences };
      expect(() => validateTerminalNumericOptions(options)).toThrow(RangeError);
      expect(() => validateTerminalNumericOptionMutation("unknownSequences", options)).toThrow(
        RangeError,
      );
    }
    validateTerminalNumericOptionMutation("unknownSequences", validOptions());
  });

  test("accepts bounded terminal grids, including an explicitly empty internal grid", () => {
    expect(validateGridDimensions(80, 24)).toEqual({ cols: 80, rows: 24 });
    expect(validateGridDimensions(4_096, 256)).toEqual({ cols: 4_096, rows: 256 });
    expect(validateGridDimensions(0, 0, "source", true)).toEqual({ cols: 0, rows: 0 });
  });

  test.each([
    [Number.NaN, 24],
    [Number.POSITIVE_INFINITY, 24],
    [80.5, 24],
    [-1, 24],
    [4_097, 24],
    [80, 2_049],
    [4_096, 257],
  ])("rejects an unsafe %s x %s grid before allocation", (cols, rows) => {
    expect(() => validateGridDimensions(cols, rows)).toThrow(RangeError);
  });

  test("clamps fit proposals to both the per-axis and total-cell limits", () => {
    expect(clampGridDimensions(Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY)).toEqual({
      cols: TERMINAL_RUNTIME_LIMITS.maxCols,
      rows: Math.floor(TERMINAL_RUNTIME_LIMITS.maxGridCells / TERMINAL_RUNTIME_LIMITS.maxCols),
    });
    expect(clampGridDimensions(Number.NaN, Number.NaN)).toEqual({ cols: 1, rows: 1 });
  });

  test("caps derived canvas dimensions and total backing pixels", () => {
    expect(validateCanvasBackingStore(1_920, 1_080, 2)).toEqual({
      width: 3_840,
      height: 2_160,
    });
    expect(() => validateCanvasBackingStore(16_385, 1, 1)).toThrow(/per axis/);
    expect(() => validateCanvasBackingStore(8_192, 8_192, 1)).toThrow(/at most.*pixels/);
  });

  test("rejects unusable measured cell geometry", () => {
    expect(() => validateCellMetrics({ width: 0, height: 16, baseline: 12 }, "metrics")).toThrow(
      /width/,
    );
    expect(() => validateCellMetrics({ width: 9, height: 0, baseline: 0 }, "metrics")).toThrow(
      /height/,
    );
    expect(() => validateCellMetrics({ width: 9, height: 16, baseline: 17 }, "metrics")).toThrow(
      /baseline/,
    );
  });

  test("validates scrollback and rendering options", () => {
    const options = (scrollback: number) => ({ ...validOptions(), scrollback });
    expect(() => validateTerminalNumericOptions(options(0))).not.toThrow();
    expect(() => validateTerminalNumericOptions(options(-1))).toThrow(/scrollback/);

    for (const options of [
      { ...validOptions(), fontSize: Number.NaN },
      { ...validOptions(), stemDarkening: 1.1 },
      { ...validOptions(), lineHeight: 0 },
      { ...validOptions(), smoothScrollDuration: Number.POSITIVE_INFINITY },
      {
        ...validOptions(),
        fontMetrics: { unitsPerEm: 1_000, ascent: 0, descent: 0, lineGap: 0 },
      },
    ]) {
      expect(() => validateTerminalNumericOptions(options)).toThrow(RangeError);
    }
  });

  test("rejects WASM config values that cannot be represented safely", () => {
    expect(() => validateWasmTerminalConfig({ scrollbackLimit: -1 })).toThrow(/scrollback/);
    expect(() => validateWasmTerminalConfig({ fgColor: -1 })).toThrow(/fgColor/);
    expect(() => validateWasmTerminalConfig({ bgColor: 0x1_000_000 })).toThrow(/bgColor/);
    expect(() => validateWasmTerminalConfig({ palette: Array(17).fill(0) })).toThrow(/palette/);
    expect(() =>
      validateWasmTerminalConfig({
        scrollbackLimit: 10_000,
        fgColor: 0,
        bgColor: 0xffffff,
        palette: [0x123456],
      }),
    ).not.toThrow();
  });
});
