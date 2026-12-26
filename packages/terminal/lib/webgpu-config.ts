/**
 * Public WebGPU configuration, status types, and canvas-readability helper.
 *
 * Kept free of `@webgpu/types` references so published `.d.ts` declarations never
 * require downstream consumers to install WebGPU ambient types.
 */

const ATLAS_BYTES = 1024 * 1024 * 4;

/**
 * Memory budgets of the WebGPU renderer that all panes in a document share. Set them with
 * `configureWebGPUResources()` before the first terminal opens.
 */
export interface WebGPUResourceLimits {
  /** Shared GPU atlas bytes; CPU staging backing is additional. */
  atlasBytes: number;
  /** Retained buffers, gutter textures and an estimate of two images per surface. */
  surfaceBytes: number;
}

/**
 * Snapshot of the WebGPU renderer, from `getGPUStatus()`. `active` is `"webgpu"` only after a frame
 * was presented through WebGPU.
 */
export interface WebGPURendererStatus {
  /**
   * `ready` once the device is acquired; `unavailable` when there is no adapter or pipeline; `lost`
   * until the device is recovered.
   */
  state: "initializing" | "ready" | "unavailable" | "lost" | "disposed";
  /** The renderer that presented the last frame. */
  active: "canvas" | "webgpu";
  /** Why WebGPU is not in use, or `null`. */
  reason: string | null;
  /** GPU bytes of the glyph atlas pages this renderer uses. */
  atlasBytes: number;
  /** Glyphs cached in the atlas pages. */
  cachedCells: number;
  /** Frames presented through WebGPU. */
  frames: number;
  /** Terminal rows uploaded to the GPU. */
  uploadedRows: number;
  /** Current composition path; raster rows still present through WebGPU. */
  rasterRows: number;
  /** GPU bytes of the raster texture that holds raster rows. */
  rasterBytes: number;
  /** Bytes uploaded to the raster texture since it was created. */
  rasterUploadedBytes: number;
  /** GPU bytes of the atlas pages shared by all panes of the document. */
  sharedAtlasBytes?: number;
  /** Atlas pages shared by all panes of the document. */
  sharedAtlasPages?: number;
  /** Bytes of retained surfaces shared by all panes of the document. */
  sharedSurfaceBytes?: number;
  /** Panes of the document that hold a surface. */
  activeSurfaces?: number;
}

let limits: WebGPUResourceLimits = {
  atlasBytes: 32 * 1024 * 1024,
  surfaceBytes: 128 * 1024 * 1024,
};

let hasActivePoolsCheck: (() => boolean) | undefined;

/** @internal */
export function registerWebGPUPoolStateCheck(check: () => boolean): void {
  hasActivePoolsCheck = check;
}

/** @internal */
export function getWebGPUResourceLimits(): Readonly<WebGPUResourceLimits> {
  return limits;
}

/** Configure before opening WebGPU terminals, or after disposing all of them.
 * Changing a live budget cannot safely evict resources referenced by panes. */
export function configureWebGPUResources(options: Partial<WebGPUResourceLimits>): void {
  if (hasActivePoolsCheck?.()) {
    throw new Error("Configure WebGPU resources before opening terminals");
  }
  const next = { ...limits, ...options };
  if (
    !Number.isSafeInteger(next.atlasBytes) ||
    next.atlasBytes < ATLAS_BYTES ||
    !Number.isSafeInteger(next.surfaceBytes) ||
    next.surfaceBytes < 1
  ) {
    throw new RangeError("Invalid WebGPU resource budget");
  }
  limits = next;
}

const canvasReplays = new WeakMap<HTMLCanvasElement, () => void>();

/** @internal */
export function registerTerminalCanvasReplay(canvas: HTMLCanvasElement, replay: () => void): void {
  canvasReplays.set(canvas, replay);
}

/** @internal */
export function unregisterTerminalCanvasReplay(canvas: HTMLCanvasElement): void {
  canvasReplays.delete(canvas);
}

/**
 * Make a terminal canvas readable (drawImage, toDataURL) in the current task.
 * A WebGPU presentation texture expires once presented, so a later read sees an
 * empty image; this redraws the retained projection first. Other canvases are
 * readable as they are.
 */
export function prepareTerminalCanvasRead(canvas: HTMLCanvasElement): void {
  canvasReplays.get(canvas)?.();
}
