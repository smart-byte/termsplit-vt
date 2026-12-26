/** A shared paint budget. State updates must be applied before requesting paint. */
export interface RenderCoordinatorOptions {
  /** Soft CPU budget per animation frame. One paint cannot be interrupted. Default: 1 ms. */
  frameBudgetMs?: number;
}

/** Optional frame lifecycle hook invoked around each coordinated paint batch. */
interface RenderBatchHook {
  begin(): void;
  end(): void;
}

const batchHooks = new Set<RenderBatchHook>();

/**
 * Register a hook invoked before and after each RenderCoordinator flush.
 * Returns an unsubscribe function.
 */
export function registerRenderBatchHook(hook: RenderBatchHook): () => void {
  batchHooks.add(hook);
  return () => {
    batchHooks.delete(hook);
  };
}

interface PaintRequest {
  callback: FrameRequestCallback;
  isFocused: () => boolean;
  requestedAt: number;
}

/**
 * Coordinates terminal paints without owning terminal state or GPU resources.
 * One focused request goes first; remaining requests keep FIFO order. At least
 * one other request runs even if the focused paint exhausts the soft budget.
 * Requeued animations go behind waiting panes, so output cannot starve them.
 */
export class RenderCoordinator {
  /** The soft CPU budget per animation frame, in milliseconds. */
  readonly frameBudgetMs: number;
  private requests = new Map<number, PaintRequest>();
  private nextId = 1;
  private animationFrameId?: number;
  private flushing = false;
  private frames = 0;
  private paints = 0;
  private deferredPaints = 0;
  private maxBatchMs = 0;
  private maxWaitMs = 0;

  /** Throws a RangeError when `frameBudgetMs` is not a finite number above zero. */
  constructor(options: RenderCoordinatorOptions = {}) {
    const budget = options.frameBudgetMs ?? 1;
    if (!Number.isFinite(budget) || budget <= 0) {
      throw new RangeError("frameBudgetMs must be finite and greater than zero");
    }
    this.frameBudgetMs = budget;
  }

  /**
   * Schedules `callback` in the shared frame. Returns an id for `cancel`. `isFocused` tells whether
   * the pane that asks is focused; focused panes are painted first.
   */
  request(callback: FrameRequestCallback, isFocused: () => boolean = () => false): number {
    const id = this.nextId++;
    this.requests.set(id, { callback, isFocused, requestedAt: performance.now() });
    this.schedule();
    return id;
  }

  /** Drops a request that has not run yet. */
  cancel(id: number): void {
    this.requests.delete(id);
    if (this.requests.size === 0 && this.animationFrameId !== undefined) {
      cancelAnimationFrame(this.animationFrameId);
      this.animationFrameId = undefined;
    }
  }

  /** Counters since creation: paints, frames, deferred paints and the longest batch and wait. */
  getDiagnostics() {
    return {
      pendingPaints: this.requests.size,
      frames: this.frames,
      paints: this.paints,
      // Counts a waiting paint once for each frame in which it was deferred.
      deferredPaints: this.deferredPaints,
      maxBatchMs: this.maxBatchMs,
      maxWaitMs: this.maxWaitMs,
      frameBudgetMs: this.frameBudgetMs,
    };
  }

  private schedule(): void {
    if (!this.flushing && this.animationFrameId === undefined && this.requests.size > 0) {
      this.animationFrameId = requestAnimationFrame(this.flush);
    }
  }

  private flush = (timestamp: number): void => {
    this.animationFrameId = undefined;
    this.flushing = true;
    const started = performance.now();
    // Snapshot membership: callbacks queued by a paint belong to the next RAF.
    const batch = [...this.requests];
    let painted = 0;
    this.frames++;
    try {
      for (const hook of batchHooks) {
        try {
          hook.begin();
        } catch (error) {
          this.reportError(error);
        }
      }
      const focused = batch.findIndex(([, request]) => {
        try {
          return request.isFocused();
        } catch (error) {
          this.reportError(error);
          return false;
        }
      });
      if (focused > 0) batch.unshift(...batch.splice(focused, 1));
      const minimum = focused >= 0 ? 2 : 1;
      for (const [id, request] of batch) {
        if (!this.requests.has(id)) continue; // cancelled by another pane's paint
        if (painted >= minimum && performance.now() - started >= this.frameBudgetMs) break;
        this.requests.delete(id);
        this.maxWaitMs = Math.max(this.maxWaitMs, performance.now() - request.requestedAt);
        painted++;
        this.paints++;
        try {
          request.callback(timestamp);
        } catch (error) {
          // Match independent RAF error reporting without stranding other panes.
          this.reportError(error);
        }
      }
    } finally {
      for (const hook of batchHooks) {
        try {
          hook.end();
        } catch (error) {
          this.reportError(error);
        }
      }
      this.deferredPaints += batch.filter(([id]) => this.requests.has(id)).length;
      this.maxBatchMs = Math.max(this.maxBatchMs, performance.now() - started);
      this.flushing = false;
      this.schedule();
    }
  };

  private reportError(error: unknown): void {
    setTimeout(() => {
      throw error;
    }, 0);
  }
}

let shared: RenderCoordinator | undefined;

/** One default coordinator per JS realm, allocated lazily without starting a loop. */
export function getSharedRenderCoordinator(): RenderCoordinator {
  return (shared ??= new RenderCoordinator());
}
