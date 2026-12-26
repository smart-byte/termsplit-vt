/**
 * Kitty graphics on FrameStateSource:
 *   - placement list semantics (replace when present, keep when absent, empty clears)
 *   - ingestImage() decode paths (png via Blob, rgb/rgba via ImageData) through
 *     the injectable decoder seam
 *   - bitmap-arrival repaint trigger (needsFullRedraw)
 *   - dropImages() eviction sync (producer ImagesDropped push)
 */

import { beforeEach, describe, expect, test, vi } from "vitest";
import { FrameStateSource } from "../lib/sources/frame-source";
import { TERMINAL_RESOURCE_LIMITS } from "../lib/resource-decoder";
import type { DirtyRow, FramePayload, FrameRow, FrameUpdate, WireCell } from "../lib/types/frame";
import type { GraphicsPlacement } from "../lib/types";

function makeCell(overrides: Partial<WireCell> = {}): WireCell {
  return {
    codepoint: 0x20,
    fg: "Default",
    bg: "Default",
    flags: 0,
    width: 1,
    hyperlink_id: 0,
    grapheme_idx: 0,
    ...overrides,
  };
}

type FrameOverrides = {
  session_id?: string;
  stream_epoch?: string;
  sequence?: number;
  full_redraw?: boolean;
  rows?: FrameRow[];
  dirty_rows?: DirtyRow[];
  graphics?: GraphicsPlacement[];
};

