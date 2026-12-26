/// <reference types="@webgpu/types" />
import { CellFlags, leadingColumn, type TerminalCell } from "../types";
import {
  REQUESTS_FULL,
  ROW_BLINK,
  ROW_RASTER,
  type AcceleratedCell,
  type AcceleratedFrame,
  type FrameAccelerator,
  type PackedProjection,
  type PackedSource,
  type RowPacker,
} from "./frame-accelerator";
import { acquireRendererDevice, releaseRendererDevice, type RendererDevice } from "./webgpu-device";

import {
  BLINK_MASK,
  ATLAS_SIZE,
  AtlasFull,
  COLOR_GLYPH,
  GlyphAtlas,
  rendererResources,
  type PresentationSync,
  type Tile,
} from "./webgpu-resources";

import {
  prepareTerminalCanvasRead,
  registerTerminalCanvasReplay,
  unregisterTerminalCanvasReplay,
  type WebGPURendererStatus,
} from "../webgpu-config";

export { prepareTerminalCanvasRead, type WebGPURendererStatus };

// The shader reads one four-word Cell per position, cursor or overlay.
const CELL_WORDS = 4;
const CELL_BYTES = CELL_WORDS * Uint32Array.BYTES_PER_ELEMENT;

// Kinds of request of a `RowPacker`, and the answers besides a tile.
const LAYERS = ["mask", "tint", "text"] as const;
const REQUEST_GREY = 3;
const REQUEST_WORDS = 10;
const ANSWER_TILE = 0;
const ANSWER_OTHER_KIND = 1;
const ANSWER_NEVER = 2;
const NO_COLOR = 0xffffffff;
const PAGE_SHIFT = 26;
/** Each round answers at least 64 requests, unless their answers are forgotten at once. */
const MAX_ROUNDS = 1024;

/** Numbers of the raster keys for `RowPacker`s, which are never used again. */
const fonts = new Map<string, number>();
let fontCount = 0;
function fontNumber(key: string): number {
  let font = fonts.get(key);
  if (font === undefined) {
    if (fonts.size >= 64) fonts.clear();
    fonts.set(key, (font = ++fontCount));
  }
  return font;
}

interface SharedResizeHub {
  observer: ResizeObserver;
  targets: Map<Element, Set<PresentationSync>>;
}

const resizeHubs = new WeakMap<Document, SharedResizeHub>();

function getResizeHub(doc: Document): SharedResizeHub | null {
  if (typeof ResizeObserver === "undefined") return null;
  let hub = resizeHubs.get(doc);
  if (!hub) {
    const targets = new Map<Element, Set<PresentationSync>>();
    const observer = new ResizeObserver((entries) => {
      const seen = new Set<PresentationSync>();
      for (const entry of entries) {
        const set = targets.get(entry.target);
        if (!set) continue;
        for (const sync of set) seen.add(sync);
      }
      if (seen.size === 0) return;
      const items = [...seen];
      // Batch layout reads before style writes so multi-pane grids trigger one layout.
      const boxes = items.map((item) => item.read());
      for (let i = 0; i < items.length; i++) {
        const box = boxes[i];
        if (box) items[i].write(box);
      }
    });
    hub = { observer, targets };
    resizeHubs.set(doc, hub);
  }
  return hub;
}

function observeResize(doc: Document, el: Element, sync: PresentationSync): void {
  const hub = getResizeHub(doc);
  if (!hub) return;
  let set = hub.targets.get(el);
  if (!set) {
    set = new Set();
    hub.targets.set(el, set);
    hub.observer.observe(el);
  }
  set.add(sync);
}

function unobserveResize(doc: Document, el: Element, sync: PresentationSync): void {
  const hub = resizeHubs.get(doc);
  if (!hub) return;
  const set = hub.targets.get(el);
  if (!set) return;
  set.delete(sync);
  if (set.size === 0) {
    hub.targets.delete(el);
    hub.observer.unobserve(el);
  }
}

/** GPU resources contain a projection only. The state source remains authoritative. */
export class WebGPUCells implements FrameAccelerator {
  readonly ready: Promise<boolean>;
  private shared?: RendererDevice;
  private canvas?: HTMLCanvasElement;
  private context?: GPUCanvasContext;
  private pages: GlyphAtlas[] = [];
  private pageIndices = new Uint32Array(0);
  private pageUse = new Uint8Array(8);
  private atlasKey = "";
  private tilePage = 0;
  private lastView?: Pick<
    AcceleratedFrame,
    "cols" | "rows" | "width" | "height" | "cellWidth" | "cellHeight" | "rasterAll"
  > & {
    overlays: number;
  };
  private suspended = false;
  private focused = true;
  private recoveryTimer?: ReturnType<typeof setTimeout>;
  private recoveryAttempts = 0;
  private lastLoss = -Infinity;
  private warmupPending = false;
  private suspendTimer?: ReturnType<typeof setTimeout>;
  private gutter?: GPUTexture;
  private raster?: GPUTexture;
  private rasterBinding?: GPUBindGroup;
  private rasterStorage?: GPUBuffer;
  private rasterHeight = 0;
  private rasterLayout = "";
  private rasterCount = 0;
  private rasterReadback?: HTMLCanvasElement;
  private readonly readbackP3: boolean;
  private rasterFlags = new Uint8Array(0);
  private rasterRows = new Set<number>();
  private rasterCursor = "";
  private rasterCursorRow = -1;
  private surfaceBytes = 0;
  private uniform?: GPUBuffer;
  private readonly uniformData = new ArrayBuffer(32);
  private readonly uniformF32 = new Float32Array(this.uniformData);
  private readonly uniformU32 = new Uint32Array(this.uniformData);
  private uniformValid = false;
  private cursorSlotZeroed = false;
  private storage?: GPUBuffer;
  private bindings: GPUBindGroup[] = [];
  private presentationDirty = true;
  private holdBox = false;
  private readonly observer: MutationObserver;
  private readonly presentationSync: PresentationSync = {
    read: () => (this.visible ? this.readPresentationBox() : null),
    write: (box) => this.writePresentationBox(box),
  };
  private presentationParent: HTMLElement | null = null;
  private packer?: RowPacker;
  private packedSource?: PackedSource;
  private rasterBudget = 0;
  private rasterDeadline = 0;
  private data = new Uint32Array(0);
  private source: AcceleratedFrame["source"] | null = null;
  private geometry = "";
  private revision = -1;
  private head = 0;
  private viewportY = 0;
  private valid = false;
  private gutterKey = "";
  private misses = 0;
  private warmingFailures = 0;
  /** Tiles cached since a frame last needed few: a bounded set stops growing. */
  private warmedSinceConverged = 0;
  /** Last atlas upload: glyphs drawn into the atlas canvas run on the GPU there. */
  private uploadMs = 0;
  private lastWarmupAttempt = -Infinity;
  private retryAfter = 0;
  private atlasRetryTimer?: ReturnType<typeof setTimeout>;
  private retriedAtlasBudget = false;
  private originalOpacity = "";
  private visible = false;
  private destroyed = false;
  private status: WebGPURendererStatus = {
    state: "initializing",
    active: "canvas",
    reason: null,
    atlasBytes: 0,
    cachedCells: 0,
    frames: 0,
    uploadedRows: 0,
    rasterRows: 0,
    rasterBytes: 0,
    rasterUploadedBytes: 0,
  };
  private readonly onLoss = (reason: string) => {
    if (this.destroyed) return;
    if (performance.now() - this.lastLoss > 30000) this.recoveryAttempts = 0;
    this.lastLoss = performance.now();
    this.status.state = "lost";
    this.status.reason = reason;
    this.hide();
    this.release();
    this.scheduleRecovery();
    // Restore the Canvas baseline with a complete paint after resource loss.
    this.invalidate();
    this.requestRender();
  };

