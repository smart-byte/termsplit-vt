/**
 * Auto-resizes the terminal to fit its container. xterm.js FitAddon-compatible.
 *
 * ```typescript
 * const fitAddon = new FitAddon();
 * term.loadAddon(fitAddon);
 * fitAddon.fit();           // manual fit
 * fitAddon.observeResize(); // auto-fit on container resize
 * ```
 */

import { SCROLLBAR_GUTTER } from "../renderer";
import { clampGridDimensions } from "../runtime-validation";
import type { ITerminalAddon, ITerminalCore } from "../interfaces";

const MINIMUM_COLS = 2;
const MINIMUM_ROWS = 1;
const RESIZE_DEBOUNCE_MS = 100;

/** Columns and rows that fit the container, as returned by `FitAddon.proposeDimensions()`. */
export interface ITerminalDimensions {
  /** Columns that fit. */
  cols: number;
  /** Rows that fit. */
  rows: number;
}

/**
 * Resizes a terminal to fill its container. Load it with `loadAddon`; `fit()` resizes once and
 * `observeResize()` resizes on every container change.
 */
export class FitAddon implements ITerminalAddon {
  private _terminal?: ITerminalCore;
  private _resizeObserver?: ResizeObserver;
  private _resizeDebounceTimer?: ReturnType<typeof setTimeout>;
  private _isResizing: boolean = false;

  /** Called by `loadAddon` with the terminal. */
  public activate(terminal: ITerminalCore): void {
    this._terminal = terminal;
  }

  /** Stops observing the container. */
  public dispose(): void {
    if (this._resizeObserver) {
      this._resizeObserver.disconnect();
      this._resizeObserver = undefined;
    }

    if (this._resizeDebounceTimer) {
      clearTimeout(this._resizeDebounceTimer);
      this._resizeDebounceTimer = undefined;
    }

    this._terminal = undefined;
  }

  /** Resize the terminal to its container. No-op if dimensions are unavailable. */
  public fit(): void {
    if (this._isResizing) {
      return;
    }

    const dims = this.proposeDimensions();
    if (!dims || !this._terminal) {
      return;
    }

    const terminal = this._terminal as any;
    // Terminal.resize owns deduplication. A prior fit may only have recorded
    // a proposal under remote authority; it must still apply after this view
    // gains control. Even a fit matching the grid must refresh that proposal.
    this._isResizing = true;

    try {
      if (terminal.resize && typeof terminal.resize === "function") {
        terminal.resize(dims.cols, dims.rows);
      }
    } finally {
      this._isResizing = false;
    }
  }

  /**
   * Propose dimensions from the container's content box, the element padding,
   * and the renderer's cell metrics. Undefined if they can't be computed.
   */
  public proposeDimensions(): ITerminalDimensions | undefined {
    if (!this._terminal?.element) {
      return undefined;
    }

    const terminal = this._terminal as any;
    const renderer = terminal.renderer;

    if (!renderer || typeof renderer.getMetrics !== "function") {
      return undefined;
    }

    const metrics = renderer.getMetrics();
    if (!metrics || metrics.width === 0 || metrics.height === 0) {
      return undefined;
    }

    const terminalElement = this._terminal.element;

    if (typeof terminalElement.clientWidth === "undefined") {
      return undefined;
    }

    const elementStyle = window.getComputedStyle(terminalElement);

    const paddingTop = Number.parseInt(elementStyle.getPropertyValue("padding-top")) || 0;
    const paddingBottom = Number.parseInt(elementStyle.getPropertyValue("padding-bottom")) || 0;
    const paddingLeft = Number.parseInt(elementStyle.getPropertyValue("padding-left")) || 0;
    const paddingRight = Number.parseInt(elementStyle.getPropertyValue("padding-right")) || 0;

    // clientWidth/Height is the inside box and stays stable as content grows
    // (unlike scrollWidth); padding is included, so subtract it below.
    const containerWidth = terminalElement.clientWidth;
    const containerHeight = terminalElement.clientHeight;

    if (containerWidth === 0 || containerHeight === 0) {
      return undefined;
    }

    // Reserve the scrollbar gutter the renderer adds to the canvas, so the grid
    // (cols * cellWidth + gutter) still fits inside the container.
    const availableWidth = containerWidth - paddingLeft - paddingRight - SCROLLBAR_GUTTER;
    const availableHeight = containerHeight - paddingTop - paddingBottom;

    const rawCols = Math.max(MINIMUM_COLS, Math.floor(availableWidth / metrics.width));
    const rawRows = Math.max(MINIMUM_ROWS, Math.floor(availableHeight / metrics.height));
    const { cols, rows } = clampGridDimensions(rawCols, rawRows);

    return { cols, rows };
  }

  /**
   * Auto-fit on container resize via a debounced ResizeObserver. Stops on
   * dispose().
   */
  public observeResize(): void {
    if (!this._terminal?.element) {
      return;
    }

    if (this._resizeObserver) {
      return;
    }

    this._resizeObserver = new ResizeObserver((entries) => {
      if (this._isResizing) {
        return;
      }

      const entry = entries[0];
      if (!entry) return;

      if (this._resizeDebounceTimer) {
        clearTimeout(this._resizeDebounceTimer);
      }

      this._resizeDebounceTimer = setTimeout(() => {
        this.fit();
      }, RESIZE_DEBOUNCE_MS);
    });

    // Observe the container, not our canvas: we want size events when the
    // CONTAINER changes, not when our own render resizes the canvas.
    this._resizeObserver.observe(this._terminal.element);
  }
}
