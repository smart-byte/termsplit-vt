/// <reference types="@webgpu/types" />
import { CellFlags } from "../types";
import { registerRenderBatchHook } from "../render-coordinator";
import type { AcceleratedCell, AcceleratedFrame } from "./frame-accelerator";

import {
  configureWebGPUResources,
  getWebGPUResourceLimits,
  registerWebGPUPoolStateCheck,
  type WebGPUResourceLimits,
} from "../webgpu-config";

// Two atlas coordinates share one word with a signed glyph offset.
export const ATLAS_BITS = 10;
export const ATLAS_SIZE = 1 << ATLAS_BITS;
export const TINT_MASK = 1 << 24;
export const BLINK_MASK = 1 << 25;
const ATLAS_BYTES = ATLAS_SIZE * ATLAS_SIZE * 4;
export { configureWebGPUResources, type WebGPUResourceLimits };
const activePools = new Set<RendererResources>();
registerWebGPUPoolStateCheck(() => activePools.size > 0);
let unregisterBatchHook: (() => void) | undefined;

function ensureBatchHook(): void {
  if (unregisterBatchHook) return;
  unregisterBatchHook = registerRenderBatchHook({
    begin() {
      for (const pool of activePools) pool.beginBatch();
    },
    end() {
      for (const pool of activePools) pool.endBatch();
    },
  });
}

function releaseBatchHookIfIdle(): void {
  if (activePools.size === 0 && unregisterBatchHook) {
    unregisterBatchHook();
    unregisterBatchHook = undefined;
  }
}
// Includes an estimate of two presentation images; browser-private allocations
// are not observable through WebGPU and are not included in this accounting.
/** Immutable GPU words shared by all cells using the same atlas entry. */
export interface Tile {
  readonly atlas: number;
  readonly extent: number;
  readonly inkFlags: number;
}
export const COLOR_GLYPH: Tile = { atlas: 0, extent: 0, inkFlags: 0 };
/** Cells name their page in 6 bits. */
const MAX_PAGES = 64;
export class AtlasFull extends Error {}

/** A page is never overwritten while retained cell buffers reference it. */
export class GlyphAtlas {
  references = 0;
  full = false;
  lastUsed = 0;
  readonly texture: GPUTexture;
  private readonly canvas: HTMLCanvasElement;
  private readonly context: CanvasRenderingContext2D;
  private nextX = 0;
  private nextY = 0;
  private shelfHeight = 0;
  private dirty: { left: number; top: number; right: number; bottom: number } | null = null;
  private styles = new Map<string, Map<number | string, Tile | null>>();
  private tileCount = 0;
  private lastText?: {
    color: number;
    flags: number;
    underline: number;
    hover: number;
    map: Map<number | string, Tile | null>;
  };

  private lastMask?: GlyphAtlas["lastText"];
  /** Most recent ink colour and its tint grey: neighbouring cells usually share one. */
  private lastTint: [number, number] = [-1, -1];

  /** Called when the page is gone, so that nobody refers to its tiles any more. */
  readonly listeners = new Set<(id: number) => void>();

