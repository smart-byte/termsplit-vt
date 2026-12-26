import { describe, expect, test } from "vitest";
import {
  decodeFrameUpdate,
  validateWireCell,
  FRAME_DECODE_LIMITS,
  FrameDecodeError,
  type FrameDecodeErrorCode,
} from "./frame-decoder";
import {
  BINARY_CELL_WORDS,
  BINARY_ROW_META_WORDS,
  FRAME_SCHEMA_VERSION,
  type BinaryFramePayload,
  type FrameUpdate,
  type WireCell,
} from "./types/frame";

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

function frame(overrides: Partial<FrameUpdate> = {}): FrameUpdate {
  return {
    schema_version: FRAME_SCHEMA_VERSION,
    session_id: "session-1",
    stream_epoch: "epoch-1",
    sequence: 1,
    payload: { Full: [{ cells: [cell()], wrapped: false }] },
    cursor: { x: 0, y: 0, visible: true, blinking: false, shape: "Block" },
    modes: 0,
    hyperlinks: [],
    graphemes: [],
    ...overrides,
  };
}

function expectDecodeError(
  operation: () => unknown,
  code: FrameDecodeErrorCode,
  path: string,
): FrameDecodeError {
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

describe("decodeFrameUpdate", () => {
  test("validates optional cursor defaults metadata", () => {
    for (const value of [true, false, undefined]) {
      const update = frame();
      update.cursor.follows_defaults = value;
      expect(decodeFrameUpdate(update).cursor.follows_defaults).toBe(value);
    }
    const update = frame();
    Object.assign(update.cursor, { follows_defaults: "false" });
    expect(() => decodeFrameUpdate(update)).toThrow(/follows_defaults/);
  });

  test("accepts the current schema without cloning the frame", () => {
    const value = frame();
    expect(decodeFrameUpdate(value)).toBe(value);
  });

  test("accepts a frame without a version", () => {
    const value = frame({
      schema_version: undefined,
      session_id: undefined,
      stream_epoch: undefined,
    });
    expect(decodeFrameUpdate(value)).toBe(value);
  });

  test("rejects unsupported versions and requires identities in the current schema", () => {
    expectDecodeError(
      () => decodeFrameUpdate(frame({ schema_version: FRAME_SCHEMA_VERSION + 1 })),
      "unsupported_version",
      "frame.schema_version",
    );
    expectDecodeError(
      () => decodeFrameUpdate(frame({ stream_epoch: "" })),
      "invalid_value",
      "frame.stream_epoch",
    );
  });

  test("requires exactly one payload variant", () => {
    const both = frame({
      payload: { Full: [], Incremental: [] } as unknown as FrameUpdate["payload"],
    });
    expectDecodeError(() => decodeFrameUpdate(both), "invalid_shape", "frame.payload");
  });

  test("rejects non-rectangular full snapshots before application", () => {
    const value = frame({
      payload: {
        Full: [
          { cells: [cell()], wrapped: false },
          { cells: [cell(), cell()], wrapped: false },
        ],
      },
    });
    expectDecodeError(
      () => decodeFrameUpdate(value),
      "dimension_mismatch",
      "frame.payload.Full[1].cells",
    );
  });

  test("validates incremental rows against the active grid", () => {
    const value = frame({
      payload: { Incremental: [{ y: 4, cells: [cell()], wrapped: false }] },
    });
    expectDecodeError(
      () => decodeFrameUpdate(value, { rows: 4, cols: 1 }),
      "dimension_mismatch",
      "frame.payload.Incremental[0].y",
    );

    const duplicate = frame({
      payload: {
        Incremental: [
          { y: 0, cells: [cell()], wrapped: false },
          { y: 0, cells: [cell()], wrapped: false },
        ],
      },
    });
    expectDecodeError(
      () => decodeFrameUpdate(duplicate, { rows: 1, cols: 1 }),
      "invalid_value",
      "frame.payload.Incremental[1].y",
    );

    const beforeInitialFull = frame({
      payload: { Incremental: [{ y: 0, cells: [cell()], wrapped: false }] },
    });
    expectDecodeError(
      () => decodeFrameUpdate(beforeInitialFull, { rows: 0, cols: 0 }),
      "dimension_mismatch",
      "frame.payload.Incremental[0].y",
    );
  });

  test("enforces row, grapheme, hyperlink, and placement caps", () => {
    const oversizedRow = frame({
      payload: {
        Full: [
          {
            cells: Array.from({ length: FRAME_DECODE_LIMITS.maxRowCells + 1 }, () => cell()),
            wrapped: false,
          },
        ],
      },
    });
    expectDecodeError(
      () => decodeFrameUpdate(oversizedRow),
      "limit_exceeded",
      "frame.payload.Full[0].cells",
    );

    const oversizedGrapheme = frame({
      graphemes: ["", "x".repeat(FRAME_DECODE_LIMITS.maxGraphemeCodeUnits + 1)],
    });
    expectDecodeError(
      () => decodeFrameUpdate(oversizedGrapheme),
      "limit_exceeded",
      "frame.graphemes[1]",
    );

    const oversizedUri = frame({
      hyperlinks: [{ id: 1, uri: "x".repeat(FRAME_DECODE_LIMITS.maxUriCodeUnits + 1) }],
    });
    expectDecodeError(
      () => decodeFrameUpdate(oversizedUri),
      "limit_exceeded",
      "frame.hyperlinks[0].uri",
    );

    const oversizedPlacements = frame({
      graphics: Array.from({ length: FRAME_DECODE_LIMITS.maxGraphicsPlacements + 1 }, () => ({
        image_id: 1,
        row: 0,
        col: 0,
        cols: 1,
        rows: 1,
        z: 0,
      })),
    });
    expectDecodeError(
      () => decodeFrameUpdate(oversizedPlacements),
      "limit_exceeded",
      "frame.graphics",
    );
  });

  test("rejects invalid cell values and dangling grapheme references", () => {
    const invalidColor = frame({
      payload: {
        Full: [{ cells: [cell({ fg: { Palette: 256 } })], wrapped: false }],
      },
    });
    expectDecodeError(
      () => decodeFrameUpdate(invalidColor),
      "invalid_value",
      "frame.payload.Full[0].cells[0].fg.Palette",
    );

    const danglingGrapheme = frame({
      graphemes: [""],
      payload: {
        Full: [{ cells: [cell({ grapheme_idx: 1 })], wrapped: false }],
      },
    });
    expectDecodeError(
      () => decodeFrameUpdate(danglingGrapheme),
      "reference_out_of_range",
      "frame.payload.Full[0].cells[0].grapheme_idx",
    );
  });

  test("diagnostic errors never include terminal-controlled values", () => {
    const secret = "do-not-log-this-terminal-content";
    const error = expectDecodeError(
      () => decodeFrameUpdate(frame({ title: secret.repeat(1_000) })),
      "limit_exceeded",
      "frame.title",
    );
    expect(error.message).not.toContain(secret);
  });
});

test("fast frame validation matches the detailed cell validator at scalar/color boundaries", () => {
  const candidates: unknown[] = [null, [], 1, {}, cell()];
  const values = [
    undefined,
    null,
    -1,
    0,
    1,
    2,
    3,
    255,
    256,
    0xd800,
    0xdfff,
    0x10ffff,
    0x110000,
    0xffff,
    0x10000,
    0xffffffff,
    0x100000000,
    NaN,
    Infinity,
    1.5,
    "1",
  ];
  for (const key of ["codepoint", "flags", "width", "hyperlink_id", "grapheme_idx"]) {
    for (const value of values) candidates.push({ ...cell(), [key]: value });
  }
  for (const key of ["fg", "bg", "ul"]) {
    for (const value of [
      undefined,
      "Default",
      null,
      {},
      [],
      { Palette: 0 },
      { Palette: 256 },
      { Palette: 0, Rgb: [0, 0, 0] },
      { Rgb: [0, 127, 255] },
      { Rgb: [0, 0, 256] },
      { Rgb: [0, 0] },
      { Rgb: [0, 0, 0, 0] },
      { Rgb: [NaN, 0, 0] },
    ]) {
      candidates.push({ ...cell(), [key]: value });
    }
  }
  const outcome = (run: () => void) => {
    try {
      run();
      return null;
    } catch (error) {
      expect(error).toBeInstanceOf(FrameDecodeError);
      const e = error as FrameDecodeError;
      return { code: e.code, path: e.path };
    }
  };
  for (const candidate of candidates) {
    const expected = outcome(() =>
      validateWireCell(candidate, "frame.payload.Full[0].cells[0]", 2),
    );
    const value = frame({
      graphemes: ["", "e\u0301"],
      payload: { Full: [{ cells: [candidate as WireCell], wrapped: false }] },
    });
    expect(
      outcome(() => {
        decodeFrameUpdate(value);
      }),
    ).toEqual(expected);
  }
});

describe("decodeFrameUpdate — Binary payload", () => {
  function binaryPayload(
    kind: 0 | 1 | 2,
    rows: Array<{ y: number; cols: number; wrapped?: boolean; semantic?: number }>,
    cellList: Array<[number, number, number, number, number, number, number]>,
    extra: Partial<BinaryFramePayload> = {},
  ): BinaryFramePayload {
    const row_meta = new Uint32Array(rows.length * BINARY_ROW_META_WORDS);
    rows.forEach((row, i) => {
      row_meta[i * 2] = (row.y & 0xffff) | ((row.cols & 0xffff) << 16);
      row_meta[i * 2 + 1] = (row.wrapped ? 1 : 0) | (((row.semantic ?? 0) & 0xff) << 8);
    });
    const cells = new Uint32Array(cellList.length * BINARY_CELL_WORDS);
    cellList.forEach((c, i) => cells.set(c, i * BINARY_CELL_WORDS));
    return {
      kind,
      row_count: rows.length,
      total_cells: cellList.length,
      row_meta,
      cells,
      ...extra,
    };
  }

  test("accepts valid Full, Incremental, and Scroll binary payloads", () => {
    const full = frame({
      graphemes: ["", "e\u0301"],
      payload: {
        Binary: binaryPayload(
          0,
          [
            { y: 0, cols: 2, wrapped: false, semantic: 0 },
            { y: 1, cols: 2, wrapped: true, semantic: 2 },
          ],
          [
            [65, 0x02112233, 0x01000004, 0, 1 | (1 << 16), 0, 1],
            [66, 0, 0, 0x02ff0000, 0 | (1 << 16), 3, 0],
            [67, 0, 0, 0, 0 | (1 << 16), 0, 0],
            [68, 0, 0, 0, 0 | (1 << 16), 0, 0],
          ],
        ),
      },
    });
    expect(decodeFrameUpdate(full)).toBe(full);

    const scroll = frame({
      sequence: 5,
      payload: {
        Binary: binaryPayload(
          2,
          [{ y: 1, cols: 2 }],
          [
            [65, 0, 0, 0, 1 << 16, 0, 0],
            [66, 0, 0, 0, 1 << 16, 0, 0],
          ],
          { base_sequence: 4, offset: 1 },
        ),
      },
    });
    expect(decodeFrameUpdate(scroll, { rows: 2, cols: 2 })).toBe(scroll);
  });

  test("rejects malformed binary cells, packed colors, graphemes, and duplicate dirty rows", () => {
    const badColor = frame({
      payload: {
        Binary: binaryPayload(0, [{ y: 0, cols: 1 }], [[65, 0x03000000, 0, 0, 1 << 16, 0, 0]]),
      },
    });
    expectDecodeError(
      () => decodeFrameUpdate(badColor),
      "invalid_value",
      "frame.payload.Binary.cells[0].color",
    );

    const badWidth = frame({
      payload: {
        Binary: binaryPayload(0, [{ y: 0, cols: 1 }], [[65, 0, 0, 0, 3 << 16, 0, 0]]),
      },
    });
    expectDecodeError(
      () => decodeFrameUpdate(badWidth),
      "invalid_value",
      "frame.payload.Binary.cells[0].width",
    );

    const danglingGrapheme = frame({
      graphemes: [""],
      payload: {
        Binary: binaryPayload(0, [{ y: 0, cols: 1 }], [[65, 0, 0, 0, 1 << 16, 0, 1]]),
      },
    });
    expectDecodeError(
      () => decodeFrameUpdate(danglingGrapheme),
      "reference_out_of_range",
      "frame.payload.Binary.cells[0].grapheme_idx",
    );

    const duplicateDirty = frame({
      payload: {
        Binary: binaryPayload(
          1,
          [
            { y: 0, cols: 1 },
            { y: 0, cols: 1 },
          ],
          [
            [65, 0, 0, 0, 1 << 16, 0, 0],
            [66, 0, 0, 0, 1 << 16, 0, 0],
          ],
        ),
      },
    });
    expectDecodeError(
      () => decodeFrameUpdate(duplicateDirty, { rows: 2, cols: 1 }),
      "invalid_value",
      "frame.payload.Binary.row_meta[1]",
    );
  });
});
