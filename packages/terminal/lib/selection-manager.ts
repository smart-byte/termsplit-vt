import { EventEmitter } from "./event-emitter";
import type { IEvent } from "./interfaces";
import type { TerminalRenderer } from "./renderer";
import type { IStateSource } from "./state-source";
import type { Terminal } from "./terminal";
import { leadingColumn, type TerminalCell } from "./types";
import type { BufferPoint } from "./vt-engine";

/**
 * The part of a selection that shows, in rows of the view. Row -1 is the one above the first whole row,
 * of which a part shows while the view is between two rows.
 */
export interface SelectionCoordinates {
  /** Column of the first selected cell. */
  startCol: number;
  /** Row of the first selected cell. */
  startRow: number;
  /** Column of the last selected cell. */
  endCol: number;
  /** Row of the last selected cell. */
  endRow: number;
  /** Block/column selection (Alt+drag): the range is a rectangle, not a flow. */
  rectangular: boolean;
}

/** The buffer that rows are counted in, and the number of its oldest row, which eviction raises. */
interface RowBase {
  origin: number | undefined;
  epoch: number | undefined;
  cols: number;
  alternate: boolean;
}

/**
 * Owns the text selection of a terminal: mouse and keyboard selection, copying, and the
 * `onSelectionChange` event.
 */
export class SelectionManager {
  private terminal: Terminal;
  private renderer: TerminalRenderer;
  // Renderer-facing read state. In frame mode this is the FrameStateSource
  // (the WASM terminal is blank there), so selection/copy must read from here —
  // never from the WASM terminal directly.
  private state: IStateSource;
  private textarea: HTMLTextAreaElement;
  private document: Document;
  private readonly onRequestRender: () => void;
  /** Notified after every programmatic write to the shared hidden textarea.
   * Assignments to `.value` fire no input event, so the InputHandler's
   * soft-keyboard mirror of the textarea must be resynced explicitly. */
  private readonly onTextareaWrite?: () => void;

  // Selection state - coordinates are in ABSOLUTE buffer space (viewportY + viewportRow)
  // This ensures selection persists correctly when scrolling
  private selectionStart: { col: number; absoluteRow: number } | null = null;
  private selectionEnd: { col: number; absoluteRow: number } | null = null;
  /** What the rows of the selection count from, as of the last `followText()`. */
  private rowBase?: RowBase;
  private isSelecting: boolean = false;
  // Block/column selection: set from Alt at drag start (iTerm2/xterm convention).
  private rectangular: boolean = false;
  private mouseDownTarget: EventTarget | null = null;
  /** Whether the terminal had the focus when the button went down. */
  private hadFocus = false;
  /** Whether the press only says where, so far: the start of no drag, double click or shortcut. */
  private plainPress = false;

  // A Set prevents mousemove from clobbering the rows marked by `clearSelection()`.
  private dirtySelectionRows: Set<number> = new Set();

  private selectionChangedEmitter = new EventEmitter<void>();

  private readonly canvasListeners = new AbortController();
  private boundMouseUpHandler: ((e: MouseEvent) => void) | null = null;
  private boundContextMenuHandler: ((e: MouseEvent) => void) | null = null;
  private boundClickHandler: ((e: MouseEvent) => void) | null = null;
  private boundDocumentMouseMoveHandler: ((e: MouseEvent) => void) | null = null;
  private boundDocumentMouseDownHandler: ((e: MouseEvent) => void) | null = null;
  private boundCopyHandler: ((e: ClipboardEvent) => void) | null = null;
  private contextMenuResetTimer: number | undefined;
  /** Textarea content/caret saved while the context menu borrows the textarea
   * for its Copy item; restored by resetContextMenuTextarea so buffered
   * soft-keyboard text survives a right-click. */
  private contextMenuSavedTextarea: {
    value: string;
    selectionStart: number;
    selectionEnd: number;
  } | null = null;

  private autoScrollInterval: ReturnType<typeof setInterval> | null = null;
  private autoScrollDirection: number = 0; // -1 = up, 0 = none, 1 = down
  private static readonly AUTO_SCROLL_EDGE_SIZE = 30; // pixels from edge to trigger scroll

  /**
   * How many lines are scrolled into history.
   */
  private getViewportY(): number {
    return Math.max(0, Math.floor(this.rawViewportY()));
  }

  private rawViewportY(): number {
    return typeof (this.terminal as any).getViewportY === "function"
      ? (this.terminal as any).getViewportY()
      : (this.terminal as any).viewportY || 0;
  }

  /**
   * Absolute row indexes the combined buffer: scrollback (0 to len-1), then the screen
   * (len to len+rows-1).
   */
  private viewportRowToAbsolute(viewportRow: number): number {
    const scrollbackLength = this.getAddressableScrollbackLength();
    const viewportY = this.getViewportY();
    // The painted strip can still show rows that were cleared since.
    return Math.max(0, scrollbackLength + viewportRow - viewportY);
  }

  /**
   * The result may fall outside the visible range.
   */
  private absoluteRowToViewport(absoluteRow: number): number {
    const scrollbackLength = this.getAddressableScrollbackLength();
    const viewportY = this.getViewportY();
    return absoluteRow - scrollbackLength + viewportY;
  }