  constructor(
    readonly key: string,
    /** Tells the live pages of a device apart. */
    readonly id: number,
    private readonly device: GPUDevice,
    document: Document,
  ) {
    this.texture = device.createTexture({
      label: "TermSplit shared glyph atlas",
      size: [ATLAS_SIZE, ATLAS_SIZE],
      format: "rgba8unorm",
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.RENDER_ATTACHMENT,
    });
    this.canvas = document.createElement("canvas");
    this.canvas.width = this.canvas.height = ATLAS_SIZE;
    this.context = this.canvas.getContext("2d")!;
  }
  get size(): number {
    return this.tileCount;
  }
  tile(
    cell: AcceleratedCell,
    text: string | undefined,
    x: number,
    frame: AcceleratedFrame,
    layer: "text" | "cursor",
    spendRaster: () => void,
    /** 0: try a colour-free mask, 1: a coverage-class tint tile, 2: RGBA only. */
    fallback = 0,
    lookupOnly = false,
  ): Tile | null | undefined {
    // Tiles without colour serve every cell colour; the GPU tints them. Masks
    // cover blanks and procedural sprites (all at or above U+2500), tint tiles
    // font glyphs. Decorations in a colour of their own keep RGBA tiles.
    const plain = layer === "text" && !cell.ul_colored && !cell.hoverUnderlines;
    const mask =
      fallback === 0 &&
      plain &&
      (cell.codepoint === 0 ||
        cell.codepoint === 32 ||
        cell.codepoint >= 0x2500 ||
        (cell.flags & CellFlags.INVISIBLE) !== 0);
    const inverse = (cell.flags & CellFlags.INVERSE) !== 0;
    const fg = (cell.fg_r << 16) | (cell.fg_g << 8) | cell.fg_b;
    const bg = (cell.bg_r << 16) | (cell.bg_g << 8) | cell.bg_b;
    const ink = inverse ? bg : fg;
    let grey = -1;
    if (!mask && fallback < 2 && plain && frame.tintGrey) {
      if (ink !== this.lastTint[0]) this.lastTint = [ink, frame.tintGrey(ink)];
      grey = this.lastTint[1];
    }
    const tint = grey >= 0;
    let map: Map<number | string, Tile | null>;
    let key: number | string;
    // The cursor has colours of its own, which its key names.
    const color = mask ? -2 : tint ? -16 - grey : layer === "cursor" ? -1 : ink;
    const underline =
      layer === "text" && cell.ul_colored
        ? ((cell.ul_r ?? 0) << 16) | ((cell.ul_g ?? 0) << 8) | (cell.ul_b ?? 0)
        : -1;
    const hover = layer === "text" ? (cell.hoverUnderlines ?? 0) : 0;
    // Inverse only picks the ink, which `color` holds; blink is the shader's.
    const flags =
      layer === "text"
        ? cell.flags & ~(CellFlags.INVERSE | CellFlags.BLINK)
        : cell.flags & (CellFlags.BOLD | CellFlags.ITALIC | CellFlags.INVISIBLE);
    const last = mask ? this.lastMask : this.lastText;
    if (
      layer === "text" &&
      last &&
      last.color === color &&
      last.flags === flags &&
      last.underline === underline &&
      last.hover === hover
    )
      map = last.map;
    else {
      const style = `${layer}/${color}/${flags}/${underline}/${hover}/${layer === "cursor" ? frame.cursor.key : ""}`;
      const existing = this.styles.get(style);
      if (!existing && lookupOnly) return undefined;
      map = existing ?? new Map();
      if (!existing) this.styles.set(style, map);
      if (layer === "text") {
        const recent = { color, flags, underline, hover, map };
        if (mask) this.lastMask = recent;
        else this.lastText = recent;
      }
    }
    const phase = x * frame.cellWidth - Math.round(x * frame.cellWidth);
    key =
      text !== undefined || phase !== 0
        ? `${cell.codepoint}/${text ?? ""}/${cell.width}/${Math.round(phase * 1e6)}`
        : cell.codepoint * 3 + cell.width;

    const cached = map.get(key);
    if (cached !== undefined) {
      if (cached === COLOR_GLYPH)
        return this.tile(cell, text, x, frame, layer, spendRaster, mask ? 1 : 2, lookupOnly);
      return cached;
    }
    if (lookupOnly) return undefined;
    const tile = this.draw(
      mask
        ? { ...cell, fg_r: 255, fg_g: 255, fg_b: 255, bg_r: 255, bg_g: 255, bg_b: 255 }
        : tint
          ? { ...cell, fg_r: grey, fg_g: grey, fg_b: grey, bg_r: grey, bg_g: grey, bg_b: grey }
          : cell,
      text,
      x,
      frame,
      mask ? "mask" : tint ? "tint" : layer,
      spendRaster,
    );
    map.set(key, tile);
    // Font glyphs leave the mask for a tint tile; colour glyphs keep RGBA.
    if (tile === COLOR_GLYPH)
      return this.tile(cell, text, x, frame, layer, spendRaster, mask ? 1 : 2, lookupOnly);
    return tile;
  }

