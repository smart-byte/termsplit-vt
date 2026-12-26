import { describe, expect, test } from "vitest";
import {
  decodeImageDropIds,
  decodeImageTransmission,
  decodeScrollbackPage,
  ResourceDecodeError,
  TERMINAL_RESOURCE_LIMITS,
} from "./resource-decoder";
import { FrameDecodeError } from "./frame-decoder";
import type { WireCell } from "./types/frame";

function pngHeader(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(24);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.set([0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52], 8);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

function expectError(operation: () => unknown, code: string, path: string): FrameDecodeError {
  let thrown: unknown;
  try {
    operation();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(FrameDecodeError);
  expect(thrown).toMatchObject({ code, path });
  return thrown as FrameDecodeError;
}

function cell(overrides: Partial<WireCell> = {}): WireCell {
  return {
    codepoint: 0x41,
    fg: "Default",
    bg: "Default",
    flags: 0,
    width: 1,
    hyperlink_id: 0,
    grapheme_idx: 0,
    ...overrides,
  };
}

describe("decodeImageTransmission", () => {
  test("accepts exact raw payloads and computes peak residency", () => {
    const data = new Uint8Array([1, 2, 3, 4, 5, 6]);
    expect(decodeImageTransmission(7, "rgb", 2, 1, data)).toEqual({
      imageId: 7,
      format: "rgb",
      width: 2,
      height: 1,
      data,
      decodedBytes: 8,
      pendingBytes: 14,
    });
  });

  test("reads PNG dimensions from IHDR instead of trusting metadata", () => {
    const data = pngHeader(20, 10);
    expect(decodeImageTransmission(1, "png", 20, 10, data).decodedBytes).toBe(800);
    expectError(
      () => decodeImageTransmission(1, "png", 10, 20, data),
      "dimension_mismatch",
      "image.data",
    );
  });

  test("rejects malformed PNG and raw byte lengths", () => {
    expectError(
      () => decodeImageTransmission(1, "png", 1, 1, new Uint8Array([1, 2, 3])),
      "invalid_value",
      "image.data",
    );
    expectError(
      () => decodeImageTransmission(1, "rgba", 2, 1, new Uint8Array(7)),
      "dimension_mismatch",
      "image.data",
    );
  });

  test("rejects excessive dimensions, pixels, and encoded bytes", () => {
    expectError(
      () =>
        decodeImageTransmission(
          1,
          "png",
          TERMINAL_RESOURCE_LIMITS.maxImageDimension + 1,
          1,
          pngHeader(TERMINAL_RESOURCE_LIMITS.maxImageDimension + 1, 1),
        ),
      "invalid_value",
      "image.width",
    );
    expectError(
      () => decodeImageTransmission(1, "png", 5_000, 5_000, pngHeader(5_000, 5_000)),
      "limit_exceeded",
      "image.width",
    );
    expectError(
      () =>
        decodeImageTransmission(
          1,
          "png",
          1,
          1,
          new Uint8Array(TERMINAL_RESOURCE_LIMITS.maxImageEncodedBytes + 1),
        ),
      "limit_exceeded",
      "image.data",
    );
  });

  test("errors do not include payload-controlled data", () => {
    const error = expectError(
      () => decodeImageTransmission(1, "secret-format", 1, 1, pngHeader(1, 1)),
      "invalid_value",
      "image.format",
    );
    expect(error.message).not.toContain("secret-format");
  });
});

describe("decodeImageDropIds", () => {
  test("accepts bounded u32 ids and rejects oversized commands", () => {
    const ids = [0, 7, 0xffffffff];
    expect(decodeImageDropIds(ids)).toBe(ids);
    expectError(
      () =>
        decodeImageDropIds(
          Array.from({ length: TERMINAL_RESOURCE_LIMITS.maxImageDropIds + 1 }, () => 1),
        ),
      "limit_exceeded",
      "imageDrop.imageIds",
    );
    expectError(() => decodeImageDropIds([-1]), "invalid_value", "imageDrop.imageIds[0]");
  });
});

describe("decodeScrollbackPage", () => {
  const context = { start: 0, requestedRows: 2, totalRows: 2 };

  test("accepts a bounded page with page-local references", () => {
    const value = {
      rows: [[cell({ hyperlink_id: 7, grapheme_idx: 1 })], [cell()]],
      hyperlinks: [{ id: 7, uri: "https://example.com" }],
      graphemes: ["", "Á"],
      wrapped: [true, false],
      semantics: [1, 0],
    };
    const decoded = decodeScrollbackPage(value, context);
    expect(decoded.rows).toBe(value.rows);
    expect(decoded.cellCount).toBe(2);
  });

  test("validates response size against the request", () => {
    expectError(
      () => decodeScrollbackPage({ rows: [[cell()], [cell()], [cell()]], hyperlinks: [] }, context),
      "limit_exceeded",
      "scrollback.rows",
    );
    expectError(
      () => decodeScrollbackPage({ rows: [], hyperlinks: [] }, context),
      "dimension_mismatch",
      "scrollback.rows",
    );
  });

  test("rejects stale session and window identity metadata", () => {
    const value = {
      sessionId: "other-session",
      offset: 0,
      totalRows: 2,
      rows: [[cell()], [cell()]],
      hyperlinks: [],
    };
    expectError(
      () => decodeScrollbackPage(value, { ...context, sessionId: "active-session" }),
      "dimension_mismatch",
      "scrollback.sessionId",
    );
    expectError(
      () => decodeScrollbackPage({ ...value, sessionId: "active-session", offset: 1 }, context),
      "dimension_mismatch",
      "scrollback.offset",
    );
    expectError(
      () => decodeScrollbackPage({ ...value, sessionId: "active-session", totalRows: 3 }, context),
      "dimension_mismatch",
      "scrollback.totalRows",
    );
  });

  test("rejects malformed cells and dangling page-local references", () => {
    expectError(
      () =>
        decodeScrollbackPage(
          { rows: [[null]], hyperlinks: [] },
          { start: 0, requestedRows: 1, totalRows: 1 },
        ),
      "invalid_shape",
      "scrollback.rows[0][0]",
    );
    expectError(
      () =>
        decodeScrollbackPage(
          { rows: [[cell({ hyperlink_id: 3 })]], hyperlinks: [] },
          { start: 0, requestedRows: 1, totalRows: 1 },
        ),
      "reference_out_of_range",
      "scrollback.rows[0][0].hyperlink_id",
    );
    expectError(
      () =>
        decodeScrollbackPage(
          { rows: [[cell({ grapheme_idx: 1 })]], hyperlinks: [], graphemes: [""] },
          { start: 0, requestedRows: 1, totalRows: 1 },
        ),
      "reference_out_of_range",
      "scrollback.rows[0][0].grapheme_idx",
    );
  });

  test("bounds row cells and parallel metadata", () => {
    expectError(
      () =>
        decodeScrollbackPage(
          {
            rows: [Array.from({ length: 4_097 }, () => cell())],
            hyperlinks: [],
          },
          { start: 0, requestedRows: 1, totalRows: 1 },
        ),
      "limit_exceeded",
      "scrollback.rows[0]",
    );
    expectError(
      () =>
        decodeScrollbackPage(
          { rows: [[cell()]], hyperlinks: [], wrapped: [false, true] },
          { start: 0, requestedRows: 1, totalRows: 1 },
        ),
      "limit_exceeded",
      "scrollback.wrapped",
    );
  });
});
