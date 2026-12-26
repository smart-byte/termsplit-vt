/// <reference types="@webgpu/types" />
import {
  ATLAS_BITS,
  ATLAS_SIZE,
  BLINK_MASK,
  TINT_MASK,
  discardRendererBatch,
  disposeRendererResources,
} from "./webgpu-resources";

/** One device/pipeline per JS realm, reference counted across terminal panes. */
export interface RendererDevice {
  device: GPUDevice;
  pipeline: GPURenderPipeline;
  rasterPipeline: GPURenderPipeline;
  format: GPUTextureFormat;
  listeners: Set<(reason: string) => void>;
  failed: boolean;
  references: number;
}
let pending: Promise<RendererDevice | null> | undefined;
const requests = new WeakMap<RendererDevice, Promise<RendererDevice | null>>();

const shader = `
struct View { size: vec2f, cell: vec2f, grid: vec2u, head: u32, flags: u32 }
@group(0) @binding(0) var<uniform> view: View;
// The last two words hold RGB and flags for grid cells (the background also its
// width in cells and, from bit 26 on, the atlas page of the tile), or the
// signed left edge in pixels and row index for the cursor and overlays.
// An overlay uses the first two words for RGB and signed pixel width.
struct Cell { atlas: u32, extent: u32, background: u32, ink: u32 }
@group(0) @binding(1) var<storage, read> cells: array<Cell>;
@group(0) @binding(2) var atlas: texture_2d<f32>;
@group(0) @binding(3) var gutter: texture_2d<f32>;
struct Vertex { @builtin(position) position: vec4f, @location(0) uv: vec2f,
  @location(1) @interpolate(flat) isGutter: u32, @location(2) @interpolate(flat) color: vec4f }
fn tileRect(cell: Cell) -> vec4f {
  return vec4f(f32(cell.atlas & ${ATLAS_SIZE - 1}u), f32((cell.atlas >> ${ATLAS_BITS}u) & ${ATLAS_SIZE - 1}u),
               f32(cell.extent & 65535u), f32(cell.extent >> 16u));
}
fn rgb(packed: u32) -> vec4f {
  return vec4f(unpack4x8unorm(packed).bgr, 1);
}
fn pixelOrigin(cell: Cell) -> vec2f {
  return vec2f(f32(bitcast<i32>(cell.background)), f32(cell.ink) * view.cell.y);
}
fn glyphOffset(cell: Cell) -> f32 {
  return f32(bitcast<i32>(cell.atlas) >> ${2 * ATLAS_BITS}u);
}
@vertex fn vertex(@builtin(vertex_index) v: u32, @builtin(instance_index) i: u32) -> Vertex {
  let corners = array<vec2f, 6>(vec2f(0,0),vec2f(1,0),vec2f(0,1),vec2f(0,1),vec2f(1,0),vec2f(1,1));
  let corner = corners[v];
  var origin: vec2f;
  var tile: vec4f;
  var isGutter = 0u;
  var color = vec4f(1);
  let count = view.grid.x * view.grid.y;
  if (i == count * 2u) {
    isGutter = 1u;
    origin = vec2f(floor(f32(view.grid.x) * view.cell.x + 0.5), 0);
    tile = vec4f(0, 0, view.size - origin);
  } else if (i == count * 2u + 1u) {
    let cursor = cells[count];
    tile = tileRect(cursor);
    origin = pixelOrigin(cursor);
    origin.x += glyphOffset(cursor);
  } else if (i >= count * 2u + 2u) {
    let overlay = cells[count + 1u + i - (count * 2u + 2u)];
    isGutter = 2u;
    origin = pixelOrigin(overlay);
    tile = vec4f(0, 0, f32(bitcast<i32>(overlay.extent)), view.cell.y);
    color = rgb(overlay.atlas);
  } else {
    let logical = i % count;
    let col = logical % view.grid.x;
    let row = logical / view.grid.x;
    let physical = (row + view.head) % view.grid.y;
    let cell = cells[physical * view.grid.x + col];
    origin = vec2f(floor(f32(col) * view.cell.x + 0.5), f32(row) * view.cell.y);
    if (i < count) {
      isGutter = 2u;
      color = rgb(cell.background);
      let width = f32((cell.background >> 24u) & 3u);
      tile = vec4f(0,0, floor((f32(col)+width)*view.cell.x+0.5)-origin.x, view.cell.y);
    } else {
      tile = tileRect(cell);
      origin.x += glyphOffset(cell);
      // Hide only text/decorations. Backgrounds and cursor remain visible;
      // phase changes reuse both atlas pixels and retained cell buffers.
      if ((cell.ink & ${BLINK_MASK}u) != 0u && (view.flags & 2u) != 0u) { tile.z = 0; }
      if ((cell.ink & ${TINT_MASK}u) != 0u) { color = rgb(cell.ink); }
    }
  }

  let pixel = origin + corner * tile.zw;
  var result: Vertex;
  result.position = vec4f(pixel / view.size * vec2f(2,-2) + vec2f(-1,1), 0, 1);
  result.uv = tile.xy + corner * tile.zw;
  result.isGutter = isGutter;
  result.color = color;
  return result;
}
@fragment fn fragment(input: Vertex) -> @location(0) vec4f {
  if (input.isGutter == 1u) { return textureLoad(gutter, vec2i(input.uv), 0); }
  if (input.isGutter == 2u) { return input.color; }
  return textureLoad(atlas, vec2i(input.uv), 0) * input.color;
}`;

