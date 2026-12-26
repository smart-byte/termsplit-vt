import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  TINT_MASK,
  RendererResources,
  configureWebGPUResources,
  rendererResources,
  disposeRendererResources,
} from "../lib/renderers/webgpu-resources";
import type { AcceleratedFrame } from "../lib/renderers/frame-accelerator";
import type { TerminalCell } from "../lib/types";
import { placed } from "./fakes/placed-raster";

let pool: RendererResources;
let device: GPUDevice;
let destroyed: ReturnType<typeof vi.fn>[];
let nextFrame: FrameRequestCallback;
beforeEach(() => {
  destroyed = [];
  vi.stubGlobal("GPUTextureUsage", { TEXTURE_BINDING: 4, COPY_DST: 2, RENDER_ATTACHMENT: 16 });
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    nextFrame = callback;
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  vi.spyOn(performance, "now").mockReturnValue(0);
  device = {
    createTexture: () => {
      const destroy = vi.fn();
      destroyed.push(destroy);
      return { destroy };
    },
    queue: { copyExternalImageToTexture: vi.fn() },
  } as unknown as GPUDevice;
  pool = new RendererResources(device);
});
afterEach(() => {
  pool.dispose();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("shared WebGPU budgets and atlas ownership", () => {
  test("64 compatible panes share one pinned atlas page", () => {
    const pages = Array.from({ length: 64 }, () => pool.acquire("font-a", document)!);
    expect(new Set(pages).size).toBe(1);
    expect(pages[0].references).toBe(64);
    expect(pool.diagnostics().sharedAtlasBytes).toBe(4 * 1024 * 1024);
    for (const page of pages) pool.release(page);
    expect(pages[0].references).toBe(0);
  });
  test("never evicts pinned pages and reclaims only an unused page at the budget", () => {
    const pages = Array.from({ length: 8 }, (_, i) => pool.acquire(`font-${i}`, document)!);
    expect(pool.acquire("font-over-budget", document)).toBeUndefined();
    expect(destroyed.every((d) => d.mock.calls.length === 0)).toBe(true);
    pool.release(pages[3]);
    const next = pool.acquire("font-next", document)!;
    expect(next).not.toBe(pages[3]);
    expect(destroyed[3]).toHaveBeenCalledOnce();
    expect(destroyed[0]).not.toHaveBeenCalled();
    expect(pool.diagnostics().sharedAtlasBytes).toBe(32 * 1024 * 1024);
  });
  test("a full page remains intact for its existing users while a sibling gets another page", () => {
    const a = pool.acquire("font", document)!;
    const b = pool.acquire("font", document)!;
    a.full = true;
    pool.release(b);
    const replacement = pool.acquire("font", document)!;
    expect(replacement).not.toBe(a);
    expect(a.references).toBe(1);
    expect(destroyed[0]).not.toHaveBeenCalled();
  });
  test("failed surface reservations preserve prior accounting and released panes free capacity", () => {
    const a = {},
      b = {};
    expect(pool.reserveSurface(a, 100 * 1024 * 1024)).toBe(true);
    expect(pool.reserveSurface(b, 40 * 1024 * 1024)).toBe(false);
    expect(pool.reserveSurface(a, 129 * 1024 * 1024)).toBe(false);
    expect(pool.diagnostics().sharedSurfaceBytes).toBe(100 * 1024 * 1024);
    pool.releaseSurface(a);
    expect(pool.reserveSurface(b, 40 * 1024 * 1024)).toBe(true);
    expect(pool.diagnostics().activeSurfaces).toBe(1);
  });
  test("reclaims hidden resources before visible idle panes and protects recently active panes", () => {
    const focused = {},
      hidden = {},
      idle = {},
      busy = {};
    const order: string[] = [];
    const register = (owner: object, visible: boolean, name: string) => {
      pool.updatePane(owner, visible, false, true, () => {
        order.push(name);
        pool.releaseSurface(owner);
        pool.removePane(owner);
      });
      expect(pool.reserveSurface(owner, 32 * 1024 * 1024)).toBe(true);
    };
    register(idle, true, "idle");
    register(hidden, false, "hidden");
    register(busy, true, "busy");
    vi.mocked(performance.now).mockReturnValue(3000);
    pool.updatePane(busy, true, false, true, () => {
      throw Error("busy pane reclaimed");
    });
    pool.updatePane(focused, true, true, true, () => {});
    expect(pool.reserveSurface(focused, 96 * 1024 * 1024)).toBe(true);
    expect(order).toEqual(["hidden", "idle"]);
    expect(pool.diagnostics().sharedSurfaceBytes).toBe(128 * 1024 * 1024);
    expect(pool.reserveSurface(focused, 100 * 1024 * 1024)).toBe(false);
  });
  test("an impossible surface allocation cannot evict other panes", () => {
    const a = {},
      b = {},
      reclaim = vi.fn();
    pool.updatePane(a, false, false, false, reclaim);
    pool.reserveSurface(a, 1);
    pool.updatePane(b, true, true, true, () => {});
    expect(pool.reserveSurface(b, 129 * 1024 * 1024)).toBe(false);
    expect(reclaim).not.toHaveBeenCalled();
  });
  test("an unfocused requester cannot evict a visible pane", () => {
    const a = {},
      b = {},
      reclaim = vi.fn();
    pool.updatePane(a, true, false, false, reclaim);
    pool.reserveSurface(a, 128 * 1024 * 1024);
    vi.mocked(performance.now).mockReturnValue(10000);
    pool.updatePane(b, true, false, true, () => {});
    expect(pool.reserveSurface(b, 1)).toBe(false);
    expect(reclaim).not.toHaveBeenCalled();
  });
  test("wakes only waiters for the freed resource and cancels disposed waiters", () => {
    const a = {},
      b = {},
      c = {};
    const atlasWake = vi.fn(),
      surfaceWake = vi.fn(),
      canceled = vi.fn();
    const page = pool.acquire("font", document)!;
    pool.reserveSurface(a, 100);
    pool.waitForCapacity(b, "atlas", atlasWake);
    pool.waitForCapacity(c, "surface", surfaceWake);
    pool.waitForCapacity(a, "surface", canceled);
    pool.cancelWaiter(a);
    pool.releaseSurface(a);
    expect(surfaceWake).toHaveBeenCalledOnce();
    expect(atlasWake).not.toHaveBeenCalled();
    expect(canceled).not.toHaveBeenCalled();
    pool.release(page);
    expect(atlasWake).toHaveBeenCalledOnce();
  });
  test("resource limits can be configured before use but cannot evict a live pool", () => {
    expect(() => configureWebGPUResources({ atlasBytes: 0 })).toThrow(RangeError);
    configureWebGPUResources({ surfaceBytes: 256 * 1024 * 1024 });
    const live = rendererResources(device);
    expect(live.reserveSurface({}, 160 * 1024 * 1024)).toBe(true);
    expect(() => configureWebGPUResources({ surfaceBytes: 1 })).toThrow("before opening");
    disposeRendererResources(device);
    configureWebGPUResources({ surfaceBytes: 128 * 1024 * 1024 });
  });
  test("raster time is shared until the next animation frame", () => {
    expect(pool.spendRaster(0)).toBe(true);
    vi.mocked(performance.now).mockReturnValue(8);
    expect(pool.spendRaster(0)).toBe(true);
    vi.mocked(performance.now).mockReturnValue(8.5);
    expect(pool.spendRaster(8)).toBe(false);
    nextFrame(16);
    expect(pool.spendRaster(0)).toBe(true);
  });
  test("a pane with a larger budget may use what other panes left of it", () => {
    expect(pool.spendRaster(0)).toBe(true);
    vi.mocked(performance.now).mockReturnValue(40);
    expect(pool.spendRaster(8)).toBe(false);
    expect(pool.spendRaster(40)).toBe(true);
    vi.mocked(performance.now).mockReturnValue(40.5);
    expect(pool.spendRaster(40)).toBe(false);
  });
});

describe("shared glyph identities", () => {
  function fixture(monochrome = true) {
    const frame = {
      cellWidth: 8,
      cursor: { key: "block" },
      rasterize: vi.fn(placed(16, 24, -4, monochrome)),
    } as unknown as AcceleratedFrame;
    const cell = {
      codepoint: 0x2588,
      width: 1,
      flags: 0,
      fg_r: 255,
      fg_g: 0,
      fg_b: 0,
      bg_r: 0,
      bg_g: 0,
      bg_b: 0,
      grapheme_len: 0,
    } as TerminalCell;
    return { frame, cell, page: pool.acquire("font", document)! };
  }
  test("reuses a mask-supported shape across text colors and preserves per-cell width and subpixel phase", () => {
    const { page, frame, cell } = fixture();
    const red = page.tile(cell, undefined, 0, frame, "text", () => {});
    const blue = page.tile({ ...cell, fg_r: 0, fg_b: 255 }, undefined, 0, frame, "text", () => {});
    expect(blue).toBe(red);
    expect(red?.inkFlags).toBe(TINT_MASK);
    expect(frame.rasterize).toHaveBeenCalledTimes(1);
    expect(vi.mocked(frame.rasterize).mock.calls[0][0].fg_g).toBe(255);
    page.tile({ ...cell, width: 2 }, undefined, 0, frame, "text", () => {});
    frame.cellWidth = 8.25;
    page.tile(cell, undefined, 1, frame, "text", () => {});
    expect(frame.rasterize).toHaveBeenCalledTimes(3);
  });
  test("hover decorations have distinct shared cache entries and never tint blue ink as a mask", () => {
    const { page, frame, cell } = fixture();
    const plain = page.tile(cell, undefined, 0, frame, "text", () => {});
    const hover = page.tile({ ...cell, hoverUnderlines: 1 }, undefined, 0, frame, "text", () => {});
    const both = page.tile({ ...cell, hoverUnderlines: 2 }, undefined, 0, frame, "text", () => {});
    expect(hover).not.toBe(plain);
    expect(both).not.toBe(hover);
    expect(hover?.inkFlags).toBe(0);
    expect(page.tile(cell, undefined, 0, frame, "text", () => {})).toBe(plain);
    expect(page.tile({ ...cell, hoverUnderlines: 1 }, undefined, 0, frame, "text", () => {})).toBe(
      hover,
    );
    expect(vi.mocked(frame.rasterize).mock.calls.map((c) => c[3])).toEqual([
      "mask",
      "text",
      "text",
    ]);
  });
  test("font glyphs retain RGBA painting and classification is reused", () => {
    const { page, frame, cell } = fixture(false);
    const red = page.tile(cell, undefined, 0, frame, "text", () => {});
    const blue = page.tile({ ...cell, fg_r: 0, fg_b: 255 }, undefined, 0, frame, "text", () => {});
    expect(red?.inkFlags).toBe(0);
    expect(blue).not.toBe(red);
    expect(vi.mocked(frame.rasterize).mock.calls.map((c) => c[3])).toEqual([
      "mask",
      "text",
      "text",
    ]);
  });
  test("colored underlines use the RGBA path, and glyph rejection is cached", () => {
    const { page, frame, cell } = fixture();
    page.tile(
      { ...cell, ul_colored: true, ul_r: 80, ul_g: 90, ul_b: 100 },
      undefined,
      0,
      frame,
      "text",
      () => {},
    );
    expect(vi.mocked(frame.rasterize).mock.calls[0][3]).toBe("text");
    vi.mocked(frame.rasterize).mockReturnValue(null);
    expect(page.tile(cell, undefined, 0, frame, "text", () => {})).toBeNull();
    expect(page.tile(cell, undefined, 0, frame, "text", () => {})).toBeNull();
    expect(frame.rasterize).toHaveBeenCalledTimes(2);
  });
});
