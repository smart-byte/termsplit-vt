/**
 * xterm.js-compatible, read-only buffer access (cells, cursor, viewport),
 * backed by the active state source.
 *
 * ```typescript
 * const cell = term.buffer.active.getLine(0)?.getCell(5);
 * console.log(cell?.getChars(), cell?.isBold());
 *
 * if (term.buffer.active.type === "alternate") {
 *   console.log("Full-screen app running");
 * }
 * ```
 */

import { EventEmitter } from "./event-emitter";
// Import CellFlags from its definition module so this render-path module pulls in
// no edge to the WASM glue.
import { CellFlags, UL_STYLE_MASK, UL_STYLE_SHIFT } from "./types";
import type { IBuffer, IBufferCell, IBufferLine, IBufferNamespace, IEvent } from "./interfaces";
import type { IStateSource } from "./state-source";
import type { Terminal } from "./terminal";
import type { TerminalCell } from "./types";

export class BufferNamespace implements IBufferNamespace {
  private terminal: Terminal;
  private bufferChangeEmitter = new EventEmitter<IBuffer>();

  // Stateless wrappers, so cache them.
  private _normalBuffer?: Buffer;
  private _alternateBuffer?: Buffer;
  private announced: IBuffer;

  constructor(terminal: Terminal) {
    this.terminal = terminal;
    this.announced = this.normal;
  }

  get active(): IBuffer {
    const stateSource = this.terminal.state;
    if (!stateSource) {
      return this.normal;
    }

    return stateSource.isAlternateScreen() ? this.alternate : this.normal;
  }

  get normal(): IBuffer {
    if (!this._normalBuffer) {
      this._normalBuffer = new Buffer(this.terminal, "normal");
    }
    return this._normalBuffer;
  }

  get alternate(): IBuffer {
    if (!this._alternateBuffer) {
      this._alternateBuffer = new Buffer(this.terminal, "alternate");
    }
    return this._alternateBuffer;
  }

  get onBufferChange(): IEvent<IBuffer> {
    return this.bufferChangeEmitter.event;
  }

  /** Fires `onBufferChange` when another buffer is active than at the last call. */
  _announceActive(): void {
    const active = this.active;
    if (active === this.announced) return;
    this.announced = active;
    this.bufferChangeEmitter.fire(active);
  }
}

export class Buffer implements IBuffer {
  private terminal: Terminal;
  private bufferType: "normal" | "alternate";
  private nullCell: BufferCell;

  constructor(terminal: Terminal, type: "normal" | "alternate") {
    this.terminal = terminal;
    this.bufferType = type;

    const nullCellData: TerminalCell = {
      codepoint: 0,
      fg_r: 204,
      fg_g: 204,
      fg_b: 204,
      bg_r: 0,
      bg_g: 0,
      bg_b: 0,
      flags: 0,
      width: 1,
      hyperlink_id: 0,
      grapheme_len: 0,
    };
    this.nullCell = new BufferCell(nullCellData, 0);
  }

  get type(): "normal" | "alternate" {
    return this.bufferType;
  }

  /** The state source while this buffer is the active one. A source shows only the active screen. */
  private get source(): IStateSource | undefined {
    const stateSource = this.terminal.state;
    return stateSource?.isAlternateScreen() === (this.bufferType === "alternate")
      ? stateSource
      : undefined;
  }

  get cursorX(): number {
    const stateSource = this.source;
    if (!stateSource) return 0;
    return stateSource.getCursor().x;
  }

  get cursorY(): number {
    const stateSource = this.source;
    if (!stateSource) return 0;
    return stateSource.getCursor().y;
  }

  /** Absolute line at the viewport top (xterm.js coordinates, as getLine). */
  get viewportY(): number {
    if (!this.source) return 0;
    // Terminal counts lines scrolled up from the bottom, floored like the renderer.
    return Math.max(0, this.baseY - Math.floor(this.terminal.getViewportY()));
  }

  /** Absolute line at the top of the bottom page: the history length. */
  get baseY(): number {
    if (this.bufferType === "alternate") return 0;
    return this.source?.getScrollbackLength() ?? 0;
  }

  get length(): number {
    const stateSource = this.source;
    if (!stateSource) return 0;

    const { rows } = stateSource.getDimensions();
    if (this.bufferType === "alternate") {
      return rows;
    } else {
      const scrollback = stateSource.getScrollbackLength();
      return scrollback + rows;
    }
  }