  private getAddressableScrollbackLength(): number {
    return this.state.isAlternateScreen() ? 0 : this.state.getScrollbackLength();
  }

  private readRowBase(): RowBase {
    const identity = this.state.getScrollbackIdentity?.();
    return {
      origin: identity?.origin ?? this.terminal.wasmTerm?.getFirstRow(),
      epoch: identity?.epoch,
      cols: this.state.getDimensions().cols,
      alternate: this.state.isAlternateScreen(),
    };
  }

  /**
   * Moves the selection with its text when the history drops its oldest rows, and shortens it to the
   * rows that are left. It is cleared when no row is left, and when the rows have been numbered
   * anew: by another width, another screen or another history.
   */
  followText(): void {
    const last = this.rowBase;
    const base = this.readRowBase();
    this.rowBase = base;
    if (!last || !this.selectionStart) return;

    const dropped = (base.origin ?? 0) - (last.origin ?? 0);
    if (
      base.cols !== last.cols ||
      base.alternate !== last.alternate ||
      base.epoch !== last.epoch ||
      dropped < 0
    ) {
      this.clearSelection();
      return;
    }
    if (dropped === 0) return;

    const move = (point: { col: number; absoluteRow: number }) => {
      const absoluteRow = point.absoluteRow - dropped;
      if (absoluteRow >= 0) return { col: point.col, absoluteRow };
      return { col: this.rectangular ? point.col : 0, absoluteRow: 0 };
    };
    const { selectionStart, selectionEnd } = this;
    const { absoluteRow: row } = selectionStart;
    const endRow = selectionEnd?.absoluteRow ?? row;
    if (Math.max(row, endRow) < dropped) {
      this.clearSelection();
      return;
    }
    this.markCurrentSelectionDirty();
    this.selectionStart = move(selectionStart);
    this.selectionEnd = selectionEnd && move(selectionEnd);
    if (Math.min(row, endRow) < dropped) this.selectionChangedEmitter.fire();
  }

  /**
   * Resizes with `resize`, which moves the cells that it gets with their text, and the selection with them.
   * Returns what tells the listeners, for when the rest of the terminal has its new size.
   */
  resizeWith(resize: (ends: BufferPoint[]) => void): () => void {
    this.followText();
    const first = this.rowBase?.origin ?? 0;
    const ends = [this.selectionStart, this.selectionEnd]
      .filter((end) => end !== null)
      .map((end) => ({ row: first + end.absoluteRow, column: end.col }));
    resize(ends);
    if (ends.length === 0) return () => {};

    this.rowBase = this.readRowBase();
    const origin = this.rowBase.origin ?? 0;
    if (ends.every((end) => end.row < origin)) return () => this.clearSelection();
    const [start, end] = ends.map(({ row, column }) =>
      row >= origin
        ? { col: column, absoluteRow: row - origin }
        : { col: this.rectangular ? column : 0, absoluteRow: 0 },
    );
    this.selectionStart = start;
    this.selectionEnd = end ?? null;
    return () => {
      if (ends.some((end) => end.row < origin)) this.selectionChangedEmitter.fire();
    };
  }

  /** Ends the drag at `end`. A drag that is back on its first cell selects nothing. */
  private dragTo(end: { col: number; absoluteRow: number }): void {
    const start = this.selectionStart;
    if (!start) return;
    const moved = start.col !== end.col || start.absoluteRow !== end.absoluteRow;
    if (moved) this.plainPress = false;
    this.selectionEnd = moved ? end : null;
  }

  /** Rows of the buffer that the selection addresses: scrollback, then the screen. */
  private getAddressableRowCount(): number {
    return this.getAddressableScrollbackLength() + this.state.getDimensions().rows;
  }
  private static readonly AUTO_SCROLL_SPEED = 3; // lines per interval
  private static readonly AUTO_SCROLL_INTERVAL = 50; // ms between scroll steps

  /** Attaches the selection to the canvas and the hidden textarea of `terminal`. */
  constructor(
    terminal: Terminal,
    renderer: TerminalRenderer,
    state: IStateSource,
    textarea: HTMLTextAreaElement,
    onRequestRender: () => void,
    onTextareaWrite?: () => void,
    /** Gets the cell of a plain click, with its row counted from the oldest. */
    private readonly onPlainClick?: (cell: { col: number; absoluteRow: number }) => void,
  ) {
    this.terminal = terminal;
    this.renderer = renderer;
    this.state = state;
    this.textarea = textarea;
    this.document = textarea.ownerDocument;
    this.onRequestRender = onRequestRender;
    this.onTextareaWrite = onTextareaWrite;

    this.attachEventListeners();
  }

  /** Copies the selected text to the clipboard. Does nothing without a selection. */
  copySelection(): void {
    const text = this.getSelection();
    if (text) void this.copyToClipboard(text);
  }