// Replacement composition: a patch already contains its background and alpha.
// Blending it over the cell pass would apply translucent colors twice.
const rasterShader = `
@group(0) @binding(0) var raster: texture_2d<f32>;
struct Patch { origin: vec2f, size: vec2f, uv: vec2f, padding: vec2f }
@group(0) @binding(1) var<storage, read> patches: array<Patch>;
struct Size { value: vec2f, cell: vec2f, grid: vec2u, head: u32, straightAlpha: u32 }
@group(0) @binding(2) var<uniform> size: Size;
struct Vertex { @builtin(position) position: vec4f, @location(0) uv: vec2f }
@vertex fn vertex(@builtin(vertex_index) v: u32, @builtin(instance_index) i: u32) -> Vertex {
  let corners = array<vec2f, 6>(vec2f(0,0),vec2f(1,0),vec2f(0,1),vec2f(0,1),vec2f(1,0),vec2f(1,1));
  let band = patches[i];
  let corner = corners[v];
  var result: Vertex;
  result.position = vec4f((band.origin + corner * band.size) / size.value * vec2f(2,-2) + vec2f(-1,1), 0, 1);
  result.uv = band.uv + corner * band.size;
  return result;
}
@fragment fn fragment(input: Vertex) -> @location(0) vec4f {
  let color = textureLoad(raster, vec2i(input.uv), 0);
  if ((size.straightAlpha & 1u) != 0u) { return vec4f(color.rgb * color.a, color.a); }
  return color;
}`;

async function createDevice(): Promise<RendererDevice | null> {
  const gpu = typeof navigator !== "undefined" ? navigator.gpu : undefined;
  if (!gpu) return null;
  const adapter = await gpu.requestAdapter();
  if (!adapter) return null;
  const device = await adapter.requestDevice();
  try {
    const format = gpu.getPreferredCanvasFormat();
    const module = device.createShaderModule({ label: "TermSplit cells", code: shader });
    const pipeline = await device.createRenderPipelineAsync({
      label: "TermSplit cell atlas",
      layout: "auto",
      vertex: { module, entryPoint: "vertex" },
      fragment: {
        module,
        entryPoint: "fragment",
        targets: [
          {
            format,
            blend: {
              color: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
              alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
            },
          },
        ],
      },
      primitive: { topology: "triangle-list" },
    });
    const rasterModule = device.createShaderModule({
      label: "TermSplit raster patches",
      code: rasterShader,
    });
    const rasterPipeline = await device.createRenderPipelineAsync({
      label: "TermSplit raster replacement",
      layout: "auto",
      vertex: { module: rasterModule, entryPoint: "vertex" },
      fragment: { module: rasterModule, entryPoint: "fragment", targets: [{ format }] },
      primitive: { topology: "triangle-list" },
    });
    const shared: RendererDevice = {
      device,
      pipeline,
      rasterPipeline,
      format,
      listeners: new Set(),
      failed: false,
      references: 0,
    };
    const fail = (reason: string) => {
      if (shared.failed) return;
      shared.failed = true;
      discardRendererBatch(device);
      if (pending === requests.get(shared)) pending = undefined;
      for (const listener of [...shared.listeners]) listener(reason);
    };
    void device.lost.then((info) => fail(`device-lost: ${info.reason}`));
    device.addEventListener("uncapturederror", (event) => {
      event.preventDefault();
      fail(`gpu-error: ${(event as GPUUncapturedErrorEvent).error.message}`);
    });
    return shared;
  } catch (error) {
    device.destroy();
    throw error;
  }
}

export async function acquireRendererDevice(): Promise<RendererDevice | null> {
  const request = (pending ??= createDevice().catch(() => null));
  const shared = await request;
  if (!shared) {
    if (pending === request) pending = undefined;
    return null;
  }
  if (shared.failed) {
    if (pending === request) pending = undefined;
    // Retry once when the awaited shared device was retired or lost before we
    // claimed a reference (e.g., last holder disposed in the same tick).
    const retryRequest = (pending ??= createDevice().catch(() => null));
    const retried = await retryRequest;
    if (!retried || retried.failed) {
      if (pending === retryRequest) pending = undefined;
      return null;
    }
    requests.set(retried, retryRequest);
    retried.references++;
    return retried;
  }
  requests.set(shared, request);
  shared.references++;
  return shared;
}

export function releaseRendererDevice(shared: RendererDevice): void {
  if (--shared.references === 0) {
    // Mark retired before destroy() so the subsequent device.lost resolution
    // cannot resurrect a resource pool or notify listeners after teardown.
    shared.failed = true;
    if (pending === requests.get(shared)) pending = undefined;
    disposeRendererResources(shared.device);
    shared.device.destroy();
  }
}