  constructor(
    private fallback: HTMLCanvasElement,
    private requestRender: (force?: boolean) => void,
    private colorSpace: PredefinedColorSpace = "srgb",
  ) {
    const userAgent =
      (fallback.ownerDocument.defaultView?.navigator ?? globalThis.navigator)?.userAgent ?? "";
    // WebKit's external-image copy currently converts P3 canvases to sRGB
    // despite the destination colorSpace. Preserve native P3 components via
    // a CPU staging band; normal sRGB and Chromium retain the direct copy.
    this.readbackP3 =
      colorSpace === "display-p3" &&
      /AppleWebKit\//.test(userAgent) &&
      !/(Chrome|Chromium|Edg)\//.test(userAgent);
    this.observer = new MutationObserver(() => {
      if (this.visible) this.syncPresentation();
    });
    this.observer.observe(fallback, { attributes: true, attributeFilter: ["style", "class"] });
    observeResize(fallback.ownerDocument, fallback, this.presentationSync);
    this.ready = this.initialize();
  }

  isReady(): boolean {
    return this.status.state === "ready" && !this.suspended;
  }

  getStatus(): WebGPURendererStatus {
    return {
      ...this.status,
      cachedCells: this.pages.reduce((sum, page) => sum + page.size, 0),
      atlasBytes: this.pages.length * ATLAS_SIZE * ATLAS_SIZE * 4,
      ...(this.shared ? rendererResources(this.shared.device).diagnostics() : {}),
    };
  }

  getPresentationCanvas(): HTMLCanvasElement {
    return this.visible && this.canvas ? this.canvas : this.fallback;
  }

  private async initialize(): Promise<boolean> {
    const shared = await acquireRendererDevice();
    if (this.destroyed) {
      if (shared) releaseRendererDevice(shared);
      return false;
    }
    if (!shared || shared.failed) {
      if (shared) releaseRendererDevice(shared);
      this.status.state = "unavailable";
      this.status.reason = "WebGPU adapter or pipeline unavailable";
      return false;
    }
    this.shared = shared;
    shared.listeners.add(this.onLoss);
    this.status.state = "ready";
    this.updateActivity(false);
    this.requestRender();
    return true;
  }

  private scheduleRecovery(): void {
    if (
      this.destroyed ||
      this.suspended ||
      this.recoveryTimer !== undefined ||
      this.recoveryAttempts >= 3
    )
      return;
    const delay = [250, 1000, 4000][this.recoveryAttempts++];
    this.recoveryTimer = setTimeout(async () => {
      this.recoveryTimer = undefined;
      if (this.destroyed || this.suspended) return;
      this.status.state = "initializing";
      if (!(await this.initialize())) this.scheduleRecovery();
    }, delay);
  }

  setFocused(focused: boolean): void {
    this.focused = focused;
    this.updateActivity(false);
  }
  private updateActivity(changed: boolean): void {
    if (this.shared)
      rendererResources(this.shared.device).updatePane(
        this,
        !this.suspended,
        this.focused,
        changed,
        this.reclaimView,
      );
  }
  private readonly reclaimView = (): void => {
    // Keep a visible idle pane's last image intact while releasing its GPU
    // projection. Reuse the fallback backing store; do not allocate a snapshot.
    if (!this.suspended && this.visible && this.canvas) {
      const ctx = this.fallback.getContext("2d");
      if (!ctx) return;
      ctx.save();
      try {
        // WebGPU presentation textures expire after presentation. Replay the
        // retained projection into a fresh texture before copying its pixels.
        if (this.lastView) this.drawProjection(this.lastView, this.lastView.overlays, true);
        ctx.resetTransform();
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = "copy";
        ctx.drawImage(this.canvas, 0, 0);
      } catch {
        return; // Preserve the GPU view if the browser cannot copy it.
      } finally {
        ctx.restore();
      }
    }
    this.hide("resources reclaimed for an active pane");
    this.releaseView();
    this.retryAfter = performance.now() + 2000;
    if (!this.suspended) this.requestRender();
  };