  /**
   * Draws a tile into a free place. Returns null for a cell that only Canvas can draw, and
   * `COLOR_GLYPH` when it cannot be drawn without colour, as "mask" and "tint" ask for.
   */
  draw(
    cell: AcceleratedCell,
    text: string | undefined,
    x: number,
    frame: AcceleratedFrame,
    layer: "text" | "cursor" | "mask" | "tint",
    spendRaster: () => void,
  ): Tile | null {
    if (this.full) throw new AtlasFull();
    spendRaster();
    if (this.tileCount >= 4096) throw new AtlasFull();
    let slot: [number, number, number, number] | undefined;
    const result = frame.rasterize(
      cell,
      text ?? String.fromCodePoint(cell.codepoint || 32),
      x,
      layer,
      (width, height) => {
        if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0)
          throw new RangeError("Invalid raster tile dimensions");
        if (this.nextX + width > ATLAS_SIZE) {
          this.nextX = 0;
          this.nextY += this.shelfHeight;
          this.shelfHeight = 0;
        }
        if (width > ATLAS_SIZE || this.nextY + height > ATLAS_SIZE) throw new AtlasFull();
        slot = [this.nextX, this.nextY, width, height];
        this.nextX += width;
        this.shelfHeight = Math.max(this.shelfHeight, height);
        return { ctx: this.context, x: slot[0], y: slot[1] };
      },
    );
    this.tileCount++;
    if (!result || !Number.isInteger(result.offset) || Math.abs(result.offset) > ATLAS_SIZE)
      return null;
    const colorless = layer === "mask" || layer === "tint";
    if (colorless && result.monochrome !== true) return COLOR_GLYPH;
    if (!slot) throw new Error("rasterize returned a tile without placing it");
    const [left, top, width, height] = slot;
    const dirty = this.dirty;
    this.dirty = {
      left: Math.min(dirty?.left ?? ATLAS_SIZE, left),
      top: Math.min(dirty?.top ?? ATLAS_SIZE, top),
      right: Math.max(dirty?.right ?? 0, left + width),
      bottom: Math.max(dirty?.bottom ?? 0, top + height),
    };
    return {
      atlas: left | (top << ATLAS_BITS) | (result.offset << (2 * ATLAS_BITS)),
      extent: width | (height << 16),
      inkFlags: colorless ? TINT_MASK : 0,
    };
  }

  upload(): void {
    if (!this.dirty) return;
    const d = this.dirty;
    this.device.queue.copyExternalImageToTexture(
      { source: this.canvas, origin: [d.left, d.top] },
      { texture: this.texture, origin: [d.left, d.top], premultipliedAlpha: true },
      [d.right - d.left, d.bottom - d.top],
    );
    this.dirty = null;
  }
  dispose(): void {
    this.texture.destroy();
    this.canvas.width = this.canvas.height = 0;
    this.styles.clear();
    this.tileCount = 0;
    for (const listener of this.listeners) listener(this.id);
    this.listeners.clear();
  }
}

export interface PresentationSync {
  read(): Record<string, string> | null;
  write(box: Record<string, string>): void;
}

/** Per-device budget shared by every pane. Active pages are pinned; only unused
 * pages can be reclaimed, so eviction cannot change a retained glyph's meaning. */