  getLine(y: number): IBufferLine | undefined {
    const stateSource = this.source;
    if (!stateSource) return undefined;

    // Fetch dimensions + scrollback length once; inline bounds check to avoid
    // a second IStateSource round-trip via `this.length` (which becomes a
    // non-trivial deserialization cost on the FrameStateSource path).
    const { cols, rows } = stateSource.getDimensions();
    const scrollbackLength =
      this.bufferType === "alternate" ? 0 : stateSource.getScrollbackLength();
    const totalLength = scrollbackLength + rows;

    if (y < 0 || y >= totalLength) {
      return undefined;
    }

    let cells: TerminalCell[] | null;
    let isWrapped: boolean;
    let clusterText: (x: number) => string;

    if (this.bufferType === "normal" && y < scrollbackLength) {
      // Scrollback offset maps directly: y=0 and offset 0 are both the oldest line.
      const scrollbackOffset = y;
      cells = stateSource.getScrollbackLine(scrollbackOffset);
      isWrapped = stateSource.isScrollbackRowWrapped(scrollbackOffset);
      clusterText = (x) => stateSource.getScrollbackGraphemeString(scrollbackOffset, x);
    } else {
      const lineNumber = this.bufferType === "normal" ? y - scrollbackLength : y;
      cells = stateSource.getLine(lineNumber);
      isWrapped = stateSource.isRowWrapped(lineNumber);
      clusterText = (x) => stateSource.getGraphemeString(lineNumber, x);
    }

    if (!cells) {
      return undefined;
    }

    // A frame source changes the cells of its rows in place.
    if (!this.terminal.wasmTerm) cells = cells.map((cell) => ({ ...cell }));

    return new BufferLine(cells, isWrapped, cols, clusterText);
  }

  /**
   * OSC 133 semantic mark of the line at absolute `y` (same coordinates as
   * getLine): 0 = none, 1 = prompt, 2 = prompt continuation. Scrollback rows
   * answer from resident pages only (0 until fetched); rows outside the
   * buffer, and sources that don't decode marks, return 0.
   */
  getRowSemantic(y: number): number {
    const stateSource = this.source;
    if (!stateSource) return 0;

    const { rows } = stateSource.getDimensions();
    const scrollbackLength =
      this.bufferType === "alternate" ? 0 : stateSource.getScrollbackLength();
    if (y < 0 || y >= scrollbackLength + rows) return 0;

    if (this.bufferType === "normal" && y < scrollbackLength) {
      return stateSource.getScrollbackRowSemantic?.(y) ?? 0;
    }
    const lineNumber = this.bufferType === "normal" ? y - scrollbackLength : y;
    return stateSource.getRowSemantic?.(lineNumber) ?? 0;
  }

  getNullCell(): IBufferCell {
    return this.nullCell;
  }
}

export class BufferLine implements IBufferLine {
  private cells: TerminalCell[];
  private _isWrapped: boolean;
  private _length: number;
  private clusters?: (string | undefined)[];

  /** `clusterText` gives the text of a cell with more than one code point; `cells` hold only the first. */
  constructor(
    cells: TerminalCell[],
    isWrapped: boolean,
    length: number,
    clusterText?: (x: number) => string,
  ) {
    this.cells = cells;
    this._isWrapped = isWrapped;
    this._length = length;
    // Read at once: the line keeps the text that it was made with.
    if (clusterText && cells.some((cell) => cell.grapheme_len > 0)) {
      this.clusters = cells.map((cell, x) => (cell.grapheme_len > 0 ? clusterText(x) : undefined));
    }
  }

  get length(): number {
    return this._length;
  }

  get isWrapped(): boolean {
    return this._isWrapped;
  }

  getCell(x: number): IBufferCell | undefined {
    if (x < 0 || x >= this._length) {
      return undefined;
    }

    if (x >= this.cells.length) {
      // Past the cells the source returned: a blank/null cell.
      return new BufferCell(
        {
          codepoint: 0,
          fg_r: 204,
          fg_g: 204,
          fg_b: 204,
          bg_r: 0,
          bg_g: 0,
          bg_b: 0,
          flags: 0,
          width: 1,
          hyperlink_id: 0,
          grapheme_len: 0,
        },
        x,
      );
    }

    return new BufferCell(this.cells[x], x, this.clusters?.[x]);
  }