  /** The selected text, rows joined by line feeds. Empty without a selection. */
  getSelection(): string {
    this.followText();
    if (!this.selectionStart || !this.selectionEnd) return "";
    if (this.rectangular) return this.getRectangularSelection();

    // Absolute row coordinates, not clamped to viewport
    let { col: startCol, absoluteRow: startAbsRow } = this.selectionStart;
    let { col: endCol, absoluteRow: endAbsRow } = this.selectionEnd;

    if (startAbsRow > endAbsRow || (startAbsRow === endAbsRow && startCol > endCol)) {
      [startCol, endCol] = [endCol, startCol];
      [startAbsRow, endAbsRow] = [endAbsRow, startAbsRow];
    }

    startCol = this.leadingHalf(startCol, startAbsRow);
    const scrollbackLength = this.getAddressableScrollbackLength();
    let text = "";
    // The logical line so far: its soft-wrapped rows joined.
    let lineText = "";

    for (let absRow = startAbsRow; absRow <= endAbsRow; absRow++) {
      // Absolute row < scrollbackLength is in scrollback; >= is in the screen buffer.
      let line: TerminalCell[] | null = null;

      if (absRow < scrollbackLength) {
        line = this.state.getScrollbackLine(absRow);
      } else {
        const screenRow = absRow - scrollbackLength;
        line = this.state.getLine(screenRow);
      }

      if (!line) continue;

      let contentEnd = lineText.length;

      const colStart = absRow === startAbsRow ? startCol : 0;
      const colEnd = absRow === endAbsRow ? endCol : line.length - 1;

      for (let col = colStart; col <= colEnd; col++) {
        const cell = line[col];
        if (cell?.width === 0) continue;
        if (cell && cell.codepoint !== 0) {
          let char: string;
          if (cell.grapheme_len > 0) {
            if (absRow < scrollbackLength) {
              char = this.state.getScrollbackGraphemeString(absRow, col);
            } else {
              const screenRow = absRow - scrollbackLength;
              char = this.state.getGraphemeString(screenRow, col);
            }
          } else {
            char = String.fromCodePoint(cell.codepoint);
          }
          lineText += char;
          contentEnd = lineText.length;
        } else {
          lineText += " ";
        }
      }

      // Join soft-wrapped logical lines: libghostty stores the wrap bit on the
      // CONTINUATION row, so the separator before the next physical row is
      // omitted when that next row is flagged wrapped. Scrollback and active
      // screen carry wrap independently.
      if (absRow < endAbsRow) {
        const nextRow = absRow + 1;
        const nextWrapped =
          nextRow < scrollbackLength
            ? this.state.isScrollbackRowWrapped(nextRow)
            : this.state.isRowWrapped(nextRow - scrollbackLength);
        if (nextWrapped) {
          // Spaces that were written belong to the line; cells that were never written don't.
          lineText = lineText.slice(0, contentEnd);
        } else {
          text += lineText.trimEnd() + "\n";
          lineText = "";
        }
      }
    }

    return text + lineText.trimEnd();
  }

  /**
   * Block/column selection text: every row sliced to the same [left,right]
   * column band, joined with newlines (wraps are never merged in a box).
   */
  private getRectangularSelection(): string {
    if (!this.selectionStart || !this.selectionEnd) return "";
    const top = Math.min(this.selectionStart.absoluteRow, this.selectionEnd.absoluteRow);
    const bottom = Math.max(this.selectionStart.absoluteRow, this.selectionEnd.absoluteRow);
    const left = Math.min(this.selectionStart.col, this.selectionEnd.col);
    const right = Math.max(this.selectionStart.col, this.selectionEnd.col);
    const scrollbackLength = this.getAddressableScrollbackLength();
    const lines: string[] = [];

    for (let absRow = top; absRow <= bottom; absRow++) {
      const line =
        absRow < scrollbackLength
          ? this.state.getScrollbackLine(absRow)
          : this.state.getLine(absRow - scrollbackLength);
      if (!line) {
        lines.push("");
        continue;
      }

      let lineText = "";
      for (let col = left; col <= right; col++) {
        const cell = line[col];
        if (cell?.width === 0) continue;
        if (cell && cell.codepoint !== 0) {
          const char =
            cell.grapheme_len > 0
              ? absRow < scrollbackLength
                ? this.state.getScrollbackGraphemeString(absRow, col)
                : this.state.getGraphemeString(absRow - scrollbackLength, col)
              : String.fromCodePoint(cell.codepoint);
          lineText += char;
        } else {
          lineText += " ";
        }
      }
      lines.push(lineText);
    }

    return lines.join("\n");
  }

  /** True while a non-empty selection exists. */
  hasSelection(): boolean {
    this.followText();
    return !!this.selectionStart && !!this.selectionEnd;
  }

  clearSelection(): void {
    const hadSelection = this.hasSelection();
    const hadSelectionState = !!this.selectionStart || !!this.selectionEnd || this.isSelecting;
    if (!hadSelectionState) return;

    if (hadSelection) this.markCurrentSelectionDirty();

    this.selectionStart = null;
    this.selectionEnd = null;
    this.isSelecting = false;
    this.rectangular = false;
    this.stopAutoScroll();

    // Force redraw of previously selected lines to clear the overlay.
    if (hadSelection) {
      this.requestRender();
      this.selectionChangedEmitter.fire();
    }
  }