export class RendererResources {
  private pages = new Set<GlyphAtlas>();
  private surfaces = new Map<object, number>();
  private usedSurfaces = 0;
  private panes = new Map<
    object,
    { visible: boolean; focused: boolean; activity: number; reclaim: () => void }
  >();
  updatePane(
    owner: object,
    visible: boolean,
    focused: boolean,
    changed: boolean,
    reclaim: () => void,
  ): void {
    const previous = this.panes.get(owner);
    if (previous) {
      previous.visible = visible;
      previous.focused = focused;
      if (changed) previous.activity = performance.now();
    } else
      this.panes.set(owner, {
        visible,
        focused,
        activity: changed ? performance.now() : 0,
        reclaim,
      });
  }
  removePane(owner: object): void {
    this.panes.delete(owner);
  }
  private reclaimFor(owner: object, needed: () => boolean): void {
    const requester = this.panes.get(owner);
    const now = performance.now();
    const candidates = [...this.panes]
      .filter(
        ([other, pane]) =>
          other !== owner &&
          (!pane.visible || (requester?.focused && !pane.focused && now - pane.activity >= 2000)),
      )
      .sort((a, b) => Number(a[1].visible) - Number(b[1].visible) || a[1].activity - b[1].activity);
    for (const [, pane] of candidates) {
      if (!needed()) break;
      pane.reclaim();
    }
  }
  private clock = 0;
  private waiters = new Map<object, { kind: "atlas" | "surface"; wake: () => void }>();
  private rasterStart = 0;
  private rasterFrame?: number;
  private batchDepth = 0;
  private batchEncoder?: GPUCommandEncoder;
  private pendingSyncs = new Set<PresentationSync>();
  constructor(private readonly device: GPUDevice) {}

  beginBatch(): void {
    this.batchDepth++;
  }

  endBatch(): void {
    if (this.batchDepth > 0 && --this.batchDepth === 0) {
      this.flushBatch();
      this.flushPresentationSyncs();
    }
  }

  queuePresentationSync(sync: PresentationSync): boolean {
    if (this.batchDepth === 0) return false;
    this.pendingSyncs.add(sync);
    return true;
  }

  cancelPresentationSync(sync: PresentationSync): void {
    this.pendingSyncs.delete(sync);
  }

  private flushPresentationSyncs(): void {
    if (this.pendingSyncs.size === 0) return;
    const items = [...this.pendingSyncs];
    this.pendingSyncs.clear();
    const boxes = items.map((item) => item.read());
    for (let i = 0; i < items.length; i++) {
      const box = boxes[i];
      if (box) items[i].write(box);
    }
  }

  flushBatch(): void {
    const encoder = this.batchEncoder;
    if (!encoder) return;
    this.batchEncoder = undefined;
    this.device.queue.submit([encoder.finish()]);
  }

  discardBatch(): void {
    this.batchEncoder = undefined;
    this.batchDepth = 0;
    this.pendingSyncs.clear();
  }