  translateToString(trimRight = false, startColumn = 0, endColumn = this._length): string {
    const start = Math.max(0, Math.min(startColumn, this._length));
    const end = Math.max(start, Math.min(endColumn, this._length));

    let result = "";
    for (let x = start; x < end; x++) {
      const cell = this.getCell(x);
      if (cell) {
        // Unwritten cells read as spaces, as in xterm.js; wide-char spacers add nothing.
        result += cell.getChars() || (cell.getWidth() === 0 ? "" : " ");
      }
    }

    if (trimRight) {
      result = result.trimEnd();
    }

    return result;
  }
}

export class BufferCell implements IBufferCell {
  private cell: TerminalCell;
  private text?: string;

  constructor(cell: TerminalCell, _x: number, text?: string) {
    this.cell = cell;
    this.text = text;
  }

  getChars(): string {
    if (this.text) return this.text;

    const codepoint = this.cell.codepoint;

    if (codepoint === 0) {
      return "";
    }

    // Valid Unicode is 0x0000–0x10FFFF excluding surrogates (0xD800–0xDFFF).
    if (codepoint < 0 || codepoint > 0x10ffff || (codepoint >= 0xd800 && codepoint <= 0xdfff)) {
      return "\uFFFD";
    }

    return String.fromCodePoint(codepoint);
  }

  getCode(): number {
    return this.cell.codepoint;
  }

  getWidth(): number {
    return this.cell.width;
  }

  getFgColorMode(): number {
    // Always RGB here; xterm.js's 0/1/2/3 color modes don't apply.
    return -1;
  }

  getBgColorMode(): number {
    return -1;
  }

  getFgColor(): number {
    return (this.cell.fg_r << 16) | (this.cell.fg_g << 8) | this.cell.fg_b;
  }

  getBgColor(): number {
    return (this.cell.bg_r << 16) | (this.cell.bg_g << 8) | this.cell.bg_b;
  }

  isBold(): number {
    return (this.cell.flags & CellFlags.BOLD) !== 0 ? 1 : 0;
  }

  isItalic(): number {
    return (this.cell.flags & CellFlags.ITALIC) !== 0 ? 1 : 0;
  }

  isUnderline(): number {
    return (this.cell.flags & CellFlags.UNDERLINE) !== 0 ? 1 : 0;
  }

  /**
   * Underline style packed in flags bits 8-10 (UlStyle: 0=none, 1=single,
   * 2=double, 3=curly, 4=dotted, 5=dashed).
   */
  getUnderlineStyle(): number {
    return (this.cell.flags & UL_STYLE_MASK) >> UL_STYLE_SHIFT;
  }

  /** Whether the cell carries an explicit underline color (SGR 58). */
  isUnderlineColored(): number {
    return this.cell.ul_colored ? 1 : 0;
  }

  /**
   * Underline color packed as 0xRRGGBB (mirrors getFgColor). Falls back to the
   * fg color when no explicit underline color is set.
   */
  getUnderlineColor(): number {
    if (!this.cell.ul_colored) return this.getFgColor();
    return ((this.cell.ul_r ?? 0) << 16) | ((this.cell.ul_g ?? 0) << 8) | (this.cell.ul_b ?? 0);
  }

  isStrikethrough(): number {
    return (this.cell.flags & CellFlags.STRIKETHROUGH) !== 0 ? 1 : 0;
  }

  isBlink(): number {
    return (this.cell.flags & CellFlags.BLINK) !== 0 ? 1 : 0;
  }

  isInverse(): number {
    return (this.cell.flags & CellFlags.INVERSE) !== 0 ? 1 : 0;
  }

  isInvisible(): number {
    return (this.cell.flags & CellFlags.INVISIBLE) !== 0 ? 1 : 0;
  }

  isFaint(): number {
    return (this.cell.flags & CellFlags.FAINT) !== 0 ? 1 : 0;
  }

  getHyperlinkId(): number {
    return this.cell.hyperlink_id;
  }

  getCodepoint(): number {
    return this.cell.codepoint;
  }

  /** Dim/faint attribute as a boolean (mirrors isFaint for IBufferCell). */
  isDim(): boolean {
    return (this.cell.flags & CellFlags.FAINT) !== 0;
  }
}