  /** Selects the whole buffer. */
  selectAll(): void {
    this.selectLines(0, Infinity);
  }

  /**
   * xterm.js-compatible API: select `length` cells starting at (column, row), where row is a
   * buffer row.
   */
  select(column: number, row: number, length: number): void {
    this.followText();
    const dims = this.state.getDimensions();
    if (dims.cols <= 0 || dims.rows <= 0 || !(length > 0)) {
      this.clearSelection();
      return;
    }
    const lastRow = this.getAddressableRowCount() - 1;
    row = Math.max(0, Math.min(row, lastRow));
    column = Math.max(0, Math.min(column, dims.cols - 1));

    const end = Math.min(column + length, (lastRow - row + 1) * dims.cols) - 1;
    const endRow = row + Math.floor(end / dims.cols);
    const endCol = end % dims.cols;

    this.markCurrentSelectionDirty();
    this.rectangular = false;
    this.selectionStart = { col: column, absoluteRow: row };
    this.selectionEnd = { col: endCol, absoluteRow: endRow };
    this.requestRender();
    this.selectionChangedEmitter.fire();
  }

  /**
   * xterm.js-compatible API: select entire buffer rows from `start` to `end`.
   */
  selectLines(start: number, end: number): void {
    this.followText();
    const dims = this.state.getDimensions();
    if (dims.cols <= 0 || dims.rows <= 0) {
      this.clearSelection();
      return;
    }
    const lastRow = this.getAddressableRowCount() - 1;

    start = Math.max(0, Math.min(start, lastRow));
    end = Math.max(0, Math.min(end, lastRow));

    if (start > end) {
      [start, end] = [end, start];
    }

    this.markCurrentSelectionDirty();
    this.rectangular = false;
    this.selectionStart = { col: 0, absoluteRow: start };
    this.selectionEnd = { col: dims.cols - 1, absoluteRow: end };
    this.requestRender();
    this.selectionChangedEmitter.fire();
  }

  /**
   * xterm.js-compatible API: the selection as a range of buffer rows, from its first cell to its
   * last. Rows above or below the view are included.
   */
  getSelectionPosition():
    | { start: { x: number; y: number }; end: { x: number; y: number } }
    | undefined {
    this.followText();
    if (!this.selectionStart || !this.selectionEnd) return undefined;
    const { selectionStart: a, selectionEnd: b } = this;
    const forward =
      a.absoluteRow < b.absoluteRow || (a.absoluteRow === b.absoluteRow && a.col <= b.col);
    const [first, last] = forward ? [a, b] : [b, a];

    return {
      start: { x: this.leadingHalf(first.col, first.absoluteRow), y: first.absoluteRow },
      end: { x: last.col, y: last.absoluteRow },
    };
  }

  /**
   * xterm.js-compatible API: deselect all text.
   */
  deselect(): void {
    this.clearSelection();
  }

  /** Focuses the hidden textarea, which receives keyboard input. */
  focus(): void {
    this.textarea.focus({ preventScroll: true });
  }

  /** The part of the selection that shows, or null without one. */
  getSelectionCoords(): SelectionCoordinates | null {
    this.followText();
    return this.normalizeSelection();
  }

  /**
   * Rows that need a redraw to clear their old highlight.
   */
  getDirtySelectionRows(): Set<number> {
    return this.dirtySelectionRows;
  }

  /**
   * Call after redrawing; clears the tracked dirty rows.
   */
  clearDirtySelectionRows(): void {
    this.dirtySelectionRows.clear();
  }

  /** Fires when the selection changes. */
  get onSelectionChange(): IEvent<void> {
    return this.selectionChangedEmitter.event;
  }

  /** Removes the listeners that the selection added to the canvas and the document. */
  dispose(): void {
    this.selectionChangedEmitter.dispose();

    this.stopAutoScroll();
    this.resetContextMenuTextarea();

    if (this.boundMouseUpHandler) {
      this.document.removeEventListener("mouseup", this.boundMouseUpHandler);
      this.boundMouseUpHandler = null;
    }

    if (this.boundDocumentMouseMoveHandler) {
      this.document.removeEventListener("mousemove", this.boundDocumentMouseMoveHandler);
      this.boundDocumentMouseMoveHandler = null;
    }

    if (this.boundDocumentMouseDownHandler) {
      this.document.removeEventListener("mousedown", this.boundDocumentMouseDownHandler, true);
      this.boundDocumentMouseDownHandler = null;
    }

    if (this.boundContextMenuHandler) {
      const canvas = this.renderer.getCanvas();
      canvas.removeEventListener("contextmenu", this.boundContextMenuHandler);
      this.boundContextMenuHandler = null;
    }

    if (this.boundClickHandler) {
      this.document.removeEventListener("click", this.boundClickHandler);
      this.boundClickHandler = null;
    }

    if (this.boundCopyHandler) {
      this.textarea.removeEventListener("copy", this.boundCopyHandler);
      this.boundCopyHandler = null;
    }

    this.canvasListeners.abort();
  }