  acquireCommandEncoder(immediate = false): { encoder: GPUCommandEncoder; submit: boolean } {
    if (immediate) {
      this.flushBatch();
      return { encoder: this.device.createCommandEncoder(), submit: true };
    }
    if (this.batchDepth > 0) {
      return {
        encoder: (this.batchEncoder ??= this.device.createCommandEncoder()),
        submit: false,
      };
    }
    return { encoder: this.device.createCommandEncoder(), submit: true };
  }
  /**
   * Glyph rasterization shared by every pane: at most 8 ms per animation frame, or
   * `budget` milliseconds for a pane that may spend more.
   */
  spendRaster(budget: number): boolean {
    const now = performance.now();
    if (this.rasterFrame === undefined) {
      this.rasterStart = now;
      this.rasterFrame = requestAnimationFrame(() => {
        this.rasterFrame = undefined;
      });
    }
    return now <= this.rasterStart + Math.max(8, budget);
  }
  acquire(key: string, document: Document, owner?: object): GlyphAtlas | undefined {
    const limits = getWebGPUResourceLimits();
    let page = [...this.pages].find((p) => p.key === key && !p.full);
    if (!page) {
      if ((this.pages.size + 1) * ATLAS_BYTES > limits.atlasBytes) {
        if (owner)
          this.reclaimFor(
            owner,
            () =>
              (this.pages.size + 1) * ATLAS_BYTES > limits.atlasBytes &&
              ![...this.pages].some((cached) => !cached.references),
          );
        const unused = [...this.pages]
          .filter((p) => !p.references)
          .sort((a, b) => a.lastUsed - b.lastUsed)[0];
        if ((this.pages.size + 1) * ATLAS_BYTES > limits.atlasBytes) {
          if (!unused) return undefined;
          unused.dispose();
          this.pages.delete(unused);
        }
      }
      const taken = new Set([...this.pages].map((cached) => cached.id));
      let id = 0;
      while (taken.has(id)) id++;
      if (id >= MAX_PAGES) return undefined;
      page = new GlyphAtlas(key, id, this.device, document);
      this.pages.add(page);
    }
    page.references++;
    page.lastUsed = ++this.clock;
    return page;
  }
  /** Retains all pages of `key` but those in `held`, and returns them. */
  retainMatching(key: string, held: readonly GlyphAtlas[] = []): GlyphAtlas[] {
    const pages = [...this.pages].filter((page) => page.key === key && !held.includes(page));
    for (const page of pages) {
      page.references++;
      page.lastUsed = ++this.clock;
    }
    return pages;
  }
  release(page: GlyphAtlas): void {
    page.references--;
    page.lastUsed = ++this.clock;
    if (!page.references) {
      if (page.full) {
        page.dispose();
        this.pages.delete(page);
      }
      this.wake("atlas");
    }
  }
  waitForCapacity(owner: object, kind: "atlas" | "surface", wake: () => void): void {
    this.waiters.set(owner, { kind, wake });
  }
  cancelWaiter(owner: object): void {
    this.waiters.delete(owner);
  }
  private wake(kind: "atlas" | "surface"): void {
    for (const [owner, waiter] of this.waiters) {
      if (waiter.kind !== kind) continue;
      this.waiters.delete(owner);
      waiter.wake();
    }
  }
  reserveSurface(owner: object, bytes: number): boolean {
    const limits = getWebGPUResourceLimits();
    if (bytes > limits.surfaceBytes) return false;
    const required = () => this.usedSurfaces - (this.surfaces.get(owner) ?? 0) + bytes;
    if (required() > limits.surfaceBytes)
      this.reclaimFor(owner, () => required() > limits.surfaceBytes);
    const next = required();
    if (next > limits.surfaceBytes) return false;
    const freed = next < this.usedSurfaces;
    this.usedSurfaces = next;
    this.surfaces.set(owner, bytes);
    if (freed) this.wake("surface");
    return true;
  }
  releaseSurface(owner: object): void {
    const bytes = this.surfaces.get(owner) ?? 0;
    this.usedSurfaces -= bytes;
    this.surfaces.delete(owner);
    if (bytes) this.wake("surface");
  }
  diagnostics() {
    return {
      sharedAtlasBytes: this.pages.size * ATLAS_BYTES,
      sharedAtlasPages: this.pages.size,
      sharedSurfaceBytes: this.usedSurfaces,
      activeSurfaces: this.surfaces.size,
    };
  }
  dispose(): void {
    this.discardBatch();
    if (this.rasterFrame !== undefined) cancelAnimationFrame(this.rasterFrame);
    for (const page of this.pages) page.dispose();
    this.pages.clear();
    this.surfaces.clear();
    this.panes.clear();
    this.waiters.clear();
    this.usedSurfaces = 0;
  }
}
const pools = new WeakMap<GPUDevice, RendererResources>();
export function rendererResources(device: GPUDevice): RendererResources {
  let pool = pools.get(device);
  if (!pool) {
    pool = new RendererResources(device);
    pools.set(device, pool);
    activePools.add(pool);
    ensureBatchHook();
  }
  return pool;
}
export function discardRendererBatch(device: GPUDevice): void {
  pools.get(device)?.discardBatch();
}
export function disposeRendererResources(device: GPUDevice): void {
  const pool = pools.get(device);
  pool?.dispose();
  if (pool) {
    activePools.delete(pool);
    releaseBatchHookIfIdle();
  }
  pools.delete(device);
}
