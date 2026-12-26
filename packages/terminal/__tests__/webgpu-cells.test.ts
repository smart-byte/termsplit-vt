import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { RenderCoordinator } from "../lib/render-coordinator";
import { disposeRendererResources, rendererResources } from "../lib/renderers/webgpu-resources";
import { prepareTerminalCanvasRead, WebGPUCells } from "../lib/renderers/webgpu-cells";
import type { AcceleratedFrame } from "../lib/renderers/frame-accelerator";
import type { RendererDevice } from "../lib/renderers/webgpu-device";
import { acquireRendererDevice, releaseRendererDevice } from "../lib/renderers/webgpu-device";
import { CellFlags } from "../lib/types";
import { VtEngine, WasmStateSource, type VtTerminal } from "../lib/vt-engine";
import { placed } from "./fakes/placed-raster";

vi.mock("../lib/renderers/webgpu-device", () => ({
  acquireRendererDevice: vi.fn(),
  releaseRendererDevice: vi.fn(),
}));

const writes: { buffer: object; offset: number; size: number; data: Uint8Array }[] = [];
const uniformWrite = (w: (typeof writes)[number]) =>
  ((w.buffer as { desc: GPUBufferDescriptor }).desc.usage & GPUBufferUsage.UNIFORM) !== 0;
const gridBuffer = () => writes.find((w) => w.size === 9 * 16)!.buffer;
let shared: RendererDevice;
let destroy: ReturnType<typeof vi.fn>;
let context: {
  configure: ReturnType<typeof vi.fn>;
  unconfigure: ReturnType<typeof vi.fn>;
  getCurrentTexture: () => object;
};
const instances: WebGPUCells[] = [];