  private attachEventListeners(): void {
    const canvas = this.renderer.getCanvas();
    const { signal } = this.canvasListeners;
    const listen = (
      type: "mousedown" | "mousemove" | "mouseleave" | "mouseenter" | "dblclick",
      listener: (e: MouseEvent) => void,
    ) => canvas.addEventListener(type, listener, { signal });

    listen("mousedown", (e: MouseEvent) => {
      if (e.button === 0) {
        // The hidden textarea is the terminal's sole keyboard/clipboard target.
        this.textarea.focus({ preventScroll: true });

        const cell = this.pixelToCell(e.offsetX, e.offsetY);
        const absoluteRow = this.viewportRowToAbsolute(cell.row);

        const hadSelection = this.hasSelection();
        if (hadSelection) {
          this.clearSelection();
        }

        this.selectionStart = { col: cell.col, absoluteRow };
        this.selectionEnd = null;
        this.isSelecting = true;
        this.rectangular = e.altKey;
        const modified = e.shiftKey || e.altKey || e.ctrlKey || e.metaKey;
        this.plainPress = this.hadFocus && !hadSelection && !modified && e.detail < 2;
      }
    });

    listen("mousemove", (e: MouseEvent) => {
      if (this.isSelecting) {
        this.markCurrentSelectionDirty();

        const cell = this.pixelToCell(e.offsetX, e.offsetY);
        const absoluteRow = this.viewportRowToAbsolute(cell.row);
        this.dragTo({ col: cell.col, absoluteRow });
        this.requestRender();

        this.updateAutoScroll(e.offsetY, canvas.clientHeight);
      }
    });

    listen("mouseleave", (e: MouseEvent) => {
      if (this.isSelecting) {
        const rect = canvas.getBoundingClientRect();
        if (e.clientY < rect.top) {
          this.startAutoScroll(-1);
        } else if (e.clientY > rect.bottom) {
          this.startAutoScroll(1);
        }
      }
    });

    listen("mouseenter", () => {
      if (this.isSelecting) {
        this.stopAutoScroll();
      }
    });

    this.boundDocumentMouseMoveHandler = (e: MouseEvent) => {
      if (this.isSelecting) {
        const rect = canvas.getBoundingClientRect();

        const clampedX = Math.max(rect.left, Math.min(e.clientX, rect.right));
        const clampedY = Math.max(rect.top, Math.min(e.clientY, rect.bottom));

        const offsetX = clampedX - rect.left;
        const offsetY = clampedY - rect.top;

        if (
          e.clientX < rect.left ||
          e.clientX > rect.right ||
          e.clientY < rect.top ||
          e.clientY > rect.bottom
        ) {
          if (e.clientY < rect.top) {
            this.startAutoScroll(-1);
          } else if (e.clientY > rect.bottom) {
            this.startAutoScroll(1);
          } else {
            this.stopAutoScroll();
          }

          // Skip when auto-scrolling: the scroll handler extends the selection.
          if (this.autoScrollDirection === 0) {
            this.markCurrentSelectionDirty();

            const cell = this.pixelToCell(offsetX, offsetY);
            const absoluteRow = this.viewportRowToAbsolute(cell.row);
            this.dragTo({ col: cell.col, absoluteRow });
            this.requestRender();
          }
        }
      }
    };
    this.document.addEventListener("mousemove", this.boundDocumentMouseMoveHandler);

    // Track mousedown on document to know if a click started inside the canvas.
    // Capture phase: the host app may stopPropagation() on mousedown in a
    // wrapper (embedder panes do), which would starve a bubble listener
    // and leave mouseDownTarget stale — the click handler below would then
    // clear a drag-selection that merely RELEASED outside the canvas.
    this.boundDocumentMouseDownHandler = (e: MouseEvent) => {
      this.mouseDownTarget = e.target;
      const root = this.textarea.getRootNode() as Document | ShadowRoot;
      this.hadFocus = root.activeElement === this.textarea;
    };
    this.document.addEventListener("mousedown", this.boundDocumentMouseDownHandler, true);

    // Listen for mouseup on the document, not the canvas: a drag often releases
    // outside the canvas, and that mouseup must still end the selection.
    this.boundMouseUpHandler = () => {
      if (this.isSelecting) {
        this.isSelecting = false;
        this.stopAutoScroll();

        this.followText();
        if (this.plainPress && this.selectionStart && !this.selectionEnd) {
          this.onPlainClick?.(this.selectionStart);
        }

        const text = this.getSelection();
        if (text) {
          // No copy-on-select: selecting must not touch the clipboard. The user
          // copies explicitly via Cmd+C (the textarea "copy" handler below) or
          // the right-click menu. We still fire the change event for selection UI.
          this.selectionChangedEmitter.fire();
        }
      }
    };
    this.document.addEventListener("mouseup", this.boundMouseUpHandler);

    // Explicit copy: Cmd/Ctrl+C with focus on the (hidden) textarea fires a
    // "copy" event here. Since the terminal renders to a canvas there's no DOM
    // selection to copy, so we write the tracked selection ourselves. Scoped to
    // this terminal's textarea, so it only acts while this terminal is focused.
    this.boundCopyHandler = (e: ClipboardEvent) => {
      const text = this.getSelection();
      if (!text) return;
      e.preventDefault();
      if (e.clipboardData) {
        e.clipboardData.setData("text/plain", text);
      } else {
        void this.copyToClipboard(text);
      }
    };
    this.textarea.addEventListener("copy", this.boundCopyHandler);

    listen("dblclick", (e: MouseEvent) => {
      // App-owned mouse (DECSET 1000/1002/1003): the press/release pairs were
      // already reported to the app, which does its own word selection — a
      // local one on top would be a second, stale highlight. Shift bypasses,
      // mirroring tryEmitMouseReport. mousedown/drag need no gate here: the
      // Terminal's capture-phase handler stops propagation when it reports.
      if (this.state.hasMouseTracking() && !e.shiftKey) return;
      this.followText();

      const cell = this.pixelToCell(e.offsetX, e.offsetY);
      const word = this.getWordAtCell(cell.col, cell.row);

      if (word) {
        const absoluteRow = this.viewportRowToAbsolute(cell.row);
        this.markCurrentSelectionDirty();
        this.rectangular = false;
        this.selectionStart = { col: word.startCol, absoluteRow };
        this.selectionEnd = { col: word.endCol, absoluteRow };
        this.requestRender();

        const text = this.getSelection();
        if (text) {
          this.selectionChangedEmitter.fire();
        }
      }
    });

    // Right-click: move the hidden textarea under the cursor and focus it so the
    // browser's native Copy/Paste menu targets it (the canvas has no DOM selection).
    this.boundContextMenuHandler = (e: MouseEvent) => {
      // A program that tracks the mouse gets the right button instead of a menu. An open menu would
      // also swallow the release. Shift bypasses, as it does for selecting.
      if (this.state.hasMouseTracking() && !e.shiftKey) {
        e.preventDefault();
        return;
      }

      // Cancel a previous menu's delayed reset before positioning for this one.
      this.resetContextMenuTextarea();
      // The menu borrows the textarea's value for its Copy item; save the
      // soft-keyboard buffer so resetContextMenuTextarea can put it back.
      this.contextMenuSavedTextarea = {
        value: this.textarea.value,
        selectionStart: this.textarea.selectionStart,
        selectionEnd: this.textarea.selectionEnd,
      };
      this.textarea.style.position = "fixed";
      this.textarea.style.left = `${e.clientX}px`;
      this.textarea.style.top = `${e.clientY}px`;
      this.textarea.style.width = "1px";
      this.textarea.style.height = "1px";
      this.textarea.style.zIndex = "1000";
      this.textarea.style.opacity = "0";

      // Enable pointer events temporarily so the context menu targets the textarea
      this.textarea.style.pointerEvents = "auto";

      if (this.hasSelection()) {
        const text = this.getSelection();
        this.textarea.value = text;
        this.textarea.select();
        this.textarea.setSelectionRange(0, text.length);
      } else {
        // No selection: still show the menu (for Paste) but with an empty value.
        this.textarea.value = "";
      }
      this.onTextareaWrite?.();

      this.textarea.focus();

      // Defer the reset so the context menu opens before the textarea is re-hidden.
      const view = this.document.defaultView;
      const installResetListeners = () => {
        this.contextMenuResetTimer = undefined;
        // Any of these means the menu closed.
        this.document.addEventListener("click", this.resetContextMenuTextarea, { once: true });
        this.document.addEventListener("contextmenu", this.resetContextMenuTextarea, {
          once: true,
        });
        this.textarea.addEventListener("blur", this.resetContextMenuTextarea, { once: true });
      };
      this.contextMenuResetTimer = view
        ? view.setTimeout(installResetListeners, 10)
        : globalThis.setTimeout(installResetListeners, 10);

      // Don't prevent default — let the browser show the context menu on the textarea.
    };

    canvas.addEventListener("contextmenu", this.boundContextMenuHandler);

    this.boundClickHandler = (e: MouseEvent) => {
      if (this.isSelecting) {
        return;
      }

      // Only clear when BOTH mousedown and mouseup happened outside the canvas.
      // If mousedown was inside (a drag selection that released outside), keep it.
      const mouseDownWasInCanvas =
        this.mouseDownTarget && canvas.contains(this.mouseDownTarget as Node);
      if (mouseDownWasInCanvas) {
        return;
      }

      const target = e.target as Node;
      if (!canvas.contains(target)) {
        if (this.hasSelection()) {
          this.clearSelection();
        }
      }
    };

    this.document.addEventListener("click", this.boundClickHandler);
  }