function makeFrame(overrides: FrameOverrides = {}): FrameUpdate {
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

function placement(overrides: Partial<GraphicsPlacement> = {}): GraphicsPlacement {
  return { image_id: 1, row: 0, col: 0, cols: 1, rows: 1, z: 0, ...overrides };
}

const oneRow = (): FrameRow[] => [{ cells: [makeCell()], wrapped: false }];

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

function pngHeader(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(24);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.set([0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52], 8);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

describe("FrameStateSource graphics placements", () => {
  let src: FrameStateSource;

  beforeEach(() => {
    src = new FrameStateSource();
  });

  test("empty before any frame", () => {
    expect(src.getGraphicsPlacements()).toEqual([]);
  });

  test("a frame with graphics replaces the placement list", () => {
    const a = placement({ image_id: 1 });
    const b = placement({ image_id: 2, row: 3 });
    src.onFrame(makeFrame({ sequence: 1, full_redraw: true, rows: oneRow(), graphics: [a] }));
    expect(src.getGraphicsPlacements()).toEqual([a]);

    src.onFrame(makeFrame({ sequence: 2, dirty_rows: [], graphics: [b] }));
    expect(src.getGraphicsPlacements()).toEqual([b]);
  });

  test("absent graphics keeps the previous placements", () => {
    const a = placement({ image_id: 1 });
    src.onFrame(makeFrame({ sequence: 1, full_redraw: true, rows: oneRow(), graphics: [a] }));
    src.onFrame(makeFrame({ sequence: 2, dirty_rows: [] }));
    expect(src.getGraphicsPlacements()).toEqual([a]);
  });

  test("an empty graphics array clears the placements", () => {
    src.onFrame(
      makeFrame({ sequence: 1, full_redraw: true, rows: oneRow(), graphics: [placement()] }),
    );
    src.onFrame(makeFrame({ sequence: 2, dirty_rows: [], graphics: [] }));
    expect(src.getGraphicsPlacements()).toEqual([]);
  });

  test("source rects and cell offsets pass through untouched", () => {
    const a = placement({ image_id: 1, src: [1, 2, 3, 4], off: [5, 6] });
    src.onFrame(makeFrame({ sequence: 1, full_redraw: true, rows: oneRow(), graphics: [a] }));
    expect(src.getGraphicsPlacements()).toEqual([a]);
  });

  test("a changed placement list forces a redraw even before its bitmap decodes", () => {
    src.onFrame(makeFrame({ sequence: 1, full_redraw: true, rows: oneRow() }));
    src.clearDirty();
    expect(src.needsFullRedraw()).toBe(false);

    // Incremental frame, no dirty rows, new placement whose bitmap has NOT
    // been ingested: without the placement-change trigger nothing repaints
    // until the decode lands.
    src.onFrame(makeFrame({ sequence: 2, dirty_rows: [], graphics: [placement({ image_id: 9 })] }));
    expect(src.needsFullRedraw()).toBe(true);

    src.clearDirty();
    // Clearing the list is a change too (drives the erase repaint).
    src.onFrame(makeFrame({ sequence: 3, dirty_rows: [], graphics: [] }));
    expect(src.needsFullRedraw()).toBe(true);
  });

  test("an unchanged placement list does not force a redraw", () => {
    src.onFrame(
      makeFrame({
        sequence: 1,
        full_redraw: true,
        rows: oneRow(),
        graphics: [placement({ image_id: 9 })],
      }),
    );
    src.clearDirty();

    src.onFrame(makeFrame({ sequence: 2, dirty_rows: [], graphics: [placement({ image_id: 9 })] }));
    expect(src.needsFullRedraw()).toBe(false);
  });
});

describe("FrameStateSource.ingestImage", () => {
  let src: FrameStateSource;

  beforeEach(() => {
    src = new FrameStateSource();
  });

  test("getGraphicsImage returns null for unknown ids", () => {
    expect(src.getGraphicsImage(42)).toBeNull();
  });

  test("rgb data expands to rgba with alpha 255 and caches the decoded bitmap", async () => {
    const decoded: Array<Blob | ImageData> = [];
    const bitmap = { stub: "rgb" } as unknown as ImageBitmap;
    src.setImageDecoder(async (source) => {
      decoded.push(source);
      return bitmap;
    });

    src.ingestImage(5, "rgb", 2, 1, new Uint8Array([10, 20, 30, 40, 50, 60]));
    await flush();

    expect(decoded).toHaveLength(1);
    const img = decoded[0] as ImageData;
    expect(img.width).toBe(2);
    expect(img.height).toBe(1);
    expect(Array.from(img.data)).toEqual([10, 20, 30, 255, 40, 50, 60, 255]);
    expect(src.getGraphicsImage(5)).toBe(bitmap);
  });

  test("rgba data passes through unchanged", async () => {
    const decoded: Array<Blob | ImageData> = [];
    src.setImageDecoder(async (source) => {
      decoded.push(source);
      return {} as ImageBitmap;
    });

    src.ingestImage(6, "rgba", 1, 2, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    await flush();

    const img = decoded[0] as ImageData;
    expect(img.width).toBe(1);
    expect(img.height).toBe(2);
    expect(Array.from(img.data)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  test("png bytes decode through the seam as an image/png Blob", async () => {
    const decoded: Array<Blob | ImageData> = [];
    const bitmap = { stub: "png" } as unknown as ImageBitmap;
    src.setImageDecoder(async (source) => {
      decoded.push(source);
      return bitmap;
    });

    const bytes = pngHeader(4, 4);
    src.ingestImage(9, "png", 4, 4, bytes);
    await flush();

    expect(decoded).toHaveLength(1);
    const blob = decoded[0] as Blob;
    expect(blob).toBeInstanceOf(Blob);
    expect(blob.type).toBe("image/png");
    expect(blob.size).toBe(bytes.byteLength);
    expect(src.getGraphicsImage(9)).toBe(bitmap);
  });

  test("rejects invalid dimensions and raw lengths before calling the decoder", async () => {
    const decode = vi.fn(async () => ({}) as ImageBitmap);
    const errors: Array<{ code: string; path: string }> = [];
    const resourceErrors: Array<{ code: string; path: string }> = [];
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    src.setImageDecoder(decode);
    src.onProtocolError = (error) => errors.push(error);
    src.onResourceError = (error) => resourceErrors.push(error);

    src.ingestImage(1, "rgba", 2, 1, new Uint8Array(7));
    src.ingestImage(2, "png", 2, 2, pngHeader(3, 2));
    await flush();

    expect(decode).not.toHaveBeenCalled();
    expect(errors.map(({ code, path }) => ({ code, path }))).toEqual([
      { code: "dimension_mismatch", path: "image.data" },
      { code: "dimension_mismatch", path: "image.data" },
    ]);
    expect(resourceErrors.map(({ code, path }) => ({ code, path }))).toEqual(
      errors.map(({ code, path }) => ({ code, path })),
    );
    expect(src.getDiagnostics()).toMatchObject({
      frameRejectionCount: 0,
      resourceRejectionCount: 2,
      lastRejection: { kind: "resource", code: "dimension_mismatch", path: "image.data" },
    });
    errorSpy.mockRestore();
  });

  test("reports decoder failures without logging payload-controlled exceptions", async () => {
    const secret = "terminal-controlled-decoder-detail";
    const errors: Array<{ code: string; path: string }> = [];
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    src.setImageDecoder(async () => {
      throw new Error(secret);
    });
    src.onProtocolError = (error) => errors.push(error);

    src.ingestImage(3, "rgba", 1, 1, new Uint8Array([1, 2, 3, 255]));
    await flush();

    expect(errors.map(({ code, path }) => ({ code, path }))).toEqual([
      { code: "invalid_value", path: "image.data" },
    ]);
    expect(errorSpy.mock.calls.flat().join(" ")).not.toContain(secret);
    errorSpy.mockRestore();
  });

  test("bounds concurrent browser decodes", async () => {
    const resolutions: Array<(bitmap: ImageBitmap) => void> = [];
    const errors: Array<{ code: string; path: string }> = [];
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    src.setImageDecoder(
      () =>
        new Promise<ImageBitmap>((resolve) => {
          resolutions.push(resolve);
        }),
    );
    src.onProtocolError = (error) => errors.push(error);

    for (let id = 1; id <= TERMINAL_RESOURCE_LIMITS.maxConcurrentImageDecodes + 1; id++) {
      src.ingestImage(id, "rgba", 1, 1, new Uint8Array([id, 0, 0, 255]));
    }
    await flush();

    expect(resolutions).toHaveLength(TERMINAL_RESOURCE_LIMITS.maxConcurrentImageDecodes);
    expect(errors.map(({ code, path }) => ({ code, path }))).toEqual([
      { code: "limit_exceeded", path: "image.pending" },
    ]);

    for (const resolve of resolutions) resolve({ close: () => {} } as ImageBitmap);
    await flush();
    src.dispose();
    errorSpy.mockRestore();
  });

  test("evicts the least-recently-used bitmap before exceeding decoded memory", async () => {
    const closeFirst = vi.fn();
    const closeSecond = vi.fn();
    const evictions = vi.fn();
    src.onResourceEviction = evictions;
    const bitmaps = [
      { id: 1, close: closeFirst },
      { id: 2, close: closeSecond },
      { id: 3, close: vi.fn() },
    ] as unknown as ImageBitmap[];
    src.setImageDecoder(async () => bitmaps.shift()!);

    const large = pngHeader(4_000, 4_000);
    src.ingestImage(1, "png", 4_000, 4_000, large);
    await flush();
    src.ingestImage(2, "png", 4_000, 4_000, large);
    await flush();

    // Touch id 1 so id 2 becomes the least-recently-used resident bitmap.
    expect(src.getGraphicsImage(1)).not.toBeNull();
    src.ingestImage(3, "png", 4_000, 4_000, large);
    await flush();

    expect(src.getGraphicsImage(1)).not.toBeNull();
    expect(src.getGraphicsImage(2)).toBeNull();
    expect(src.getGraphicsImage(3)).not.toBeNull();
    expect(closeFirst).not.toHaveBeenCalled();
    expect(closeSecond).toHaveBeenCalledOnce();
    expect(evictions).toHaveBeenCalledWith({
      resource: "image",
      reason: "resident-budget",
      total: 1,
    });
    expect(src.getDiagnostics()).toMatchObject({
      imageEvictionCount: 1,
      residentImageCount: 2,
    });
  });

  test("re-transmission replaces the cached bitmap", async () => {
    const closeFirst = vi.fn();
    const first = { gen: 1, close: closeFirst } as unknown as ImageBitmap;
    const second = { gen: 2 } as unknown as ImageBitmap;
    let next = first;
    src.setImageDecoder(async () => next);

    src.ingestImage(3, "rgba", 1, 1, new Uint8Array([0, 0, 0, 255]));
    await flush();
    expect(src.getGraphicsImage(3)).toBe(first);

    next = second;
    src.ingestImage(3, "rgba", 1, 1, new Uint8Array([255, 255, 255, 255]));
    await flush();
    expect(src.getGraphicsImage(3)).toBe(second);
    expect(closeFirst).toHaveBeenCalledOnce();
  });

  test("an attach-time image arriving before the new epoch Full remains resident", async () => {
    const closeOld = vi.fn();
    const oldBitmap = { epoch: "old", close: closeOld } as unknown as ImageBitmap;
    const newBitmap = { epoch: "new" } as unknown as ImageBitmap;
    let next = oldBitmap;
    src.setImageDecoder(async () => next);

    src.onFrame(
      makeFrame({
        session_id: "session-a",
        stream_epoch: "epoch-a",
        sequence: 1,
        full_redraw: true,
        rows: oneRow(),
        graphics: [placement({ image_id: 3 })],
      }),
    );
    src.ingestImage(3, "rgba", 1, 1, new Uint8Array([0, 0, 0, 255]));
    await flush();

    src.beginFrameStream();
    expect(closeOld).toHaveBeenCalledOnce();
    next = newBitmap;
    // ForceFullRedraw re-sends placed image bytes before the frame event.
    src.ingestImage(3, "rgba", 1, 1, new Uint8Array([255, 255, 255, 255]));
    await flush();
    src.onFrame(
      makeFrame({
        session_id: "session-a",
        stream_epoch: "epoch-b",
        sequence: 1,
        full_redraw: true,
        rows: oneRow(),
        graphics: [placement({ image_id: 3 })],
      }),
    );

    expect(src.getGraphicsImage(3)).toBe(newBitmap);
  });

  test("a stale decode never overwrites a newer re-transmission", async () => {
    const slow = { gen: "slow" } as unknown as ImageBitmap;
    const fast = { gen: "fast" } as unknown as ImageBitmap;
    let resolveSlow!: (b: ImageBitmap) => void;
    const decoders: Array<Promise<ImageBitmap>> = [
      new Promise<ImageBitmap>((r) => {
        resolveSlow = r;
      }),
      Promise.resolve(fast),
    ];
    src.setImageDecoder(() => decoders.shift()!);

    src.ingestImage(4, "rgba", 1, 1, new Uint8Array([1, 1, 1, 255]));
    src.ingestImage(4, "rgba", 1, 1, new Uint8Array([2, 2, 2, 255]));
    await flush();
    expect(src.getGraphicsImage(4)).toBe(fast);

    resolveSlow(slow);
    await flush();
    expect(src.getGraphicsImage(4)).toBe(fast);
  });

  test("bitmap arrival for an id referenced by current placements requests a repaint", async () => {
    const invalidated = vi.fn();
    src.onRenderInvalidated(invalidated);
    src.onFrame(
      makeFrame({
        sequence: 1,
        full_redraw: true,
        rows: oneRow(),
        graphics: [placement({ image_id: 7 })],
      }),
    );
    src.clearDirty();
    invalidated.mockClear();
    expect(src.needsFullRedraw()).toBe(false);

    src.setImageDecoder(async () => ({}) as ImageBitmap);
    src.ingestImage(7, "rgba", 1, 1, new Uint8Array([1, 2, 3, 255]));
    await flush();

    expect(src.needsFullRedraw()).toBe(true);
    expect(invalidated).toHaveBeenCalledOnce();
  });

  test("bitmap arrival for an unreferenced id does not repaint", async () => {
    const invalidated = vi.fn();
    src.onRenderInvalidated(invalidated);
    src.onFrame(makeFrame({ sequence: 1, full_redraw: true, rows: oneRow() }));
    src.clearDirty();
    invalidated.mockClear();

    src.setImageDecoder(async () => ({}) as ImageBitmap);
    src.ingestImage(99, "rgba", 1, 1, new Uint8Array([1, 2, 3, 255]));
    await flush();

    expect(src.needsFullRedraw()).toBe(false);
    expect(invalidated).not.toHaveBeenCalled();
  });
});

describe("FrameStateSource.dropImages", () => {
  let src: FrameStateSource;

  beforeEach(() => {
    src = new FrameStateSource();
  });

  test("removes the cached bitmap and calls close() when available", async () => {
    let closed = 0;
    const bitmap = {
      close: () => {
        closed++;
      },
    } as unknown as ImageBitmap;
    src.setImageDecoder(async () => bitmap);
    src.ingestImage(5, "rgba", 1, 1, new Uint8Array([1, 2, 3, 255]));
    await flush();
    expect(src.getGraphicsImage(5)).toBe(bitmap);

    src.dropImages([5]);
    expect(src.getGraphicsImage(5)).toBeNull();
    expect(closed).toBe(1);
  });

  test("tolerates bitmaps without close() (decoder stubs)", async () => {
    src.setImageDecoder(async () => ({}) as ImageBitmap);
    src.ingestImage(6, "rgba", 1, 1, new Uint8Array([1, 2, 3, 255]));
    await flush();

    src.dropImages([6]);
    expect(src.getGraphicsImage(6)).toBeNull();
  });

  test("an in-flight decode for a dropped id discards when it lands", async () => {
    let resolveDecode!: (b: ImageBitmap) => void;
    src.setImageDecoder(
      () =>
        new Promise<ImageBitmap>((r) => {
          resolveDecode = r;
        }),
    );
    src.ingestImage(4, "rgba", 1, 1, new Uint8Array([1, 1, 1, 255]));
    src.dropImages([4]);

    resolveDecode({} as ImageBitmap);
    await flush();
    expect(src.getGraphicsImage(4)).toBeNull();
  });

  test("dropping unknown ids is a no-op", () => {
    expect(() => src.dropImages([99])).not.toThrow();
    expect(src.getGraphicsImage(99)).toBeNull();
  });

  test("dropping an id referenced by live placements requests a repaint", async () => {
    const invalidated = vi.fn();
    src.onRenderInvalidated(invalidated);
    src.setImageDecoder(async () => ({}) as ImageBitmap);
    src.ingestImage(7, "rgba", 1, 1, new Uint8Array([1, 2, 3, 255]));
    await flush();
    src.onFrame(
      makeFrame({
        sequence: 1,
        full_redraw: true,
        rows: oneRow(),
        graphics: [placement({ image_id: 7 })],
      }),
    );
    src.clearDirty();
    invalidated.mockClear();
    expect(src.needsFullRedraw()).toBe(false);

    // Shouldn't happen (the producer drops placements before freeing images),
    // but stale pixels are worse than an extra repaint.
    src.dropImages([7]);
    expect(src.needsFullRedraw()).toBe(true);
    expect(invalidated).toHaveBeenCalledOnce();
  });

  test("dropping an unreferenced id does not repaint", async () => {
    const invalidated = vi.fn();
    src.onRenderInvalidated(invalidated);
    src.setImageDecoder(async () => ({}) as ImageBitmap);
    src.ingestImage(8, "rgba", 1, 1, new Uint8Array([1, 2, 3, 255]));
    await flush();
    src.onFrame(makeFrame({ sequence: 1, full_redraw: true, rows: oneRow() }));
    src.clearDirty();
    invalidated.mockClear();

    src.dropImages([8]);
    expect(src.needsFullRedraw()).toBe(false);
    expect(invalidated).not.toHaveBeenCalled();
  });
});

describe("FrameStateSource.dispose graphics teardown", () => {
  let src: FrameStateSource;

  beforeEach(() => {
    src = new FrameStateSource();
  });

  test("closes resident bitmaps and drops them", async () => {
    let closed = 0;
    const bitmap = { close: () => closed++ } as unknown as ImageBitmap;
    src.setImageDecoder(async () => bitmap);
    src.ingestImage(5, "rgba", 1, 1, new Uint8Array([1, 1, 1, 255]));
    await flush();
    expect(src.getGraphicsImage(5)).toBe(bitmap);

    src.dispose();
    expect(closed).toBe(1);
    expect(src.getGraphicsImage(5)).toBeNull();
  });

  // dispose() must invalidate in-flight decode tokens, else a bitmap that resolves
  // after dispose re-populates the cleared map and never closes.
  test("an in-flight decode landing after dispose closes itself, never re-populating", async () => {
    let resolveDecode!: (b: ImageBitmap) => void;
    let closed = 0;
    src.setImageDecoder(
      () =>
        new Promise<ImageBitmap>((r) => {
          resolveDecode = r;
        }),
    );
    src.ingestImage(4, "rgba", 1, 1, new Uint8Array([1, 1, 1, 255]));
    src.dispose();

    resolveDecode({ close: () => closed++ } as unknown as ImageBitmap);
    await flush();
    expect(closed).toBe(1);
    expect(src.getGraphicsImage(4)).toBeNull();
  });

  test("is idempotent with resident images", async () => {
    src.setImageDecoder(async () => ({ close: () => {} }) as unknown as ImageBitmap);
    src.ingestImage(8, "rgba", 1, 1, new Uint8Array([1, 1, 1, 255]));
    await flush();
    src.dispose();
    expect(() => src.dispose()).not.toThrow();
  });
});
