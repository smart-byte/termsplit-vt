import { CanvasRenderer, type RendererOptions } from "./renderer";
import { WebGPUCells } from "./renderers/webgpu-cells";
import type { WebGPURendererStatus } from "./webgpu-config";

/** Drop-in renderer with asynchronous WebGPU activation and a Canvas fallback.
 * Layout, glyph rasterization, cursor timers and damage acknowledgement are
 * shared with CanvasRenderer. No VT or transport logic lives in this backend. */
export class WebGPURenderer extends CanvasRenderer {
  /**
   * Resolves to `true` when the WebGPU device is ready, and to `false` when the Canvas 2D fallback
   * is used. Drawing does not wait for it.
   */
  readonly ready: Promise<boolean>;
  private readonly gpu: WebGPUCells;

  /** Creates a WebGPU renderer on `canvas`; `ready` tells whether the GPU path is active. */
  constructor(canvas: HTMLCanvasElement, options: RendererOptions = {}) {
    super(canvas, options);
    this.gpu = new WebGPUCells(canvas, (force) => this.invalidateFrame(force), options.colorSpace);
    this.accelerator = this.gpu;
    this.ready = this.gpu.ready;
  }

  /** Current state of the WebGPU path. `active` shows which renderer drew the last frame. */
  getGPUStatus(): WebGPURendererStatus {
    return this.gpu.getStatus();
  }

  /** The current pixel surface. getCanvas() remains the stable input surface. */
  getPresentationCanvas(): HTMLCanvasElement {
    return this.gpu.getPresentationCanvas();
  }
}
export type { WebGPURendererStatus } from "./webgpu-config";