beforeEach(() => {
  vi.spyOn(performance, "now").mockReturnValue(0);
  vi.stubGlobal("GPUBufferUsage", { UNIFORM: 64, STORAGE: 128, COPY_DST: 8 });
  vi.stubGlobal("GPUTextureUsage", {
    TEXTURE_BINDING: 4,
    COPY_DST: 2,
    COPY_SRC: 1,
    RENDER_ATTACHMENT: 16,
  });
  writes.length = 0;
  destroy = vi.fn();
  const texture = () => ({ createView: () => ({}), destroy });
  const pass = {
    setPipeline: vi.fn(),
    setBindGroup: vi.fn(),
    setScissorRect: vi.fn(),
    draw: vi.fn(),
    end: vi.fn(),
  };
  const device = {
    limits: { maxTextureDimension2D: 8192, maxStorageBufferBindingSize: 128 * 1024 * 1024 },
    createTexture: texture,
    createBuffer: (desc: object) => ({ desc, destroy }),
    createBindGroup: () => ({}),
    createCommandEncoder: () => ({ beginRenderPass: () => pass, finish: () => ({}) }),
    queue: {
      copyExternalImageToTexture: vi.fn(),
      submit: vi.fn(),
      writeTexture: vi.fn(),
      writeBuffer: (
        buffer: object,
        offset: number,
        data: ArrayBuffer,
        from = 0,
        size = data.byteLength,
      ) => {
        writes.push({ buffer, offset, size, data: new Uint8Array(data, from, size).slice() });
      },
    },
  };
  shared = {
    device,
    pipeline: { getBindGroupLayout: () => ({}) },
    rasterPipeline: { getBindGroupLayout: () => ({}) },
    format: "bgra8unorm",
    listeners: new Set(),
    failed: false,
    references: 1,
  } as unknown as RendererDevice;
  vi.mocked(acquireRendererDevice).mockResolvedValue(shared);
  context = { configure: vi.fn(), unconfigure: vi.fn(), getCurrentTexture: texture };
  const original = HTMLCanvasElement.prototype.getContext;
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (
    this: HTMLCanvasElement,
    kind: string,
    ...args: unknown[]
  ) {
    if (kind === "webgpu") return context;
    const ctx = Reflect.apply(original, this, [kind, ...args]);
    if (kind === "2d")
      ctx.getImageData = (_x: number, _y: number, width: number, height: number) => ({
        data: new Uint8ClampedArray(width * height * 4),
      });
    return ctx;
  } as HTMLCanvasElement["getContext"]);
});
afterEach(() => {
  for (const instance of instances.splice(0)) instance.dispose();
  disposeRendererResources(shared.device);
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function fixture(colorSpace: PredefinedColorSpace = "srgb") {
  const canvas = document.createElement("canvas");
  const host = document.createElement("div");
  host.append(canvas);
  document.body.append(host);
  const request = vi.fn();
  const gpu = new WebGPUCells(canvas, request, colorSpace);
  instances.push(gpu);
  await gpu.ready;
  const dirty = new Set<number>();
  let full = true;
  const cell = {
    codepoint: 65,
    fg_r: 255,
    fg_g: 255,
    fg_b: 255,
    bg_r: 0,
    bg_g: 0,
    bg_b: 0,
    flags: 0,
    width: 1,
    hyperlink_id: 0,
    grapheme_len: 0,
  };
  const source = {
    getLine: () => [cell, cell],
    getDimensions: () => ({ cols: 2, rows: 4 }),
    getCursor: () => ({ x: 0, y: 0, visible: false }),
    isRowDirty: (y: number) => dirty.has(y),
    needsFullRedraw: () => full,
    clearDirty: vi.fn(),
  };
  const image = document.createElement("canvas");
  image.width = 8;
  image.height = 16;
  const frame: AcceleratedFrame = {
    source,
    cols: 2,
    rows: 4,
    width: 32,
    height: 64,
    cellWidth: 8,
    cellHeight: 16,
    revision: 0,
    rasterKey: "test-font",
    backgroundColor: () => 0,
    forceAll: false,
    scroll: null,
    cursor: { x: 0, y: 0, visible: false, key: "block" },
    rasterize: vi.fn(placed(8, 16, 0, true)),
    gutterKey: "0",
    rasterizeGutter: () => image,
  };
  return {
    gpu,
    canvas,
    frame,
    source,
    dirty,
    request,
    setFull: (value: boolean) => {
      full = value;
    },
  };
}

describe("WebGPU retained projection", () => {
  test("text blink changes a uniform without uploading cells or rasterizing glyphs", async () => {
    const { gpu, frame, source, setFull } = await fixture();
    source.getLine()[0].flags = 1 << 6;
    expect(gpu.paint(frame)).toBe(true);
    setFull(false);
    const uploaded = gpu.getStatus().uploadedRows;
    vi.mocked(frame.rasterize).mockClear();
    writes.length = 0;
    frame.textBlinkVisible = false;
    frame.textBlinkDamage = new Set([0, 1, 2, 3]);
    expect(gpu.paint(frame)).toBe(true);
    expect(gpu.getStatus().uploadedRows).toBe(uploaded);
    expect(frame.rasterize).not.toHaveBeenCalled();
    const uniform = writes.find(uniformWrite)!;
    expect(new Uint32Array(uniform.data.buffer)[7]).toBe(2);
  });
  test("retains rejected glyph rows on the GPU and uploads again only when damaged", async () => {
    const { gpu, frame, source, dirty, setFull } = await fixture();
    const ordinary = source.getLine()[0];
    const unusual = { ...ordinary, codepoint: 66 };
    source.getLine = (y?: number) => (y === 0 ? [unusual, ordinary] : [ordinary, ordinary]);
    const raster = frame.rasterize;
    frame.rasterize = (cell, ...args) => (cell.codepoint === 66 ? null : raster(cell, ...args));
    frame.rasterizeRows = vi.fn(() => document.createElement("canvas"));
    expect(gpu.paint(frame)).toBe(true);
    expect(gpu.getStatus()).toMatchObject({ active: "webgpu", rasterRows: 2 });
    expect([...vi.mocked(frame.rasterizeRows).mock.calls[0][0]]).toEqual([0, 1]);
    const bytes = gpu.getStatus().rasterUploadedBytes;
    setFull(false);
    dirty.add(3);
    expect(gpu.paint(frame)).toBe(true);
    expect(frame.rasterizeRows).toHaveBeenCalledOnce();
    expect(gpu.getStatus().rasterUploadedBytes).toBe(bytes);
    dirty.clear();
    dirty.add(1);
    expect(gpu.paint(frame)).toBe(true);
    expect(frame.rasterizeRows).toHaveBeenCalledTimes(2);
    expect(gpu.getStatus().rasterUploadedBytes).toBeGreaterThan(bytes);
    const surface = gpu.getStatus().sharedSurfaceBytes!;
    const rasterBytes = gpu.getStatus().rasterBytes;
    source.getLine = () => [ordinary, ordinary];
    dirty.clear();
    dirty.add(0);
    expect(gpu.paint(frame)).toBe(true);
    expect(gpu.getStatus().rasterRows).toBe(0);
    expect(gpu.getStatus().sharedSurfaceBytes).toBe(surface - rasterBytes);
  });

  test("shares tint tiles within a coverage class and tints them with each cell's colour", async () => {
    const { gpu, frame, source } = await fixture();
    const white = source.getLine()[0];
    const red = { ...white, fg_r: 255, fg_g: 0, fg_b: 0 };
    const darkRed = { ...white, fg_r: 205, fg_g: 49, fg_b: 49 };
    const light = { ...white, fg_r: 200, fg_g: 200, fg_b: 200 };
    const colourGlyph = { ...white, codepoint: 66 };
    const rows = [
      [red, darkRed],
      [light, light],
      [colourGlyph, colourGlyph],
      [white, white],
    ];
    source.getLine = (y = 0) => rows[y];
    frame.tintGrey = (rgb) => (rgb === 0xff0000 || rgb === 0xcd3131 ? 66 : 192);
    const raster = frame.rasterize;
    frame.rasterize = vi.fn((cell, text, x, layer, place) =>
      layer === "tint" && cell.codepoint === 66
        ? { offset: 0, monochrome: false }
        : raster(cell, text, x, layer, place),
    );
    expect(gpu.paint(frame)).toBe(true);
    const calls = vi.mocked(frame.rasterize).mock.calls;
    expect(calls.map(([cell, , , layer]) => [layer, cell.codepoint, cell.fg_r])).toEqual([
      ["tint", 65, 66],
      ["tint", 65, 192],
      ["tint", 66, 192],
      ["text", 66, 255], // a colour glyph keeps a tile per colour
    ]);
    const cells = new Uint32Array(writes.find((w) => w.size === 9 * 16)!.data.buffer);
    const tile = (i: number) => [...cells.slice(i * 4, i * 4 + 2)];
    expect(tile(1)).toEqual(tile(0));
    expect([cells[3], cells[7]]).toEqual([0x01ff0000, 0x01cd3131]);
    expect(cells[4 * 4 + 3] >>> 24).toBe(0);
  });

  test("packs signed overhang, wide backgrounds, ink flags, cursor and search spans", async () => {
    const { gpu, frame, source } = await fixture();
    const wide = {
      ...source.getLine()[0],
      codepoint: 0x4e00,
      width: 2,
      bg_r: 0x12,
      bg_g: 0x34,
      bg_b: 0x56,
      flags: CellFlags.BLINK | CellFlags.INVERSE,
    };
    source.getLine = () => [wide, { ...wide, width: 0 }];
    frame.cellWidth = 7.75;
    frame.backgroundColor = () => 0xef7812;
    frame.rasterize = placed(18, 16, -3, true);
    frame.cursor = { ...frame.cursor, x: 0, y: 3, visible: true };
    frame.backgrounds = [
      { x: 1, y: 2, width: 1, color: 0x40a0b0 },
      { x: 1, y: 3, width: -1, color: 0x0f0102 },
    ];
    expect(gpu.paint(frame)).toBe(true);
    const cells = new Uint32Array(writes.find((w) => w.size === 11 * 16)!.data.buffer);
    expect(cells[0] >> 20).toBe(-3);
    expect([...cells.slice(1, 4)]).toEqual([18 | (16 << 16), 0x02ef7812, 0x03123456]);
    expect([...cells.slice(4, 8)]).toEqual([0, 0, 0, 0]);
    expect(cells[32] >> 20).toBe(-3);
    expect([...cells.slice(34, 36)]).toEqual([0, 3]);
    expect([...cells.slice(36, 40)]).toEqual([0x40a0b0, 8, 8, 2]);
    expect([...new Int32Array(cells.buffer).slice(40)]).toEqual([0x0f0102, -8, 8, 3]);
  });

  test("preserves the full atlas extent and leaves unrepresentable offsets to Canvas", async () => {
    const { gpu, frame } = await fixture();
    frame.rasterize = placed(1024, 1024, -1024);
    expect(gpu.paint(frame)).toBe(true);
    const cells = new Uint32Array(writes.find((w) => w.size === 9 * 16)!.data.buffer);
    expect(cells[0] >> 20).toBe(-1024);
    expect(cells[1]).toBe(1024 | (1024 << 16));
    frame.rasterKey = "fractional";
    frame.revision++;
    frame.rasterize = placed(8, 16, -0.5);
    expect(gpu.paint(frame)).toBe(false);
    expect(gpu.getStatus().reason).toBe("cell raster requires Canvas");
  });

  test("moves exceptional rows with scroll rotation and releases the patch after it leaves", async () => {
    const { gpu, frame, source, setFull } = await fixture();
    const ordinary = source.getLine()[0];
    const lines = Array.from({ length: 4 }, (_, y) => [
      { ...ordinary, codepoint: y === 1 ? 66 : 65 },
      ordinary,
    ]);
    source.getLine = (y = 0) => lines[y];
    const raster = frame.rasterize;
    frame.rasterize = (cell, ...args) => (cell.codepoint === 66 ? null : raster(cell, ...args));
    frame.rasterizeRows = vi.fn(() => document.createElement("canvas"));
    expect(gpu.paint(frame)).toBe(true);
    expect(gpu.getStatus().rasterRows).toBe(3);
    setFull(false);
    frame.scroll = { offset: 1, dirtyRows: new Set([3]) };
    lines.shift();
    lines.push([ordinary, ordinary]);
    expect(gpu.paint(frame)).toBe(true);
    expect(gpu.getStatus().rasterRows).toBe(2);
    lines.shift();
    lines.push([ordinary, ordinary]);
    expect(gpu.paint(frame)).toBe(true);
    expect(gpu.getStatus().rasterRows).toBe(0);
  });

  test("rebuilds patches for cursor changes even without terminal output", async () => {
    const { gpu, frame, setFull } = await fixture();
    const raster = frame.rasterize;
    frame.rasterize = (cell, text, x, layer, place) =>
      layer === "cursor" ? null : raster(cell, text, x, layer, place);
    frame.rasterizeRows = vi.fn(() => document.createElement("canvas"));
    frame.cursor.visible = true;
    expect(gpu.paint(frame)).toBe(true);
    expect(gpu.getStatus().rasterRows).toBe(2);
    setFull(false);
    frame.cursor.y = 2;
    expect(gpu.paint(frame)).toBe(true);
    expect([...vi.mocked(frame.rasterizeRows).mock.calls.at(-1)![0]]).toEqual([1, 2, 3]);
    frame.cursor.visible = false;
    expect(gpu.paint(frame)).toBe(true);
    expect(gpu.getStatus().rasterRows).toBe(0);
  });

  test("composes full raster effects without populating an atlas and accounts for the texture", async () => {
    const { gpu, frame } = await fixture();
    frame.rasterAll = true;
    frame.cellHeight = 15.75;
    frame.rasterizeRows = vi.fn(() => document.createElement("canvas"));
    expect(gpu.paint(frame)).toBe(true);
    expect(gpu.getStatus()).toMatchObject({ active: "webgpu", rasterRows: 4, atlasBytes: 0 });
    expect(frame.rasterize).not.toHaveBeenCalled();
    expect(gpu.getStatus().sharedSurfaceBytes).toBeGreaterThan(frame.width * frame.height * 12);
    gpu.dispose();
    expect(rendererResources(shared.device).diagnostics().sharedSurfaceBytes).toBe(0);
  });

  test("updates a viewport raster when only its scrollbar changes", async () => {
    const { gpu, frame, setFull } = await fixture();
    frame.rasterAll = true;
    frame.rasterizeRows = vi.fn(() => document.createElement("canvas"));
    expect(gpu.paint(frame)).toBe(true);
    setFull(false);
    expect(gpu.paint(frame)).toBe(true);
    expect(frame.rasterizeRows).toHaveBeenCalledOnce();
    frame.gutterKey = "faded";
    expect(gpu.paint(frame)).toBe(true);
    expect(frame.rasterizeRows).toHaveBeenCalledTimes(2);
    expect(gpu.getStatus().active).toBe("webgpu");
  });

  test("rejects a raster texture that exceeds the shared budget without oversubscribing", async () => {
    const { gpu, frame } = await fixture();
    expect(gpu.paint(frame)).toBe(true);
    const pool = rendererResources(shared.device);
    const bytes = gpu.getStatus().sharedSurfaceBytes!;
    const other = {};
    // Leave enough room for the existing projection, but not the extra raster.
    expect(pool.reserveSurface(other, 128 * 1024 * 1024 - bytes)).toBe(true);
    frame.rasterAll = true;
    frame.rasterizeRows = vi.fn(() => document.createElement("canvas"));
    expect(gpu.paint(frame)).toBe(false);
    expect(gpu.getStatus()).toMatchObject({
      reason: "shared raster surface budget",
      active: "canvas",
      rasterBytes: 0,
    });
    expect(pool.diagnostics().sharedSurfaceBytes).toBe(128 * 1024 * 1024 - bytes);
    expect(frame.rasterizeRows).not.toHaveBeenCalled();
    expect(pool.diagnostics().sharedSurfaceBytes).toBeLessThanOrEqual(128 * 1024 * 1024);
    pool.releaseSurface(other);
    expect(gpu.paint(frame)).toBe(true);
    expect(gpu.getStatus().rasterRows).toBe(4);
  });

  test("packs disjoint raster bands and updates only the damaged band's pixels", async () => {
    const { gpu, frame, source, dirty, setFull } = await fixture();
    frame.rows = 16;
    frame.height = 256;
    const ordinary = source.getLine()[0];
    source.getLine = (y?: number) => [
      { ...ordinary, codepoint: y === 1 || y === 13 ? 66 : 65 },
      ordinary,
    ];
    const raster = frame.rasterize;
    frame.rasterize = (cell, ...args) => (cell.codepoint === 66 ? null : raster(cell, ...args));
    const image = document.createElement("canvas");
    frame.rasterizeRows = vi.fn(() => image);
    expect(gpu.paint(frame)).toBe(true);
    expect(gpu.getStatus().rasterRows).toBe(6);
    expect(gpu.getStatus().rasterBytes).toBeLessThan(frame.width * frame.height * 4);
    const copy = vi.mocked(shared.device.queue.copyExternalImageToTexture);
    expect(copy).toHaveBeenCalledWith(
      { source: image, origin: [0, 192] },
      expect.objectContaining({ origin: [0, 48] }),
      [32, 48],
    );
    setFull(false);
    dirty.add(13);
    copy.mockClear();
    vi.mocked(frame.rasterizeRows).mockClear();
    expect(gpu.paint(frame)).toBe(true);
    expect([...vi.mocked(frame.rasterizeRows).mock.calls[0][0]]).toEqual([12, 13, 14]);
    expect(copy).toHaveBeenCalledOnce();
    expect(copy).toHaveBeenCalledWith(
      { source: image, origin: [0, 192] },
      expect.objectContaining({ origin: [0, 48] }),
      [32, 48],
    );
  });

  test("preserves P3 components through explicit uploads on WebKit", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("AppleWebKit/605.1.15");
    const { gpu, frame } = await fixture("display-p3");
    frame.rasterAll = true;
    frame.rasterizeRows = () => document.createElement("canvas");
    expect(gpu.paint(frame)).toBe(true);
    expect(context.configure).toHaveBeenCalledWith(
      expect.objectContaining({ colorSpace: "display-p3" }),
    );
    expect(shared.device.queue.writeTexture).toHaveBeenCalledOnce();
    expect(shared.device.queue.copyExternalImageToTexture).not.toHaveBeenCalled();
    // The raster shader premultiplies the straight-alpha ImageData upload.
    const uniform = writes.findLast(uniformWrite)!;
    expect(new Uint32Array(uniform.data.buffer)[7]).toBe(1);
  });

  test("a reclaimed hidden pane retries immediately on return when capacity is free", async () => {
    const { gpu, frame } = await fixture();
    expect(gpu.paint(frame)).toBe(true);
    gpu.setVisible(false);
    const pool = rendererResources(shared.device);
    const other = {};
    expect(pool.reserveSurface(other, 128 * 1024 * 1024)).toBe(true);
    expect(gpu.getStatus().active).toBe("canvas");
    expect(gpu.getStatus().reason).toBe("resources reclaimed for an active pane");
    pool.releaseSurface(other);
    expect(gpu.paint(frame)).toBe(false);
    gpu.setVisible(true);
    // Time and projection revision have not advanced past the retry cooldown.
    expect(gpu.paint(frame)).toBe(true);
    expect(gpu.getStatus().active).toBe("webgpu");
  });

  test("matches the resolved layout size instead of the requested flex size", async () => {
    const { gpu, frame, canvas } = await fixture();
    canvas.style.width = "1200px";
    canvas.style.height = "400px";
    const resolved = window.getComputedStyle(canvas);
    vi.spyOn(window, "getComputedStyle").mockReturnValue({
      ...resolved,
      width: "784px",
      height: "360px",
    } as CSSStyleDeclaration);
    expect(gpu.paint(frame)).toBe(true);
    const surface = gpu.getPresentationCanvas();
    expect(surface.style.width).toBe("784px");
    expect(surface.style.height).toBe("360px");
    expect(canvas.style.width).toBe("1200px");
  });
  test("keeps presenting the previous box until the resized geometry is painted", async () => {
    const { gpu, frame, canvas } = await fixture();
    canvas.style.width = "400px";
    canvas.style.height = "200px";
    expect(gpu.paint(frame)).toBe(true);
    const surface = gpu.getPresentationCanvas();
    expect(surface.style.width).toBe("400px");

    // CanvasRenderer.resize(): announce, then change the fallback box.
    gpu.holdPresentation();
    canvas.style.width = "800px";
    canvas.style.height = "400px";
    await Promise.resolve(); // MutationObserver delivery
    // The GPU bitmap still has the old geometry: it must not be scaled to the new box.
    expect(surface.style.width).toBe("400px");
    expect(surface.style.height).toBe("200px");

    // The next paint reallocates the surface and releases the hold.
    frame.width = 64;
    frame.height = 128;
    expect(gpu.paint(frame)).toBe(true);
    expect(surface.style.width).toBe("800px");
    expect(surface.style.height).toBe("400px");
  });
  test("hide() releases a presentation hold", async () => {
    const { gpu, frame, canvas } = await fixture();
    canvas.style.width = "400px";
    expect(gpu.paint(frame)).toBe(true);
    gpu.holdPresentation();
    gpu.hide();
    expect(gpu.paint(frame)).toBe(true);
    canvas.style.width = "500px";
    await Promise.resolve();
    expect(gpu.getPresentationCanvas().style.width).toBe("500px");
  });
  test("uploads dirty rows only and changes the ring origin for a coalesced scroll", async () => {
    const { gpu, frame, dirty, setFull, source } = await fixture();
    expect(gpu.paint(frame)).toBe(true);
    expect(gpu.getStatus().uploadedRows).toBe(4);
    expect(source.clearDirty).not.toHaveBeenCalled(); // only the shared painter acknowledges
    const storage = gridBuffer();
    const rows = () => writes.filter((w) => w.buffer === storage && w.offset < 8 * 16);
    setFull(false);
    dirty.add(2);
    writes.length = 0;
    expect(gpu.paint(frame)).toBe(true);
    expect(rows().map((w) => [w.offset, w.size])).toEqual([[64, 32]]);
    dirty.clear();
    frame.scroll = { offset: 2, dirtyRows: new Set([2, 3]) };
    writes.length = 0;
    expect(gpu.paint(frame)).toBe(true);
    expect(rows().map((w) => [w.offset, w.size])).toEqual([[0, 64]]);
    expect(gpu.getStatus().uploadedRows).toBe(7);
    const uniform = writes.find(uniformWrite)!;
    expect(new Uint32Array(uniform.data.buffer)[6]).toBe(2);
  });
  test("batches adjacent physical rows on both sides of the wrap and preserves clean gaps", async () => {
    const { gpu, frame, source, dirty, setFull } = await fixture();
    const cell = source.getLine()[0];
    source.getLine = (y = 0) => Array(2).fill({ ...cell, bg_r: y + 1 });
    frame.backgroundColor = (c) => c.bg_r << 16;
    expect(gpu.paint(frame)).toBe(true);
    const storage = gridBuffer();
    const bands = () => writes.filter((w) => w.buffer === storage && w.offset < 4 * 32);
    const red = (band: (typeof writes)[number], row: number) =>
      (new Uint32Array(band.data.buffer)[row * 8 + 2] >>> 16) & 255;
    setFull(false);
    writes.length = 0;
    frame.scroll = { offset: 3, dirtyRows: new Set([0, 1, 2]) };
    expect(gpu.paint(frame)).toBe(true);
    expect(bands().map((w) => [w.offset, w.size])).toEqual([
      [96, 32],
      [0, 64],
    ]);
    const [tail, head] = bands();
    expect([red(tail, 0), red(head, 0), red(head, 1)]).toEqual([1, 2, 3]);

    frame.scroll = null;
    for (let y = 0; y < 4; y++) dirty.add(y);
    writes.length = 0;
    expect(gpu.paint(frame)).toBe(true);
    expect(writes.filter((w) => w.buffer === storage).map((w) => [w.offset, w.size])).toEqual([
      [0, 9 * 16],
    ]);
    expect([0, 1, 2, 3].map((row) => red(bands()[0], row))).toEqual([2, 3, 4, 1]);
    expect(writes.some(uniformWrite)).toBe(false);
  });
  test("retains multiple atlas pages and shares even full pages with another pane", async () => {
    const first = await fixture();
    const cell = first.source.getLine(0)[0];
    first.source.getLine = (y = 0) => [0, 1].map((x) => ({ ...cell, codepoint: 65 + y * 2 + x }));
    vi.mocked(first.frame.rasterize).mockImplementation(placed(512, 512)); // Four glyphs per page.
    expect(first.gpu.paint(first.frame)).toBe(false);
    await new Promise(requestAnimationFrame);
    expect(first.gpu.paint(first.frame)).toBe(true);
    expect(first.gpu.getStatus().atlasBytes).toBe(8 * 1024 * 1024);
    const second = await fixture();
    second.frame.source = first.source;
    expect(second.gpu.paint(second.frame)).toBe(true);
    expect(second.frame.rasterize).not.toHaveBeenCalled();
    expect(second.gpu.getStatus().sharedAtlasBytes).toBe(8 * 1024 * 1024);
    first.gpu.dispose();
    second.gpu.hide();
    expect(second.gpu.paint(second.frame)).toBe(true);
    expect(second.frame.rasterize).not.toHaveBeenCalled();
  });
  test("returns to WebGPU after a recoverable loss and stops retries on disposal", async () => {
    const { gpu, frame } = await fixture();
    gpu.paint(frame);
    vi.useFakeTimers();
    try {
      for (const listener of [...shared.listeners]) listener("device-lost: unknown");
      expect(gpu.getStatus().state).toBe("lost");
      await vi.advanceTimersByTimeAsync(250);
      expect(gpu.getStatus().state).toBe("ready");
      expect(gpu.paint(frame)).toBe(true);
      for (const listener of [...shared.listeners]) listener("device-lost: unknown");
      gpu.dispose();
      const requests = vi.mocked(acquireRendererDevice).mock.calls.length;
      await vi.advanceTimersByTimeAsync(10000);
      expect(acquireRendererDevice).toHaveBeenCalledTimes(requests);
    } finally {
      vi.useRealTimers();
    }
  });
  test("defers recovery while hidden and resumes when made visible", async () => {
    const { gpu } = await fixture();
    vi.useFakeTimers();
    try {
      gpu.setVisible(false);
      for (const listener of [...shared.listeners]) listener("device-lost: unknown");
      await vi.advanceTimersByTimeAsync(5000);
      expect(acquireRendererDevice).toHaveBeenCalledTimes(1);
      gpu.setVisible(true);
      await vi.advanceTimersByTimeAsync(250);
      expect(gpu.getStatus().state).toBe("ready");
      expect(acquireRendererDevice).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
  test("drops no-longer-used full pages after a viewport replacement", async () => {
    const { gpu, frame, source } = await fixture();
    const cell = source.getLine()[0];
    source.getLine = (y = 0) => [0, 1].map((x) => ({ ...cell, codepoint: 65 + y * 2 + x }));
    vi.mocked(frame.rasterize).mockImplementation(placed(512, 512));
    gpu.paint(frame);
    await new Promise(requestAnimationFrame);
    expect(gpu.paint(frame)).toBe(true);
    expect(gpu.getStatus().sharedAtlasPages).toBe(2);
    source.getLine = () => [
      { ...cell, codepoint: 72 },
      { ...cell, codepoint: 72 },
    ];
    expect(gpu.paint(frame)).toBe(true);
    expect(gpu.getStatus().sharedAtlasPages).toBe(1);
    expect(gpu.getStatus().atlasBytes).toBe(4 * 1024 * 1024);
  });
  test("bounds recovery attempts when adapter acquisition keeps failing", async () => {
    await fixture();
    vi.useFakeTimers();
    try {
      vi.mocked(acquireRendererDevice).mockResolvedValue(null);
      for (const listener of [...shared.listeners]) listener("device-lost: unknown");
      await vi.advanceTimersByTimeAsync(6000);
      expect(acquireRendererDevice).toHaveBeenCalledTimes(4); // initial + three retries
      await vi.advanceTimersByTimeAsync(60000);
      expect(acquireRendererDevice).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });
  test("cursor movement uploads its overlay without rebuilding retained rows", async () => {
    const { gpu, frame, setFull } = await fixture();
    gpu.paint(frame);
    const storage = gridBuffer();
    setFull(false);
    writes.length = 0;
    frame.cursor = { x: 1, y: 2, visible: true, key: "bar" };
    expect(gpu.paint(frame)).toBe(true);
    const updates = writes.filter((w) => w.buffer === storage);
    expect(updates.map((w) => [w.offset, w.size])).toEqual([[8 * 16, 16]]);
    expect([...new Uint32Array(updates[0].data.buffer).slice(2)]).toEqual([8, 2]);
    expect(gpu.getStatus().uploadedRows).toBe(4);
  });
  test("forces a complete projection after fallback and invalidates the atlas after theme changes", async () => {
    const { gpu, frame, setFull } = await fixture();
    gpu.paint(frame);
    setFull(false);
    const raster = vi.mocked(frame.rasterize);
    raster.mockClear();
    gpu.hide();
    expect(gpu.paint(frame)).toBe(true);
    expect(gpu.getStatus().uploadedRows).toBe(8);
    expect(raster).not.toHaveBeenCalled();
    frame.revision++;
    frame.rasterKey += "-changed";
    expect(gpu.paint(frame)).toBe(true);
    expect(raster).toHaveBeenCalled();
  });
  test("does not acknowledge partial work when rasterization rejects a glyph", async () => {
    const { gpu, frame, source } = await fixture();
    vi.mocked(frame.rasterize).mockReturnValue(null);
    expect(gpu.paint(frame)).toBe(false);
    expect(source.clearDirty).not.toHaveBeenCalled();
    expect(gpu.getStatus().frames).toBe(0);
  });
  test("releases GPU resources and requests Canvas repaint after device loss", async () => {
    const { gpu, frame, request, canvas } = await fixture();
    canvas.style.opacity = "0.75";
    gpu.paint(frame);
    for (const listener of [...shared.listeners]) listener("test loss");
    expect(gpu.paint(frame)).toBe(false);
    expect(gpu.getStatus().state).toBe("lost");
    expect(request).toHaveBeenCalledTimes(2);
    expect(releaseRendererDevice).toHaveBeenCalledOnce();
    gpu.hide();
    expect(canvas.style.opacity).toBe("0.75");
    gpu.dispose();
    expect(context.unconfigure).toHaveBeenCalledOnce();
    expect(document.querySelector('[data-terminal-renderer="webgpu"]')).toBeNull();
    expect(destroy).toHaveBeenCalled();
  });
  test("limits cold raster work per frame and safely rebuilds after atlas exhaustion", async () => {
    const { gpu, frame, source, request } = await fixture();
    const original = source.getLine(0)[0];
    source.getLine = () =>
      Array.from({ length: 100 }, (_, codepoint) => ({ ...original, codepoint: codepoint + 33 }));
    frame.cols = 100;
    frame.width = 816;
    let now = 0;
    vi.mocked(performance.now).mockImplementation(() => now);
    vi.mocked(frame.rasterize).mockImplementation((...args) => {
      now += 0.25;
      return placed(8, 16, 0, true)(...args);
    });
    expect(gpu.paint(frame)).toBe(false);
    expect(gpu.getStatus().reason).toBe("warming cell atlas");
    // 0.75 ms of glyphs, plus the one that crossed the deadline.
    expect(frame.rasterize).toHaveBeenCalledTimes(4);
    await Promise.resolve();
    expect(request).toHaveBeenLastCalledWith(false); // warmup survives the scheduler consuming this paint
    await new Promise(requestAnimationFrame);
    // A rejected frame pays its Canvas fallback anyway; warm-up may spend as much.
    frame.fallbackMs = 2;
    expect(gpu.paint(frame)).toBe(false);
    expect(frame.rasterize).toHaveBeenCalledTimes(4 + 9);
    await new Promise(requestAnimationFrame);
    vi.mocked(frame.rasterize).mockImplementation(placed(8, 16, 0, true));
    expect(gpu.paint(frame)).toBe(true);
    await new Promise(requestAnimationFrame);
    frame.revision++;
    frame.rasterKey += "-changed";
    vi.mocked(frame.rasterize).mockImplementation(placed(2048, 16, 0, true));
    expect(gpu.paint(frame)).toBe(false);
    expect(gpu.getStatus().reason).toBe("cell atlas capacity");
    expect(gpu.getStatus().cachedCells).toBe(0);
    const calls = vi.mocked(frame.rasterize).mock.calls.length;
    expect(gpu.paint(frame)).toBe(false);
    expect(vi.mocked(frame.rasterize)).toHaveBeenCalledTimes(calls);
    expect(source.clearDirty).not.toHaveBeenCalled();
  });
  test("keeps warming a large bounded working set while output stays busy", async () => {
    const { gpu, frame, source } = await fixture();
    const cell = source.getLine()[0];
    source.getLine = (y = 0) =>
      Array.from({ length: 100 }, (_, x) => ({ ...cell, codepoint: 0x100 + y * 100 + x }));
    Object.assign(frame, { cols: 100, rows: 10, width: 816, height: 160, fallbackMs: 1 });
    let now = 0;
    vi.mocked(performance.now).mockImplementation(() => now);
    vi.mocked(frame.rasterize).mockImplementation((...args) => {
      now += 0.01;
      return placed(8, 16, 0, true)(...args);
    });
    // About 100 of the 1 000 glyphs fit each attempt; none of them backs off.
    let frames = 0;
    for (; frames < 12 && !gpu.paint(frame); frames++) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise(requestAnimationFrame);
      now += 16;
    }
    expect(frames).toBeGreaterThan(8);
    expect(frames).toBeLessThan(12);
  });
  test("warms up a large grid in about one frame instead of drawing it on Canvas again and again", async () => {
    const { gpu, frame, source } = await fixture();
    const cell = source.getLine()[0];
    source.getLine = (y = 0) =>
      Array.from({ length: 400 }, (_, x) => ({
        ...cell,
        codepoint: 0x100 + ((y * 400 + x) % 256),
      }));
    Object.assign(frame, { cols: 400, rows: 100, width: 3216, height: 1600 });
    let now = 0;
    vi.mocked(performance.now).mockImplementation(() => now);
    vi.mocked(frame.rasterize).mockImplementation((...args) => {
      now += 0.25;
      return placed(8, 16, 0, true)(...args);
    });
    // Canvas needs about 80 ms for 40 000 cells, so 40 ms of glyphs are worth a try.
    expect(gpu.paint(frame)).toBe(false);
    expect(now).toBeGreaterThan(39);
    expect(now).toBeLessThan(42);
    await new Promise(requestAnimationFrame);
    frame.fallbackMs = 80;
    expect(gpu.paint(frame)).toBe(true);
    expect(now).toBe(256 * 0.25);
  });
  test("backs off a changing cold working set and resumes warming immediately when idle", async () => {
    const { gpu, frame, source, setFull } = await fixture();
    const cell = source.getLine()[0];
    source.getLine = () => Array.from({ length: 100 }, (_, x) => ({ ...cell, codepoint: 33 + x }));
    frame.cols = 100;
    frame.width = 816;
    let now = 0;
    vi.mocked(performance.now).mockImplementation(() => now);
    vi.mocked(frame.rasterize).mockImplementation((...args) => {
      now += 1;
      return placed(8, 16)(...args);
    });
    for (let n = 0; n < 8; n++) {
      // Each animation frame replenishes the shared warmup budget.
      // eslint-disable-next-line no-await-in-loop
      await new Promise(requestAnimationFrame);
      now += 16;
      expect(gpu.paint(frame)).toBe(false);
    }
    const calls = vi.mocked(frame.rasterize).mock.calls.length;
    now += 16;
    expect(gpu.paint(frame)).toBe(false);
    expect(frame.rasterize).toHaveBeenCalledTimes(calls);
    setFull(false);
    await new Promise(requestAnimationFrame);
    expect(gpu.paint(frame)).toBe(false);
    expect(vi.mocked(frame.rasterize).mock.calls.length).toBeGreaterThan(calls);
  });
  test("allocates lazily, releases hidden presentation resources and rebuilds on return", async () => {
    const { gpu, frame, canvas } = await fixture();
    expect(gpu.getStatus().activeSurfaces).toBe(0);
    expect(gpu.getStatus().atlasBytes).toBe(0);
    expect(gpu.paint(frame)).toBe(true);
    vi.useFakeTimers();
    try {
      gpu.setVisible(false);
      expect(gpu.paint(frame)).toBe(false);
      await vi.advanceTimersByTimeAsync(1001);
      expect(gpu.getStatus().activeSurfaces).toBe(0);
      expect(gpu.getStatus().atlasBytes).toBe(0);
      expect(canvas.style.opacity).toBe("");
      gpu.setVisible(true);
      expect(gpu.paint(frame)).toBe(true);
      expect(gpu.getStatus().activeSurfaces).toBe(1);
      expect(gpu.getStatus().uploadedRows).toBe(8);
    } finally {
      vi.useRealTimers();
    }
  });
  test("a quick hide/show preserves the warm projection resources", async () => {
    const { gpu, frame } = await fixture();
    gpu.paint(frame);
    vi.useFakeTimers();
    try {
      gpu.setVisible(false);
      await vi.advanceTimersByTimeAsync(500);
      gpu.setVisible(true);
      await vi.advanceTimersByTimeAsync(600);
      expect(gpu.getStatus().activeSurfaces).toBe(1);
      expect(gpu.getStatus().atlasBytes).toBe(4 * 1024 * 1024);
    } finally {
      vi.useRealTimers();
    }
  });
  test("does not schedule resource work after disposal", async () => {
    const { gpu } = await fixture();
    gpu.dispose();
    vi.useFakeTimers();
    try {
      gpu.setVisible(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
  test("ignores a loss notification already queued when a pane is disposed", async () => {
    const { gpu, request } = await fixture();
    const notification = [...shared.listeners][0];
    gpu.dispose();
    request.mockClear();
    notification("late loss");
    expect(gpu.getStatus().state).toBe("disposed");
    expect(request).not.toHaveBeenCalled();
  });
  test("disposal while adapter acquisition is pending does not activate a renderer", async () => {
    let complete!: (device: RendererDevice) => void;
    vi.mocked(acquireRendererDevice).mockReturnValueOnce(
      new Promise((resolve) => {
        complete = resolve;
      }),
    );
    const canvas = document.createElement("canvas");
    const gpu = new WebGPUCells(canvas, vi.fn());
    instances.push(gpu);
    gpu.dispose();
    complete(shared);
    expect(await gpu.ready).toBe(false);
    expect(gpu.getStatus().state).toBe("disposed");
    expect(releaseRendererDevice).toHaveBeenCalledOnce();
  });
  test("redraws the presented frame for a reader, since its texture has expired", async () => {
    const { gpu, frame } = await fixture();
    expect(gpu.paint(frame)).toBe(true);
    const presented = document.querySelector<HTMLCanvasElement>("[data-terminal-renderer=webgpu]")!;
    const submit = vi.mocked(shared.device.queue.submit);
    submit.mockClear();
    prepareTerminalCanvasRead(presented);
    expect(submit).toHaveBeenCalledOnce();
    // A hidden projection is not what the pane shows; the fallback canvas is.
    gpu.hide();
    submit.mockClear();
    prepareTerminalCanvasRead(presented);
    expect(submit).not.toHaveBeenCalled();
  });
  test("batches multiple coordinated panes into one WebGPU command submission and skips unchanged uniforms", async () => {
    const first = await fixture();
    const second = await fixture();
    const submit = vi.mocked(shared.device.queue.submit);
    const createEncoder = vi.spyOn(shared.device, "createCommandEncoder");

    // Warm both panes so uniforms are uploaded once.
    expect(first.gpu.paint(first.frame)).toBe(true);
    expect(second.gpu.paint(second.frame)).toBe(true);
    first.setFull(false);
    second.setFull(false);
    first.frame.cursor.visible = false;
    second.frame.cursor.visible = false;
    // Clear cursor slot once so steady-state hidden cursor skips cursor uploads too.
    expect(first.gpu.paint(first.frame)).toBe(true);
    expect(second.gpu.paint(second.frame)).toBe(true);

    submit.mockClear();
    createEncoder.mockClear();
    writes.length = 0;
    first.dirty.add(1);
    second.dirty.add(2);

    const rafs: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
      rafs.push(cb);
      return rafs.length;
    });
    try {
      const coordinator = new RenderCoordinator({ frameBudgetMs: 50 });
      coordinator.request(() => {
        expect(first.gpu.paint(first.frame)).toBe(true);
      });
      coordinator.request(() => {
        expect(second.gpu.paint(second.frame)).toBe(true);
      });
      expect(rafs).toHaveLength(1);
      rafs[0](16);
    } finally {
      rafSpy.mockRestore();
    }

    expect(createEncoder).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledOnce();
    // Only the two 32-byte dirty rows were uploaded (no redundant 32-byte uniform or cursor writes).
    expect(writes.map((w) => [w.offset, w.size])).toEqual([
      [32, 32],
      [64, 32],
    ]);
  });

  test("releases the old surface when the new geometry exceeds the budget", async () => {
    const { gpu, frame } = await fixture();
    expect(gpu.paint(frame)).toBe(true);
    const bytes = gpu.getStatus().sharedSurfaceBytes!;
    const pool = rendererResources(shared.device);
    const other = {};
    expect(pool.reserveSurface(other, 128 * 1024 * 1024 - bytes)).toBe(true);

    frame.rows = 8;
    frame.height = 128;
    expect(gpu.paint(frame)).toBe(false);
    expect(gpu.getStatus()).toMatchObject({ active: "canvas", reason: "shared surface budget" });
    expect(pool.diagnostics().sharedSurfaceBytes).toBe(128 * 1024 * 1024 - bytes);

    pool.releaseSurface(other);
    expect(gpu.paint(frame)).toBe(true);
    expect(gpu.getStatus().active).toBe("webgpu");
  });

  test("releases the old surface when the device cannot take the new geometry", async () => {
    const { gpu, frame } = await fixture();
    expect(gpu.paint(frame)).toBe(true);
    frame.width = shared.device.limits.maxTextureDimension2D + 1;
    expect(gpu.paint(frame)).toBe(false);
    expect(rendererResources(shared.device).diagnostics().sharedSurfaceBytes).toBe(0);
  });

  test("takes no atlas for a geometry that the device cannot show", async () => {
    const { gpu, frame } = await fixture();
    frame.width = shared.device.limits.maxTextureDimension2D + 1;
    const acquire = vi.spyOn(rendererResources(shared.device), "acquire");
    expect(gpu.paint(frame)).toBe(false);
    expect(gpu.getStatus().reason).toBe("device limits");
    expect(acquire).not.toHaveBeenCalled();
  });

  test("counts raster uploads from the creation of the current texture", async () => {
    const { gpu, frame } = await fixture();
    frame.rasterAll = true;
    frame.rasterizeRows = vi.fn(() => document.createElement("canvas"));
    expect(gpu.paint(frame)).toBe(true);
    expect(gpu.getStatus().rasterUploadedBytes).toBe(32 * 64 * 4);
    frame.rows = 8;
    frame.height = 128;
    expect(gpu.paint(frame)).toBe(true);
    expect(gpu.getStatus().rasterUploadedBytes).toBe(32 * 128 * 4);
  });
});

describe("rows packed by the terminal", () => {
  const terminals: VtTerminal[] = [];
  afterEach(() => {
    for (const terminal of terminals.splice(0)) terminal.free();
  });

  /** A frame of a terminal in the page, whose rows are not read cell by cell. */
  async function packedFixture(input: string) {
    const made = await fixture();
    const engine = await VtEngine.load();
    const vt = engine.createTerminal(2, 4, { scrollbackLimit: 100 });
    terminals.push(vt);
    vt.write(input);
    const source = new WasmStateSource(vt);
    vi.spyOn(source, "getLine").mockImplementation(() => {
      throw new Error("a packed frame read a row");
    });
    const { frame, gpu } = made;
    frame.source = source;
    frame.packed = {
      scrolled: 0,
      unpainted: 0,
      base: -1,
      selectedText: 0xaaaaaa,
      selected: 0xbbbbbb,
      hoveredLink: 0,
      pieces: [],
      blinkRows: vi.fn(),
    };
    frame.tintGrey = () => 192;
    frame.tintRule = () => 0;
    const paint = () => {
      writes.length = 0;
      source.sync();
      const painted = gpu.paint(frame);
      source.clearDirty();
      return painted;
    };
    /** Sizes of the writes into the buffer of the cells. */
    const written = (buffer: object) =>
      writes.filter((w) => w.buffer === buffer).map((w) => w.size);
    return { ...made, vt, packedSource: source, frame, paint, written };
  }

  test("cells carry the colors, and only rows that changed are uploaded", async () => {
    const { vt, frame, paint, written } = await packedFixture(
      "\x1b[38;2;1;2;3;48;2;4;5;6mA\x1b[0;5mB",
    );
    expect(paint()).toBe(true);
    const buffer = gridBuffer();
    const cells = new Uint32Array(writes.find((w) => w.size === 9 * 16)!.data.buffer);
    expect(cells[2] & 0x3ffffff).toBe(0x040506 | (1 << 24));
    expect(cells[3] & 0xffffff).toBe(0x010203);
    expect(frame.packed!.blinkRows).toHaveBeenLastCalledWith([0]);
    paint();
    expect(written(buffer)).toEqual([]);
    vt.write("\x1b[3;1Hx");
    paint();
    expect(written(buffer)).toEqual([32]);
  });

  test("a visible cursor reads its own row and no other", async () => {
    const { vt, frame, packedSource, paint } = await packedFixture("a\r\nb\r\nc\r\nd");
    const read = vi.spyOn(packedSource, "readRow");
    frame.cursor.visible = true;
    frame.cursor.x = 0;
    frame.cursor.y = 1;
    const glyphs = vi.spyOn(frame, "rasterize");
    expect(paint()).toBe(true);
    expect(read.mock.calls).toEqual([[1]]);
    const cursorGlyphs = () =>
      glyphs.mock.calls.filter((call) => call[3] === "cursor").map(([cell]) => cell.codepoint);
    expect(cursorGlyphs()).toEqual(["b".codePointAt(0)]);
    vt.write("\x1b[2;1Hq\x1b[3;1Hz");
    paint();
    expect(cursorGlyphs()).toEqual(["b".codePointAt(0), "q".codePointAt(0)]);
    vi.mocked(packedSource.getLine).mockRestore();
    expect([0, 1, 2, 3].map((y) => String.fromCodePoint(vt.getLine(y)![0].codepoint))).toEqual([
      "a",
      "q",
      "z",
      "d",
    ]);
  });

  test("above the scrollback, the cursor shows the cell of its row on the screen", async () => {
    const { gpu, frame, packedSource, paint } = await packedFixture("0\r\n1\r\n2\r\n3\r\n4");
    const read = vi.spyOn(packedSource, "readRow");
    const glyphs = vi.spyOn(frame, "rasterize");
    // Between two rows, one more is in the picture, and the last row of the screen moves into it.
    frame.packed!.scrolled = 1;
    frame.rows = 5;
    frame.height = 80;
    frame.cursor.visible = true;
    frame.cursor.x = 0;
    frame.cursor.y = 4;
    expect(paint()).toBe(true);
    expect(gpu.getStatus()).toMatchObject({ state: "ready", active: "webgpu" });
    expect(read.mock.calls).toEqual([[3]]);
    const [cell] = glyphs.mock.calls.find((call) => call[3] === "cursor")!;
    expect(cell.codepoint).toBe("4".codePointAt(0));
  });

  test("a cursor on the second half of a wide character covers all of it", async () => {
    const { frame, paint } = await packedFixture("\u754c\x1b[1;2H");
    const glyphs = vi.spyOn(frame, "rasterize");
    frame.cursor.visible = true;
    frame.cursor.x = 1;
    frame.cursor.y = 0;
    paint();
    const [cell, , x] = glyphs.mock.calls.find((call) => call[3] === "cursor")!;
    expect([cell.codepoint, cell.width, x]).toEqual([0x754c, 2, 0]);
  });

  test("scrolling moves the first row instead of the cells", async () => {
    const { gpu, vt, paint } = await packedFixture("a\r\nb\r\nc\r\nd");
    paint();
    const rows = gpu.getStatus().uploadedRows;
    vt.write("\r\ne");
    paint();
    expect(gpu.getStatus().uploadedRows).toBe(rows + 1);
    expect(new Uint32Array(writes.find(uniformWrite)!.data.buffer)[6]).toBe(1);
  });

  test("a row that only Canvas can draw is read once and kept as pixels", async () => {
    const { gpu, vt, frame, paint } = await packedFixture("ok\r\nx");
    const raster = frame.rasterize;
    frame.rasterize = (cell, ...args) => (cell.codepoint === 120 ? null : raster(cell, ...args));
    frame.rasterizeRows = vi.fn(() => document.createElement("canvas"));
    paint();
    expect(gpu.getStatus()).toMatchObject({ active: "webgpu", rasterRows: 3 });
    paint();
    expect(frame.rasterizeRows).toHaveBeenCalledOnce();
    vt.write("\r y");
    paint();
    expect(gpu.getStatus().rasterRows).toBe(0);
  });

  test("rows kept as pixels are drawn again when they move without full damage", async () => {
    const { vt, frame, packedSource, paint } = await packedFixture("a\r\nb\r\nc\r\nd");
    vi.spyOn(packedSource, "needsFullRedraw").mockReturnValue(false);
    // Terminals of one font share what is known about its tiles.
    frame.rasterKey = "font without tiles";
    frame.rasterize = () => null;
    frame.rasterizeRows = vi.fn(() => document.createElement("canvas"));
    paint();
    vt.write("\r\ne");
    paint();
    const [rows] = vi.mocked(frame.rasterizeRows).mock.lastCall!;
    expect([...rows]).toEqual([0, 1, 2, 3]);
  });

  test("tiles are shared by terminals and drawn again after their page is gone", async () => {
    const first = await packedFixture("ab");
    first.paint();
    const drawn = vi.mocked(first.frame.rasterize).mock.calls.length;
    expect(drawn).toBeGreaterThan(0);
    const second = await packedFixture("\x1b[31mba");
    second.paint();
    expect(second.frame.rasterize).not.toHaveBeenCalled();
    first.gpu.dispose();
    second.gpu.dispose();
    disposeRendererResources(shared.device);
    const third = await packedFixture("ab");
    third.paint();
    expect(third.frame.rasterize).toHaveBeenCalledTimes(drawn);
  });

  test("the packer lives as long as the view on its terminal", async () => {
    const { gpu, packedSource, frame, paint } = await packedFixture("ab");
    const create = vi.spyOn(packedSource, "createRowPacker");
    paint();
    paint();
    expect(create).toHaveBeenCalledOnce();
    const free = vi.spyOn(create.mock.results[0].value, "free");
    const other = await packedFixture("cd");
    frame.source = other.packedSource;
    const next = vi.spyOn(other.packedSource, "createRowPacker");
    other.packedSource.sync();
    gpu.paint(frame);
    expect(free).toHaveBeenCalledOnce();
    const freeNext = vi.spyOn(next.mock.results[0].value, "free");
    gpu.dispose();
    expect(freeNext).toHaveBeenCalledOnce();
  });

  test("rows that were read in between are packed again", async () => {
    const { frame, packedSource, paint, written } = await packedFixture("ab");
    paint();
    const buffer = gridBuffer();
    const { packed } = frame;
    vi.mocked(packedSource.getLine).mockRestore();
    frame.packed = undefined;
    paint();
    frame.packed = packed;
    paint();
    expect(written(buffer)).toEqual([9 * 16]);
  });

  test("tiles can be dropped after the terminal is gone", async () => {
    const { gpu, packedSource, paint } = await packedFixture("ab");
    const create = vi.spyOn(packedSource, "createRowPacker");
    paint();
    const packer = create.mock.results[0].value;
    gpu.dispose();
    expect(() => packer.dropTilePage(0)).not.toThrow();
  });

  test("a frame that ran out of time is packed completely by the next one", async () => {
    const { gpu, frame, paint } = await packedFixture("ab\r\ncd");
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const raster = frame.rasterize;
    frame.rasterize = (...args) => {
      now += 1000;
      return raster(...args);
    };
    expect(paint()).toBe(false);
    frame.rasterize = raster;
    now += 10000;
    // The time that all terminals share for tiles starts anew with each animation frame.
    await new Promise(requestAnimationFrame);
    expect(paint()).toBe(true);
    expect(gpu.getStatus().active).toBe("webgpu");
    const cells = new Uint32Array(writes.find((w) => w.size === 9 * 16)!.data.buffer);
    for (const cell of [0, 1, 2, 3]) expect(cells[cell * 4 + 1]).not.toBe(0);
  });
});