  private prepare(): void {
    if (this.canvas) return;
    const shared = this.shared!;
    const canvas = this.fallback.ownerDocument.createElement("canvas");
    canvas.setAttribute("aria-hidden", "true");
    canvas.dataset.terminalRenderer = "webgpu";
    const context = canvas.getContext("webgpu");
    if (!context) throw new Error("WebGPU canvas unavailable");
    this.canvas = canvas;
    this.context = context;
    registerTerminalCanvasReplay(canvas, () => {
      if (this.visible && this.lastView && this.shared)
        this.drawProjection(this.lastView, this.lastView.overlays, true);
    });
    context.configure({
      device: shared.device,
      format: shared.format,
      alphaMode: "premultiplied",
      colorSpace: this.colorSpace,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    this.uniform = shared.device.createBuffer({
      size: 32,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.uniformValid = false;
  }

  setVisible(visible: boolean): void {
    if (this.destroyed) return;
    // A pane returning to view deserves a fresh admission attempt. Repeated
    // visible paints must retain the cooldown that prevents resource thrashing.
    if (visible && this.suspended) this.retryAfter = 0;
    this.suspended = !visible;
    this.updateActivity(false);
    if (!visible && this.recoveryTimer !== undefined) {
      clearTimeout(this.recoveryTimer);
      this.recoveryTimer = undefined;
      this.recoveryAttempts = Math.max(0, this.recoveryAttempts - 1);
    }
    if (
      visible &&
      (this.status.state === "lost" ||
        (this.status.state === "unavailable" && this.recoveryAttempts > 0))
    )
      this.scheduleRecovery();
    if (!visible && this.shared) rendererResources(this.shared.device).cancelWaiter(this);
    if (this.suspendTimer !== undefined) clearTimeout(this.suspendTimer);
    this.suspendTimer = undefined;
    if (!visible)
      this.suspendTimer = setTimeout(() => {
        this.suspendTimer = undefined;
        this.hide();
        this.releaseView();
      }, 1000);
  }

  invalidate(): void {
    this.valid = false;
  }

  hide(reason?: string): void {
    if (reason && this.status.state === "ready") this.status.reason = reason;
    if (this.shared)
      rendererResources(this.shared.device).cancelPresentationSync(this.presentationSync);
    if (this.visible) {
      this.fallback.style.opacity = this.originalOpacity;
      if (this.canvas) this.canvas.style.display = "none";
    }
    this.visible = false;
    this.holdBox = false;
    this.status.active = "canvas";
    this.valid = false;
  }

  private show(): void {
    const canvas = this.canvas!;
    const parent = this.fallback.parentElement;
    if (this.visible && !this.presentationDirty && canvas.parentElement === parent) return;
    if (!this.visible) {
      this.originalOpacity = this.fallback.style.opacity;
      this.fallback.style.opacity = "0"; // retain its input/hit-testing surface
    }
    if (canvas.parentElement !== this.fallback.parentElement) this.fallback.after(canvas);
    if (this.presentationParent !== parent) {
      if (this.presentationParent)
        unobserveResize(
          this.fallback.ownerDocument,
          this.presentationParent,
          this.presentationSync,
        );
      this.presentationParent = parent;
      this.observer.disconnect();
      this.observer.observe(this.fallback, {
        attributes: true,
        attributeFilter: ["style", "class"],
      });
      if (parent) {
        this.observer.observe(parent, {
          attributes: true,
          attributeFilter: ["style", "class"],
          childList: true,
        });
        observeResize(this.fallback.ownerDocument, parent, this.presentationSync);
      }
    }
    // Discard mutation records caused by our own opacity/append edits above so
    // the observer does not schedule a redundant synchronous layout microtask.
    this.observer.takeRecords();
    this.visible = true;
    this.status.active = "webgpu";
    if (
      !this.shared ||
      !rendererResources(this.shared.device).queuePresentationSync(this.presentationSync)
    ) {
      this.syncPresentation();
    }
  }

  holdPresentation(): void {
    if (this.visible) this.holdBox = true;
  }

  private readPresentationBox(): Record<string, string> | null {
    if (!this.canvas || this.holdBox) return null;
    // Inline dimensions are only a request: flex sizing and stylesheet rules
    // can change the used size. Mirror the input surface's resolved box so
    // drawing, selection and pointer coordinates continue to agree.
    const style = this.fallback.ownerDocument.defaultView!.getComputedStyle(this.fallback);
    return {
      position: "absolute",
      left: `${this.fallback.offsetLeft}px`,
      top: `${this.fallback.offsetTop}px`,
      width: style.width,
      height: style.height,
      boxSizing: style.boxSizing,
      padding: style.padding,
      border: style.border,
      transform: this.fallback.style.transform || style.transform,
      transformOrigin: this.fallback.style.transformOrigin || style.transformOrigin,
      clipPath: this.fallback.style.clipPath,
      pointerEvents: "none",
      display: "block",
      opacity: this.originalOpacity,
    };
  }

  private writePresentationBox(box: Record<string, string>): void {
    if (!this.canvas || this.holdBox) return;
    Object.assign(this.canvas.style, box);
    this.presentationDirty = false;
  }

  private syncPresentation(): void {
    const box = this.readPresentationBox();
    if (box) this.writePresentationBox(box);
  }

  paint(frame: AcceleratedFrame): boolean {
    if (
      this.suspended ||
      this.status.state !== "ready" ||
      !this.fallback.parentElement ||
      !frame.cols ||
      !frame.rows
    )
      return false;
    const now = performance.now();
    const busy =
      frame.source.hasPendingOutput?.() ?? (!!frame.source.needsFullRedraw?.() || !!frame.scroll);
    this.updateActivity(busy);
    if (now < this.retryAfter && this.revision === frame.revision) return false;
    // A continuously changing cold working set can outrun rasterization. Keep
    // Canvas responsive instead of paying the warmup cost on every output frame.
    // Deferred paints resume full-speed warming as soon as output becomes idle.
    if (this.warmingFailures >= 8 && busy && now - this.lastWarmupAttempt < 100) {
      this.requestDeferredPaint();
      return false;
    }
    this.misses = 0;
    // A rejected frame pays its Canvas fallback anyway, so warm-up may spend as
    // much up to 8 ms, and half of a longer one: a large grid would otherwise pay
    // for many of them. Canvas takes about 2 µs per cell. What uploading the last
    // tiles cost counts, too. Once backing off, a short attempt only probes for
    // idle output.
    const fallback = frame.fallbackMs ?? 0;
    const canvas = Math.max(fallback, 0.002 * frame.cols * frame.rows);
    this.rasterBudget =
      this.warmingFailures >= 8
        ? 0.75
        : Math.max(0.75, Math.max(Math.min(8, fallback), canvas / 2) - this.uploadMs);
    this.rasterDeadline = now + this.rasterBudget;
    try {
      return this.paintFrame(frame);
    } catch (error) {
      if (error instanceof RasterBudgetExceeded) {
        // Caching many tiles converges on a bounded working set. Slow attempts,
        // or a set that outgrows two atlas pages (a stream of new glyphs), back off.
        this.warmedSinceConverged += this.misses;
        if (this.misses <= 64 || this.warmedSinceConverged > 8192) this.warmingFailures++;
        this.lastWarmupAttempt = now;
        this.status.reason = "warming cell atlas";
        this.requestDeferredPaint();
      } else if (error instanceof AtlasBudgetExceeded) {
        this.status.reason = "shared atlas budget";
        this.detachAtlas();
        this.retryAfter = performance.now() + 1000;
        // A complete replacement can temporarily need both the old and new
        // working sets. Retry once after releasing the old projection, even
        // when no more output arrives. Truly oversized sets stay on Canvas.
        if (!this.retriedAtlasBudget) {
          this.retriedAtlasBudget = true;
          this.atlasRetryTimer = setTimeout(() => {
            this.atlasRetryTimer = undefined;
            this.onCapacity();
          }, 1000);
        }
        rendererResources(this.shared!.device).waitForCapacity(this, "atlas", this.onCapacity);
      } else if (error instanceof AtlasFull) {
        if (this.pages.length === 1 && !this.pages[0].full && this.pages[0].size > 0) {
          this.pages[0].full = true;
          this.status.reason = "warming cell atlas";
          this.valid = false;
          this.requestDeferredPaint();
          return false;
        }
        // Atomically abandon this projection. Never evict a tile referenced by
        // retained rows. A subsequent smaller working set can rebuild the atlas.
        this.detachAtlas();
        this.status.reason = "cell atlas capacity";
        this.retryAfter = performance.now() + 1000;
      } else {
        this.status.state = "lost";
        this.status.reason = String(error);
        this.release();
      }
      this.valid = false;
      return false;
    }
  }

  private paintFrame(frame: AcceleratedFrame): boolean {
    const { device, pipeline } = this.shared!;
    const pool = rendererResources(device);
    const overlays = frame.rasterAll ? [] : (frame.backgrounds ?? []);
    const cellCount = frame.rasterAll ? 1 : frame.cols * frame.rows + 1 + overlays.length;
    const geometry = `${!!frame.rasterAll}/${overlays.length}/${frame.width}/${frame.height}/${frame.cols}/${frame.rows}/${frame.cellWidth}/${frame.cellHeight}`;
    if (this.revision !== frame.revision || this.geometry !== geometry) {
      this.valid = false;
      this.revision = frame.revision;
    }
    if (
      frame.width > device.limits.maxTextureDimension2D ||
      frame.height > device.limits.maxTextureDimension2D ||
      cellCount * CELL_BYTES > device.limits.maxStorageBufferBindingSize
    ) {
      this.hide("device limits");
      this.releaseView();
      return false;
    }
    if (this.atlasKey !== frame.rasterKey) {
      this.detachAtlas();
      this.atlasKey = frame.rasterKey;
      this.retriedAtlasBudget = false;
    }
    if (frame.rasterAll && this.pages.length) this.detachAtlas();
    if (!frame.rasterAll && !this.pages.length) {
      this.pages = pool.retainMatching(frame.rasterKey);
      if (!this.pages.length) this.acquirePage(frame);
    }
    if (this.geometry !== geometry) {
      const bytes =
        frame.width * frame.height * 8 +
        cellCount * CELL_BYTES +
        Math.max(1, frame.width - Math.round(frame.cols * frame.cellWidth)) * frame.height * 4;
      if (!pool.reserveSurface(this, bytes)) {
        this.hide("shared surface budget");
        this.releaseView();
        pool.waitForCapacity(this, "surface", this.onCapacity);
        return false;
      }
      this.surfaceBytes = bytes;
      this.releaseRaster();
      this.rasterRows.clear();
      this.rasterFlags = new Uint8Array(frame.rows);
      this.prepare();
      this.geometry = geometry;
      this.presentationDirty = true;
      this.canvas!.width = frame.width;
      this.canvas!.height = frame.height;
      this.storage?.destroy();
      this.gutter?.destroy();
      this.storage = device.createBuffer({
        label: "TermSplit retained cells",
        size: cellCount * CELL_BYTES,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      this.gutter = device.createTexture({
        size: [Math.max(1, frame.width - Math.round(frame.cols * frame.cellWidth)), frame.height],
        format: "rgba8unorm",
        usage:
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.COPY_DST |
          GPUTextureUsage.RENDER_ATTACHMENT,
      });
      this.data = new Uint32Array(cellCount * CELL_WORDS);
      this.cursorSlotZeroed = true;
      this.pageIndices = new Uint32Array(frame.rasterAll ? 0 : frame.cols * frame.rows + 1);
      this.gutterKey = "";
      this.bindings = [];
    }
    const full =
      !this.valid ||
      frame.forceAll ||
      this.viewportY !== (frame.viewportY ?? 0) ||
      this.source !== frame.source ||
      (!!frame.source.needsFullRedraw?.() && !frame.scroll);
    // A packer finds out itself which rows moved.
    let moved = false;
    if (full && !frame.packed) this.head = 0;
    else if (frame.scroll) this.head = (this.head + frame.scroll.offset) % frame.rows;
    const changed: number[] = [];
    const onlyPage = () => (this.pages.length === 1 && !this.pages[0].full ? this.pages[0] : null);
    if (frame.packed) {
      if (this.packRows(frame, frame.packed, changed)) moved = true;
    } else {
      // Its cells are overwritten.
      this.packer?.free();
      this.packer = this.packedSource = undefined;
      if (!this.readRows(frame, full, onlyPage(), changed)) return false;
    }
    const singlePage = onlyPage();
    const cursorOffset = frame.cols * frame.rows * CELL_WORDS;
    let cursorWritten = false;
    let rasterCursorRow = -1;
    if (
      !frame.rasterAll &&
      frame.cursor.visible &&
      frame.cursor.x >= 0 &&
      frame.cursor.x < frame.cols &&
      frame.cursor.y >= 0 &&
      frame.cursor.y < frame.rows
    ) {
      if (!this.cursorSlotZeroed) {
        this.data.fill(0, cursorOffset);
      }
      const row = frame.packed
        ? (frame.source as PackedSource).readRow(frame.cursor.y - frame.packed.scrolled)
        : (frame.getLine ?? frame.source.getLine.bind(frame.source))(frame.cursor.y);
      const x = leadingColumn(row, frame.cursor.x);
      const cell = row?.[x];
      if (cell) {
        const text =
          cell.grapheme_len > 0
            ? (frame.getGraphemeString?.(frame.cursor.y, x) ??
              frame.source.getGraphemeString?.(frame.cursor.y, x))
            : undefined;
        const tile = singlePage
          ? singlePage.tile(cell, text, x, frame, "cursor", this.spendRaster)
          : this.tile(cell, text, x, frame, "cursor");
        if (!singlePage) this.pageIndices[frame.cols * frame.rows] = this.tilePage;
        if (!tile) {
          if (!frame.rasterizeRows) return false;
          rasterCursorRow = frame.cursor.y;
        } else {
          this.data[cursorOffset] = tile.atlas;
          this.data[cursorOffset + 1] = tile.extent;
          this.data[cursorOffset + 2] = Math.round(x * frame.cellWidth);
          this.data[cursorOffset + 3] = frame.cursor.y;
          cursorWritten = true;
        }
      }
    } else if (!this.cursorSlotZeroed) {
      this.data.fill(0, cursorOffset);
    }
    const cursorOrOverlaysActive = cursorWritten || overlays.length > 0;
    const needsCursorUpload = cursorOrOverlaysActive || !this.cursorSlotZeroed;
    this.prunePages(frame.cols * frame.rows);
    const patches = new Set<number>();
    for (let y = 0; y < frame.rows; y++) {
      if (!this.rasterFlags[(y + this.head) % frame.rows] && y !== rasterCursorRow) continue;
      for (let row = Math.max(0, y - 1); row <= Math.min(frame.rows - 1, y + 1); row++)
        patches.add(row);
    }
    if (!this.updateRaster(frame, patches, changed, full || moved)) return false;
    for (let index = 0; index < overlays.length; index++) {
      const overlay = overlays[index];
      const offset = cursorOffset + (index + 1) * CELL_WORDS;
      const left = Math.round(overlay.x * frame.cellWidth);
      this.data[offset] = overlay.color;
      this.data[offset + 1] = Math.round((overlay.x + overlay.width) * frame.cellWidth) - left;
      this.data[offset + 2] = left;
      this.data[offset + 3] = overlay.y;
    }
    const uploadStart = performance.now();
    for (let index = 0; index < this.pages.length; index++) {
      const page = this.pages[index];
      page.upload();
      this.bindings[index] ??= device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this.uniform! } },
          { binding: 1, resource: { buffer: this.storage! } },
          { binding: 2, resource: page.texture.createView() },
          { binding: 3, resource: this.gutter!.createView() },
        ],
      });
    }
    this.uploadMs = performance.now() - uploadStart;
    const gutterKey = `${frame.revision}/${frame.gutterKey}`;
    if (!frame.rasterAll && this.gutterKey !== gutterKey) {
      const image = frame.rasterizeGutter();
      device.queue.copyExternalImageToTexture(
        { source: image },
        { texture: this.gutter!, premultipliedAlpha: true },
        [image.width, image.height],
      );
      this.gutterKey = gutterKey;
    }
    if (frame.rasterAll) {
      this.gutterKey = gutterKey;
      // Raster composition has no cell-buffer payload.
    } else if ((full && !frame.packed) || changed.length === frame.rows) {
      device.queue.writeBuffer(this.storage!, 0, this.data.buffer);
    } else {
      // Physical rows follow display order until the ring wraps. Split
      // there and at clean gaps so each upload covers only changed cells.
      const rowBytes = frame.cols * CELL_BYTES;
      const tailBytes = (1 + overlays.length) * CELL_BYTES;
      let cursorUploaded = !needsCursorUpload;
      for (let i = 0; i < changed.length; ) {
        const first = changed[i++];
        let end = first + 1;
        while (i < changed.length && changed[i] === end) {
          i++;
          end++;
        }
        const offset = first * rowBytes;
        let size = (end - first) * rowBytes;
        if (!cursorUploaded && end === frame.rows) {
          size += tailBytes;
          cursorUploaded = true;
        }
        device.queue.writeBuffer(this.storage!, offset, this.data.buffer, offset, size);
      }
      if (!cursorUploaded) {
        const cursorBytes = cursorOffset * Uint32Array.BYTES_PER_ELEMENT;
        device.queue.writeBuffer(
          this.storage!,
          cursorBytes,
          this.data.buffer,
          cursorBytes,
          tailBytes,
        );
      }
    }
    if (!frame.rasterAll) this.cursorSlotZeroed = !cursorOrOverlaysActive;
    const uniformFlags = Number(this.readbackP3) | (frame.textBlinkVisible === false ? 2 : 0);
    if (
      !this.uniformValid ||
      this.uniformF32[0] !== frame.width ||
      this.uniformF32[1] !== frame.height ||
      this.uniformF32[2] !== frame.cellWidth ||
      this.uniformF32[3] !== frame.cellHeight ||
      this.uniformU32[4] !== frame.cols ||
      this.uniformU32[5] !== frame.rows ||
      this.uniformU32[6] !== this.head ||
      this.uniformU32[7] !== uniformFlags
    ) {
      this.uniformF32[0] = frame.width;
      this.uniformF32[1] = frame.height;
      this.uniformF32[2] = frame.cellWidth;
      this.uniformF32[3] = frame.cellHeight;
      this.uniformU32[4] = frame.cols;
      this.uniformU32[5] = frame.rows;
      this.uniformU32[6] = this.head;
      this.uniformU32[7] = uniformFlags;
      device.queue.writeBuffer(this.uniform!, 0, this.uniformData);
      this.uniformValid = true;
    }
    this.lastView = {
      cols: frame.cols,
      rows: frame.rows,
      width: frame.width,
      height: frame.height,
      cellWidth: frame.cellWidth,
      cellHeight: frame.cellHeight,
      rasterAll: frame.rasterAll,
      overlays: overlays.length,
    };
    this.drawProjection(frame, overlays.length);
    pool.cancelWaiter(this);
    this.source = frame.source;
    this.viewportY = frame.viewportY ?? 0;
    this.valid = true;
    // A frame that still caches many tiles keeps warming; it has not converged.
    if (this.misses <= 64) this.warmingFailures = this.warmedSinceConverged = 0;
    else this.warmedSinceConverged += this.misses;
    this.status.reason = null;
    this.retriedAtlasBudget = false;
    if (this.atlasRetryTimer !== undefined) clearTimeout(this.atlasRetryTimer);
    this.atlasRetryTimer = undefined;
    this.status.frames++;
    this.status.uploadedRows += changed.length;
    if (this.holdBox) {
      // The surface now matches the new box: present it.
      this.holdBox = false;
      this.presentationDirty = true;
    }
    this.show();
    return true;
  }

  /** Reads the rows that changed cell by cell and adds their places to `changed`. */
  private readRows(
    frame: AcceleratedFrame,
    full: boolean,
    singlePage: GlyphAtlas | null,
    changed: number[],
  ): boolean {
    for (let y = 0; y < frame.rows; y++) {
      if (
        !full &&
        !(
          frame.dirtyRows?.has(y) ||
          (frame.scroll ? frame.scroll.dirtyRows.has(y) : frame.source.isRowDirty(y))
        )
      )
        continue;
      const physical = (y + this.head) % frame.rows;
      this.rasterFlags[physical] = frame.rasterAll ? 1 : 0;
      if (frame.rasterAll) {
        changed.push(physical);
        continue;
      }
      let line = frame.getLine ? frame.getLine(y) : frame.source.getLine(y);
      if (!line || line.length !== frame.cols) {
        if (!frame.rasterizeRows) return false;
        this.rasterFlags[physical] = 1;
        this.data.fill(
          0,
          physical * frame.cols * CELL_WORDS,
          (physical + 1) * frame.cols * CELL_WORDS,
        );
        this.pageIndices.fill(0, physical * frame.cols, (physical + 1) * frame.cols);
        changed.push(physical);
        continue;
      }
      if (frame.resolveCell) line = line.map((cell, x) => frame.resolveCell!(cell, x, y));
      const start = physical * frame.cols * CELL_WORDS;
      for (let x = 0; x < frame.cols; x++) {
        const cell = line[x];
        const offset = start + x * CELL_WORDS;
        if (cell.width === 0) {
          this.data.fill(0, offset, offset + CELL_WORDS);
          this.pageIndices[physical * frame.cols + x] = 0;
          continue;
        }
        if ((cell.width !== 1 && cell.width !== 2) || x + cell.width > frame.cols) {
          if (!frame.rasterizeRows) return false;
          this.rasterFlags[physical] = 1;
          this.data.fill(0, start, start + frame.cols * CELL_WORDS);
          this.pageIndices.fill(0, physical * frame.cols, (physical + 1) * frame.cols);
          break;
        }
        const text =
          cell.grapheme_len > 0
            ? (frame.getGraphemeString?.(y, x) ?? frame.source.getGraphemeString?.(y, x))
            : undefined;
        const background = frame.backgroundColor(cell);
        const textTile = singlePage
          ? singlePage.tile(cell, text, x, frame, "text", this.spendRaster)
          : this.tile(cell, text, x, frame, "text");
        if (!singlePage) this.pageIndices[physical * frame.cols + x] = this.tilePage;
        if (!textTile) {
          if (!frame.rasterizeRows) {
            this.status.reason = "cell raster requires Canvas";
            return false;
          }
          this.rasterFlags[physical] = 1;
          // Replace this row and its neighbors after cell composition. Their
          // shared raster preserves ink crossing both cell and row boundaries.
          this.data.fill(0, start, start + frame.cols * CELL_WORDS);
          this.pageIndices.fill(0, physical * frame.cols, (physical + 1) * frame.cols);
          break;
        }
        this.data[offset] = textTile.atlas;
        this.data[offset + 1] = textTile.extent;
        this.data[offset + 2] = background < 0 ? 0 : background | (cell.width << 24);
        const ink =
          (cell.flags & CellFlags.INVERSE) !== 0
            ? (cell.bg_r << 16) | (cell.bg_g << 8) | cell.bg_b
            : (cell.fg_r << 16) | (cell.fg_g << 8) | cell.fg_b;
        this.data[offset + 3] =
          ink | textTile.inkFlags | ((cell.flags & CellFlags.BLINK) !== 0 ? BLINK_MASK : 0);
      }
      changed.push(physical);
    }
    return true;
  }

  /** Takes the rows that changed from the packer. Returns whether rows moved in the picture. */
  private packRows(frame: AcceleratedFrame, packed: PackedProjection, changed: number[]): boolean {
    const source = frame.source as PackedSource;
    if (this.packedSource !== source) {
      this.packer?.free();
      this.packer = source.createRowPacker();
      this.packedSource = source;
      this.valid = false;
    }
    const packer = this.packer!;
    const picture = new Uint32Array(11 + packed.pieces.length);
    picture.set([frame.rows, packed.scrolled, this.valid ? 0 : 1, fontNumber(frame.rasterKey)]);
    new Float64Array(picture.buffer, 16, 1)[0] = frame.cellWidth;
    picture.set(
      [packed.unpainted, packed.base, packed.selectedText, packed.selected, packed.hoveredLink],
      6,
    );
    picture.set(packed.pieces, 11);
    const pool = rendererResources(this.shared!.device);
    this.pages.push(...pool.retainMatching(frame.rasterKey, this.pages));
    let rows = packer.pack(picture);
    for (let round = 0; rows.requests; round++) {
      if (rows.requests === REQUESTS_FULL || round === MAX_ROUNDS) throw new AtlasFull();
      this.answerRequests(frame, packer, rows.requests);
      rows = packer.pack(picture);
    }
    const { flags, places, cells } = rows;
    const rowCells = frame.cols * CELL_WORDS;
    const indices: number[] = [];
    this.pages.forEach((page, index) => (indices[page.id] = index));
    let index = 0;
    for (let i = 0; i < places.length; i++) {
      const place = places[i];
      changed.push(place);
      this.data.set(cells.subarray(i * rowCells, (i + 1) * rowCells), place * rowCells);
      const start = place * frame.cols;
      if (this.pages.length === 1) this.pageIndices.fill(0, start, start + frame.cols);
      else
        for (let x = 0; x < frame.cols; x++) {
          // An empty tile stays on the page before it, so that both are drawn at once.
          if (cells[i * rowCells + x * CELL_WORDS + 1])
            index = indices[cells[i * rowCells + x * CELL_WORDS + 2] >>> PAGE_SHIFT];
          this.pageIndices[start + x] = index;
        }
    }
    const blinking: number[] = [];
    for (let y = 0; y < frame.rows; y++) {
      this.rasterFlags[(y + rows.first) % frame.rows] = flags[y] & ROW_RASTER ? 1 : 0;
      if (flags[y] & ROW_BLINK) blinking.push(y);
    }
    packed.blinkRows(blinking);
    const moved = this.head !== rows.first;
    this.head = rows.first;
    return moved;
  }

  /** Draws the tiles that the packer misses. */
  private answerRequests(frame: AcceleratedFrame, packer: RowPacker, words: number): void {
    const requests = packer.requests(words);
    const byte = (color: number, shift: number) => (color >>> shift) & 255;
    for (let at = 0, request = 0; at < words; request++) {
      const [kind, codepoint, flags, width, color, underline, hover, x, length] = requests.subarray(
        at,
        at + REQUEST_WORDS,
      );
      const scalars = requests.subarray(at + REQUEST_WORDS, at + REQUEST_WORDS + length);
      at += REQUEST_WORDS + length;
      if (kind === REQUEST_GREY) {
        const grey = frame.tintGrey?.(color) ?? -1;
        packer.answer(request, grey < 0 ? NO_COLOR : grey * 0x010101);
        // Another font may know the rule of the browser already.
        const rule = frame.tintRule?.();
        if (rule) packer.setGreyRule(rule);
        continue;
      }
      const ink = kind === 0 ? 0xffffff : color;
      const cell: AcceleratedCell = {
        codepoint,
        flags,
        width,
        fg_r: byte(ink, 16),
        fg_g: byte(ink, 8),
        fg_b: byte(ink, 0),
        bg_r: 0,
        bg_g: 0,
        bg_b: 0,
        hyperlink_id: 0,
        grapheme_len: Math.max(0, length - 1),
        hoverUnderlines: hover,
      };
      if (underline !== NO_COLOR) {
        cell.ul_colored = true;
        cell.ul_r = byte(underline, 16);
        cell.ul_g = byte(underline, 8);
        cell.ul_b = byte(underline, 0);
      }
      const text = length ? String.fromCodePoint(...scalars) : undefined;
      const [tile, page] = this.drawTile(frame, cell, text, x, LAYERS[kind]);
      if (tile === COLOR_GLYPH) packer.answer(request, ANSWER_OTHER_KIND);
      else if (!tile) packer.answer(request, ANSWER_NEVER);
      else {
        page.listeners.add(packer.dropTilePage);
        const tint = tile.inkFlags !== 0;
        packer.answer(request, ANSWER_TILE, tile.atlas, tile.extent, page.id, tint);
      }
    }
  }

  /** Draws a tile into the page with free places, or into another one if that is full. */
  private drawTile(
    frame: AcceleratedFrame,
    cell: AcceleratedCell,
    text: string | undefined,
    x: number,
    layer: "text" | "mask" | "tint",
  ): [Tile | null, GlyphAtlas] {
    const page = this.pages.find((cached) => !cached.full) ?? this.acquirePage(frame);
    try {
      return [page.draw(cell, text, x, frame, layer, this.spendRaster), page];
    } catch (error) {
      if (!(error instanceof AtlasFull) || page.size === 0) throw error;
      page.full = true;
      const next = this.acquirePage(frame);
      return [next.draw(cell, text, x, frame, layer, this.spendRaster), next];
    }
  }

  private drawProjection(
    frame: Pick<
      AcceleratedFrame,
      "cols" | "rows" | "width" | "height" | "cellWidth" | "cellHeight" | "rasterAll"
    >,
    overlayCount: number,
    immediate = false,
  ): void {
    const { device, pipeline } = this.shared!;
    const { encoder, submit } = rendererResources(device).acquireCommandEncoder(immediate);
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: this.context!.getCurrentTexture().createView(),
          clearValue: [0, 0, 0, 0],
          loadOp: "clear",
          storeOp: "store",
        },
      ],
    });
    if (!frame.rasterAll) {
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, this.bindings[0]);
      const count = frame.cols * frame.rows;
      pass.setScissorRect(0, 0, Math.round(frame.cols * frame.cellWidth), frame.height);
      if (this.pages.length === 1) {
        if (overlayCount) {
          pass.draw(6, count);
          pass.draw(6, overlayCount, 0, count * 2 + 2);
          pass.draw(6, count, 0, count);
        } else pass.draw(6, count * 2);
      } else {
        pass.draw(6, count);
        if (overlayCount) pass.draw(6, overlayCount, 0, count * 2 + 2);
        // Preserve logical glyph order (including overhang) across page changes.
        // Group consecutive cells instead of changing blending order by texture.
        let start = 0;
        while (start < count) {
          const pageAt = (i: number) => this.pageIndices[(i + this.head * frame.cols) % count];
          const page = pageAt(start);
          let end = start + 1;
          while (end < count && pageAt(end) === page) end++;
          pass.setBindGroup(0, this.bindings[page]);
          pass.draw(6, end - start, 0, count + start);
          start = end;
        }
      }
      if (this.pages.length > 1)
        pass.setBindGroup(0, this.bindings[this.pageIndices[count]] ?? this.bindings[0]);
      pass.draw(6, 1, 0, count * 2 + 1);
      pass.setScissorRect(0, 0, frame.width, frame.height);
      pass.draw(6, 1, 0, count * 2);
    }
    if (this.raster && this.rasterRows.size) {
      pass.setPipeline(this.shared!.rasterPipeline);
      pass.setBindGroup(0, this.rasterBinding!);
      pass.setScissorRect(
        0,
        0,
        frame.rasterAll ? frame.width : Math.round(frame.cols * frame.cellWidth),
        frame.height,
      );
      pass.draw(6, this.rasterCount);
    }
    pass.end();
    if (submit) device.queue.submit([encoder.finish()]);
  }

  private *rasterSpans(
    frame: Pick<AcceleratedFrame, "rows" | "height" | "cellHeight">,
    rows: ReadonlySet<number>,
  ): Generator<[number, number]> {
    for (let y = 0; y < frame.rows; y++) {
      if (!rows.has(y)) continue;
      const start = y;
      while (y + 1 < frame.rows && rows.has(y + 1)) y++;
      yield [
        Math.max(0, Math.floor(start * frame.cellHeight)),
        Math.min(frame.height, Math.ceil((y + 1) * frame.cellHeight)),
      ];
    }
  }

  private updateRaster(
    frame: AcceleratedFrame,
    patches: Set<number>,
    changed: number[],
    full: boolean,
  ): boolean {
    const { device, rasterPipeline } = this.shared!;
    const pool = rendererResources(device);
    if (!patches.size) {
      if (this.raster) {
        this.releaseRaster();
        pool.reserveSurface(this, this.surfaceBytes);
      }
      this.rasterRows = patches;
      this.status.rasterRows = 0;
      this.rasterCursor = "";
      this.rasterCursorRow = -1;
      return true;
    }
    if (!frame.rasterizeRows) return false;
    // In viewport raster mode the scrollbar lives in the same texture.
    // Opacity/history changes can damage it without changing any grid row.
    if (frame.rasterAll && this.gutterKey !== `${frame.revision}/${frame.gutterKey}`) full = true;
    const spans = [...this.rasterSpans(frame, patches)];
    const neededHeight = spans.reduce((sum, [top, bottom]) => sum + bottom - top, 0);
    // Pack disjoint row bands vertically. A single exceptional row must not
    // allocate a second full-size image for every terminal pane.
    const height = Math.min(frame.height, 2 ** Math.ceil(Math.log2(Math.max(1, neededHeight))));
    const bytes = frame.width * height * 4 + frame.rows * 32;
    if (!this.raster || height !== this.rasterHeight) {
      if (!pool.reserveSurface(this, this.surfaceBytes + bytes)) {
        // A rejected projection must not park its base buffers while showing
        // Canvas and starve other panes of the remaining shared budget.
        this.hide("shared raster surface budget");
        this.releaseView();
        this.retryAfter = performance.now() + 1000;
        pool.waitForCapacity(this, "surface", this.onCapacity);
        return false;
      }
      this.releaseRaster();
      this.rasterHeight = height;
      this.status.rasterBytes = bytes;
      this.raster = device.createTexture({
        label: "TermSplit retained raster rows",
        size: [frame.width, height],
        format: "rgba8unorm",
        usage:
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.COPY_DST |
          GPUTextureUsage.RENDER_ATTACHMENT,
      });
      this.rasterStorage = device.createBuffer({
        label: "TermSplit raster bands",
        size: frame.rows * 32,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      this.rasterBinding = device.createBindGroup({
        layout: rasterPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: this.raster.createView() },
          { binding: 1, resource: { buffer: this.rasterStorage } },
          { binding: 2, resource: { buffer: this.uniform! } },
        ],
      });
      full = true;
    }
    const layout = spans.map(([top, bottom]) => `${top}:${bottom}`).join("/");
    if (layout !== this.rasterLayout) {
      const data = new Float32Array(spans.length * 8);
      let packedTop = 0;
      spans.forEach(([top, bottom], i) => {
        data.set([0, top, frame.width, bottom - top, 0, packedTop, 0, 0], i * 8);
        packedTop += bottom - top;
      });
      device.queue.writeBuffer(this.rasterStorage!, 0, data.buffer);
      this.rasterLayout = layout;
      this.rasterCount = spans.length;
      full = true;
    }
    const dirty = new Set<number>();
    for (const row of [...(frame.textBlinkDamage ?? []), ...(frame.dirtyRows ?? [])])
      for (let y = Math.max(0, row - 1); y <= Math.min(frame.rows - 1, row + 1); y++) dirty.add(y);
    for (const physical of changed) {
      const row = (physical - this.head + frame.rows) % frame.rows;
      for (let y = Math.max(0, row - 1); y <= Math.min(frame.rows - 1, row + 1); y++) dirty.add(y);
    }
    const cursor = `${frame.cursor.x}/${frame.cursor.y}/${frame.cursor.visible}/${frame.cursor.key}`;
    if (cursor !== this.rasterCursor) {
      for (const row of [this.rasterCursorRow, frame.cursor.visible ? frame.cursor.y : -1]) {
        if (row < 0 || row >= frame.rows) continue;
        for (let y = Math.max(0, row - 1); y <= Math.min(frame.rows - 1, row + 1); y++)
          dirty.add(y);
      }
    }
    const repaint = new Set<number>();
    for (const row of patches)
      if (full || frame.scroll || dirty.has(row) || !this.rasterRows.has(row)) repaint.add(row);
    if (repaint.size) {
      // Paint neighboring rows together: clearing a later row can cover ink
      // from the preceding one. Keep the Canvas painter's original ordering.
      const image = frame.rasterizeRows(repaint);
      const updates = [...this.rasterSpans(frame, repaint)];
      let packedTop = 0;
      for (const [bandTop, bandBottom] of spans) {
        for (const [updateTop, updateBottom] of updates) {
          const top = Math.max(bandTop, updateTop),
            bottom = Math.min(bandBottom, updateBottom);
          if (top >= bottom) continue;
          if (this.readbackP3) {
            const band = (this.rasterReadback ??=
              this.fallback.ownerDocument.createElement("canvas"));
            if (band.width !== frame.width) band.width = frame.width;
            if (band.height !== bottom - top) band.height = bottom - top;
            const ctx = band.getContext("2d", {
              colorSpace: "display-p3",
              willReadFrequently: true,
            })!;
            ctx.globalCompositeOperation = "copy";
            ctx.drawImage(
              image,
              0,
              top,
              frame.width,
              bottom - top,
              0,
              0,
              frame.width,
              bottom - top,
            );
            const pixels = ctx.getImageData(0, 0, frame.width, bottom - top, {
              colorSpace: "display-p3",
            });
            device.queue.writeTexture(
              { texture: this.raster, origin: [0, packedTop + top - bandTop] },
              pixels.data,
              { bytesPerRow: frame.width * 4 },
              [frame.width, bottom - top],
            );
          } else {
            device.queue.copyExternalImageToTexture(
              { source: image, origin: [0, top] },
              {
                texture: this.raster,
                origin: [0, packedTop + top - bandTop],
                premultipliedAlpha: true,
                colorSpace: this.colorSpace,
              },
              [frame.width, bottom - top],
            );
          }
          this.status.rasterUploadedBytes += frame.width * (bottom - top) * 4;
        }
        packedTop += bandBottom - bandTop;
      }
    }
    this.rasterRows = patches;
    this.rasterCursor = cursor;
    this.rasterCursorRow = frame.cursor.visible ? frame.cursor.y : -1;
    this.status.rasterRows = patches.size;
    return true;
  }

  private prunePages(count: number): void {
    const pageCount = this.pages.length;
    if (pageCount <= 1) return;
    // Every paint runs this; stop scanning once each page shows a tile.
    if (this.pageUse.length < pageCount) this.pageUse = new Uint8Array(pageCount * 2);
    const used = this.pageUse;
    used.fill(0, 0, pageCount);
    let usedCount = 0;
    for (let i = 0; i <= count && usedCount < pageCount; i++) {
      if (this.data[i * CELL_WORDS + 1] !== 0 && !used[this.pageIndices[i]]) {
        used[this.pageIndices[i]] = 1;
        usedCount++;
      }
    }
    if (usedCount === pageCount) return;
    if (!usedCount) used[0] = 1;
    const mapping = new Map<number, number>();
    const pages: GlyphAtlas[] = [],
      bindings: GPUBindGroup[] = [];
    const pool = rendererResources(this.shared!.device);
    this.pages.forEach((page, index) => {
      if (used[index]) {
        mapping.set(index, pages.length);
        pages.push(page);
        bindings.push(this.bindings[index]);
      } else pool.release(page);
    });
    for (let i = 0; i <= count; i++) this.pageIndices[i] = mapping.get(this.pageIndices[i]) ?? 0;
    this.pages = pages;
    this.bindings = bindings;
  }

  private acquirePage(frame: AcceleratedFrame): GlyphAtlas {
    const pool = rendererResources(this.shared!.device);
    const page = pool.acquire(frame.rasterKey, this.fallback.ownerDocument, this);
    if (!page) throw new AtlasBudgetExceeded();
    this.pages.push(page);
    return page;
  }

  private tile(
    cell: TerminalCell,
    text: string | undefined,
    x: number,
    frame: AcceleratedFrame,
    layer: "text" | "cursor",
  ): Tile | null {
    if (this.pages.length === 1 && !this.pages[0].full) {
      this.tilePage = 0;
      try {
        return this.pages[0].tile(cell, text, x, frame, layer, this.spendRaster) ?? null;
      } catch (error) {
        if (!(error instanceof AtlasFull)) throw error;
        if (!this.pages[0].size) throw error;
        this.pages[0].full = true;
      }
    }
    // Full pages remain readable while any pane retains them. Try the last
    // page first: adjacent cells commonly share it, even in large atlases.
    const last = Math.min(this.tilePage, this.pages.length - 1);
    for (let n = -1; n < this.pages.length; n++) {
      if (n === last) continue;
      const i = n === -1 ? last : n;
      const tile = this.pages[i].tile(cell, text, x, frame, layer, this.spendRaster, 0, true);
      if (tile !== undefined) {
        this.tilePage = i;
        return tile;
      }
    }
    let page = this.pages.find((cached) => !cached.full) ?? this.acquirePage(frame);
    this.tilePage = this.pages.indexOf(page);
    try {
      return page.tile(cell, text, x, frame, layer, this.spendRaster) ?? null;
    } catch (error) {
      if (!(error instanceof AtlasFull)) throw error;
      if (page.size === 0) throw error;
      page.full = true;
      page = this.acquirePage(frame);
      this.tilePage = this.pages.length - 1;
      return page.tile(cell, text, x, frame, layer, this.spendRaster) ?? null;
    }
  }

  private readonly onCapacity = (): void => {
    this.retryAfter = 0;
    this.requestDeferredPaint();
  };
  private readonly requestDeferredPaint = (): void => {
    if (this.warmupPending) return;
    this.warmupPending = true;
    queueMicrotask(() => {
      this.warmupPending = false;
      if (!this.destroyed && !this.suspended && this.status.state === "ready")
        this.requestRender(false);
    });
  };
  private readonly spendRaster = (): void => {
    if (
      (this.misses++ > 0 && performance.now() > this.rasterDeadline) ||
      !rendererResources(this.shared!.device).spendRaster(this.rasterBudget)
    )
      throw new RasterBudgetExceeded();
  };
  private detachAtlas(): void {
    if (this.shared) {
      const pool = rendererResources(this.shared.device);
      for (const page of this.pages) pool.release(page);
    }
    this.pages = [];
    this.bindings = [];
    this.valid = false;
    this.status.atlasBytes = 0;
  }
  private releaseRaster(): void {
    if (this.rasterReadback) this.rasterReadback.width = this.rasterReadback.height = 0;
    this.rasterReadback = undefined;
    this.raster?.destroy();
    this.raster = undefined;
    this.rasterStorage?.destroy();
    this.rasterStorage = undefined;
    this.rasterBinding = undefined;
    this.rasterHeight = 0;
    this.rasterLayout = "";
    this.rasterCount = 0;
    this.status.rasterBytes = 0;
    this.status.rasterUploadedBytes = 0;
  }
  private releaseView(): void {
    if (this.shared) rendererResources(this.shared.device).cancelWaiter(this);
    this.detachAtlas();
    if (this.shared) rendererResources(this.shared.device).releaseSurface(this);
    this.releaseRaster();
    this.rasterRows.clear();
    this.rasterFlags = new Uint8Array(0);
    this.rasterCursor = "";
    this.rasterCursorRow = -1;
    this.status.rasterRows = 0;
    this.surfaceBytes = 0;
    this.storage?.destroy();
    this.storage = undefined;
    this.uniform?.destroy();
    this.uniform = undefined;
    this.uniformValid = false;
    this.cursorSlotZeroed = false;
    this.gutter?.destroy();
    this.gutter = undefined;
    this.context?.unconfigure();
    this.context = undefined;
    if (this.canvas) {
      unregisterTerminalCanvasReplay(this.canvas);
      this.canvas.remove();
    }
    this.canvas = undefined;
    this.data = new Uint32Array(0);
    this.pageIndices = new Uint32Array(0);
    this.packer?.free();
    this.packer = undefined;
    this.packedSource = undefined;
    this.geometry = "";
    this.source = null;
    this.lastView = undefined;
  }
  private release(): void {
    this.releaseView();
    if (this.shared) {
      rendererResources(this.shared.device).removePane(this);
      this.shared.listeners.delete(this.onLoss);
      releaseRendererDevice(this.shared);
      this.shared = undefined;
    }
  }

  dispose(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.atlasRetryTimer !== undefined) clearTimeout(this.atlasRetryTimer);
    if (this.recoveryTimer !== undefined) clearTimeout(this.recoveryTimer);
    if (this.suspendTimer !== undefined) clearTimeout(this.suspendTimer);
    this.observer.disconnect();
    unobserveResize(this.fallback.ownerDocument, this.fallback, this.presentationSync);
    if (this.presentationParent)
      unobserveResize(this.fallback.ownerDocument, this.presentationParent, this.presentationSync);
    this.presentationParent = null;
    this.hide();
    this.release();
    this.context?.unconfigure();
    if (this.canvas) {
      unregisterTerminalCanvasReplay(this.canvas);
      this.canvas.remove();
    }
    this.canvas = undefined;
    this.source = null;
    this.data = new Uint32Array(0);
    this.status.state = "disposed";
  }
}
class RasterBudgetExceeded extends Error {}

class AtlasBudgetExceeded extends Error {}