  private resetContextMenuTextarea = (): void => {
    if (this.contextMenuResetTimer !== undefined) {
      const view = this.document.defaultView;
      if (view) {
        view.clearTimeout(this.contextMenuResetTimer);
      } else {
        globalThis.clearTimeout(this.contextMenuResetTimer);
      }
      this.contextMenuResetTimer = undefined;
    }

    this.textarea.style.pointerEvents = "none";
    this.textarea.style.position = "absolute";
    this.textarea.style.zIndex = "";
    this.textarea.style.width = "1px";
    this.textarea.style.height = "1px";
    this.textarea.style.left = "0";
    this.textarea.style.top = "0";

    // Put back the soft-keyboard buffer the menu overwrote and resync the
    // InputHandler's mirror. Guarded so a reset without a preceding menu
    // (dispose, re-entry) leaves user text alone.
    const saved = this.contextMenuSavedTextarea;
    if (saved) {
      this.contextMenuSavedTextarea = null;
      this.textarea.value = saved.value;
      try {
        this.textarea.setSelectionRange(saved.selectionStart, saved.selectionEnd);
      } catch {
        // Caret restore is best-effort on detached implementations.
      }
      this.onTextareaWrite?.();
    }

    this.document.removeEventListener("click", this.resetContextMenuTextarea);
    this.document.removeEventListener("contextmenu", this.resetContextMenuTextarea);
    this.textarea.removeEventListener("blur", this.resetContextMenuTextarea);
  };

