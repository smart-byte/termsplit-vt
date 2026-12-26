import { describe, it, expect, vi } from "vitest";
import { VtEngine } from "../vt-engine";
import type { FrameUpdate } from "../types/frame";
import { createStateSource, type CreateStateSourceOptions } from "./factory";

function fullRedraw(rowCount: number): FrameUpdate {
  return {
    sequence: 1,
    payload: {
      Full: Array.from({ length: rowCount }, () => ({ wrapped: false, cells: [] })),
    },
    hyperlinks: [],
    cursor: { x: 0, y: 0, visible: true, blinking: false, shape: "Block" },
    modes: 0,
  };
}

describe("createStateSource", () => {
  it("frame backend returns a frame-fed source", () => {
    const handle = createStateSource({ backend: "frames" });
    expect(handle.kind).toBe("frame");
    expect(handle.source.getDimensions()).toEqual({ cols: 80, rows: 24 });
    handle.feedFrame!(fullRedraw(3));
    expect(handle.source.getDimensions().rows).toBe(3);
    handle.dispose();
  });

  it("frame backend honors requested initial dimensions", () => {
    const handle = createStateSource({ backend: "frames", cols: 20, rows: 4 });
    expect(handle.source.getDimensions()).toEqual({ cols: 20, rows: 4 });
    handle.dispose();
  });

  it("wasm backend returns a byte-fed source", async () => {
    const engine = await VtEngine.load();
    const handle = createStateSource({ backend: "wasm", engine, cols: 20, rows: 4 });
    const invalidated = vi.fn();
    handle.source.onRenderInvalidated(invalidated);
    expect(handle.kind).toBe("bytes");
    handle.feedBytes!(new TextEncoder().encode("hi"));
    handle.sync();
    expect(handle.source.getDimensions()).toEqual({ cols: 20, rows: 4 });
    expect(invalidated).toHaveBeenCalledOnce();
    handle.dispose();
  });

  it("wasm backend requires a ghostty module", () => {
    expect(() =>
      createStateSource({ backend: "wasm" } as unknown as CreateStateSourceOptions),
    ).toThrow(/requires a loaded/);
  });

  it("rejects contradictory producer configuration at runtime", () => {
    expect(() =>
      createStateSource({
        backend: "frames",
        engine: {} as VtEngine,
      } as unknown as CreateStateSourceOptions),
    ).toThrow(/does not accept/);
  });
});