  private markCurrentSelectionDirty(): void {
    this.followText();
    const coords = this.normalizeSelection();
    if (coords) {
      for (let row = coords.startRow; row <= coords.endRow; row++) {
        this.dirtySelectionRows.add(row);
      }
    }
  }

  private updateAutoScroll(offsetY: number, canvasHeight: number): void {
    const edgeSize = SelectionManager.AUTO_SCROLL_EDGE_SIZE;

    if (offsetY < edgeSize) {
      this.startAutoScroll(-1);
    } else if (offsetY > canvasHeight - edgeSize) {
      this.startAutoScroll(1);
    } else {
      this.stopAutoScroll();
    }
  }

  private startAutoScroll(direction: number): void {
    if (this.autoScrollInterval !== null && this.autoScrollDirection === direction) {
      return;
    }

    this.stopAutoScroll();

    this.autoScrollDirection = direction;

    this.autoScrollInterval = setInterval(() => {
      this.followText();
      if (!this.isSelecting) {
        this.stopAutoScroll();
        return;
      }

      // autoScrollDirection -1 = dragging up (toward history), 1 = down (toward newer).
      // scrollLines convention: negative = up into history, positive = down to newer,
      // so direction maps directly to the scrollLines sign.
      const scrollAmount = SelectionManager.AUTO_SCROLL_SPEED * this.autoScrollDirection;
      (this.terminal as any).scrollLines(scrollAmount);
      // A listener of `onScroll` may dispose the terminal.
      if (this.autoScrollInterval === null) return;

      // EXTEND the selection to the new viewport edge — don't reset it to that edge,
      // and only move the end if it actually grows the selection.
      const end = this.selectionEnd ?? this.selectionStart;
      if (end) {
        const dims = this.state.getDimensions();
        if (this.autoScrollDirection < 0) {
          const topAbsoluteRow = this.viewportRowToAbsolute(0);
          if (topAbsoluteRow < end.absoluteRow) {
            this.selectionEnd = { col: 0, absoluteRow: topAbsoluteRow };
          }
        } else {
          const bottomAbsoluteRow = this.viewportRowToAbsolute(dims.rows - 1);
          if (bottomAbsoluteRow > end.absoluteRow) {
            this.selectionEnd = { col: dims.cols - 1, absoluteRow: bottomAbsoluteRow };
          }
        }
      }

      this.requestRender();
    }, SelectionManager.AUTO_SCROLL_INTERVAL);
  }

  private stopAutoScroll(): void {
    if (this.autoScrollInterval !== null) {
      clearInterval(this.autoScrollInterval);
      this.autoScrollInterval = null;
    }
    this.autoScrollDirection = 0;
  }

  private pixelToCell(x: number, y: number): { col: number; row: number } {
    const metrics = this.renderer.getMetrics();
    const { cols, rows } = this.renderer.gridSize;
    const stripTop = this.renderer.stripViewportY;

    const col = Math.floor(x / metrics.width);
    const row = Math.floor(y / metrics.height);
    const lastRow = stripTop === null ? rows - 1 : rows;

    return {
      col: Math.max(0, Math.min(col, cols - 1)),
      // Canvas rows of a sub-row scroll count from another top than the view's whole rows.
      row:
        Math.max(0, Math.min(row, lastRow)) +
        (stripTop === null ? 0 : this.getViewportY() - stripTop),
    };
  }

  /**
   * The column where a wide character begins whose second half is at `col`, or else `col`. A
   * rectangle keeps its edge.
   */
  private leadingHalf(col: number, absoluteRow: number): number {
    if (col === 0 || this.rectangular) return col;
    const scrollbackLength = this.getAddressableScrollbackLength();
    const line =
      absoluteRow < scrollbackLength
        ? this.state.getScrollbackLine(absoluteRow)
        : this.state.getLine(absoluteRow - scrollbackLength);
    return leadingColumn(line, col);
  }

  /**
   * Handles backward selection. Returns coordinates in VIEWPORT space for rendering,
   * clamped to the visible area.
   */
  private normalizeSelection(): SelectionCoordinates | null {
    if (!this.selectionStart || !this.selectionEnd) return null;

    let { col: startCol, absoluteRow: startAbsRow } = this.selectionStart;
    let { col: endCol, absoluteRow: endAbsRow } = this.selectionEnd;

    if (this.rectangular) {
      // Box: order rows and columns independently (no reading-order flow).
      if (startAbsRow > endAbsRow) [startAbsRow, endAbsRow] = [endAbsRow, startAbsRow];
      if (startCol > endCol) [startCol, endCol] = [endCol, startCol];
    } else if (startAbsRow > endAbsRow || (startAbsRow === endAbsRow && startCol > endCol)) {
      [startCol, endCol] = [endCol, startCol];
      [startAbsRow, endAbsRow] = [endAbsRow, startAbsRow];
    }
    startCol = this.leadingHalf(startCol, startAbsRow);

    let startRow = this.absoluteRowToViewport(startAbsRow);
    let endRow = this.absoluteRowToViewport(endAbsRow);

    const dims = this.state.getDimensions();
    const maxRow = dims.rows - 1;
    const minRow = Number.isInteger(this.rawViewportY()) ? 0 : -1;

    if (endRow < minRow || startRow > maxRow) {
      return null;
    }

    // A box keeps its column band when clipped off-screen; a flow selection
    // extends to the row edges.
    if (startRow < minRow) {
      startRow = minRow;
      if (!this.rectangular) startCol = 0;
    }
    if (endRow > maxRow) {
      endRow = maxRow;
      if (!this.rectangular) endCol = dims.cols - 1;
    }

    return { startCol, startRow, endCol, endRow, rectangular: this.rectangular };
  }

  /**
   * `viewportRow` is a visible-row index. We resolve it to an absolute buffer row and read
   * scrollback vs. active screen accordingly (same split as getSelection); otherwise word
   * selection in scrolled-back history would read the active-screen row at that index
   * instead of the line under the cursor.
   */
  private getWordAtCell(
    col: number,
    viewportRow: number,
  ): { startCol: number; endCol: number } | null {
    const absoluteRow = this.viewportRowToAbsolute(viewportRow);
    const scrollbackLength = this.getAddressableScrollbackLength();
    const line =
      absoluteRow < scrollbackLength
        ? this.state.getScrollbackLine(absoluteRow)
        : this.state.getLine(absoluteRow - scrollbackLength);
    if (!line) return null;

    const isWordChar = (cell: TerminalCell) => {
      if (!cell || cell.codepoint === 0) return false;
      const char = String.fromCodePoint(cell.codepoint);
      return /[\w-]/.test(char);
    };

    if (!isWordChar(line[col])) return null;

    let startCol = col;
    while (startCol > 0 && isWordChar(line[startCol - 1])) {
      startCol--;
    }

    let endCol = col;
    while (endCol < line.length - 1 && isWordChar(line[endCol + 1])) {
      endCol++;
    }

    return { startCol, endCol };
  }

  private async copyToClipboard(text: string): Promise<void> {
    const navigator = this.document.defaultView?.navigator;
    if (navigator?.clipboard && navigator.clipboard.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        return;
      } catch {
        // Clipboard API fails in non-HTTPS or non-focused contexts; fall through
        // to the legacy execCommand path below.
      }
    }

    const previouslyFocused = this.document.activeElement as HTMLElement;
    const textarea = this.textarea;
    // The copy borrows the shared hidden textarea; save the soft-keyboard
    // buffer (and caret) so it can be restored below.
    const savedValue = textarea.value;
    const savedSelectionStart = textarea.selectionStart;
    const savedSelectionEnd = textarea.selectionEnd;
    const savedStyle = {
      position: textarea.style.position,
      left: textarea.style.left,
      top: textarea.style.top,
      width: textarea.style.width,
      height: textarea.style.height,
      opacity: textarea.style.opacity,
    };
    try {
      textarea.value = text;
      textarea.style.position = "fixed"; // Avoid scrolling to bottom
      textarea.style.left = "-9999px";
      textarea.style.top = "0";
      textarea.style.width = "1px";
      textarea.style.height = "1px";
      textarea.style.opacity = "0";

      textarea.focus();
      textarea.select();
      textarea.setSelectionRange(0, text.length);

      const success = this.document.execCommand("copy");

      if (previouslyFocused) {
        previouslyFocused.focus();
      }

      if (!success) {
        console.error("execCommand copy failed");
      }
    } catch (err) {
      console.error("Fallback copy failed:", err);
      if (previouslyFocused) {
        previouslyFocused.focus();
      }
    } finally {
      // Leaving the copied text in place would make the next soft-keyboard
      // input event diff user typing against a value the PTY never saw.
      textarea.value = savedValue;
      Object.assign(textarea.style, savedStyle);
      try {
        textarea.setSelectionRange(savedSelectionStart, savedSelectionEnd);
      } catch {
        // Caret restore is best-effort on detached implementations.
      }
      this.onTextareaWrite?.();
    }
  }

  private requestRender(): void {
    this.onRequestRender();
  }
}
