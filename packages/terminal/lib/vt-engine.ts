/**
 * TypeScript adapter for the TermSplit VT WebAssembly facade.
 *
 * The generated boundary owns terminal, stream, render, snapshot, and key state. This
 * adapter keeps the renderer-facing VtTerminal API and deliberately exposes no
 * allocator pointers or VtEngine C exports.
 */

import initWasm, {
  type InitInput,
  WasmKeyEncoder as GeneratedKeyEncoder,
  WasmTerminal as GeneratedTerminal,
  WasmTerminalGroup,
  facadeStatus,
  moduleMemory,
  unicodeVersion as generatedUnicodeVersion,
} from "./generated/termsplit_vt_wasm";
import bundledWasm from "./generated/termsplit_vt_wasm_bg.wasm?url&no-inline";
import type { PackedSource, RowPacker } from "./renderers/frame-accelerator";
import { ImageBitmaps } from "./image-bitmaps";
import type { IKittyNotificationSupport } from "./interfaces";
import type { IStateSource } from "./state-source";
import {
  CellFlags,
  type Cursor,
  DirtyState,
  type GraphicsPlacement,
  type TerminalCell,
  type VtTerminalColors,
  type VtTerminalConfig,
  type VtClipboardRead,
  type VtTerminalEvent,
  KeyEncoderOption,
  type KeyEvent,
  type KittyKeyFlags,
  type RGB,
  type RenderStateColors,
  type RenderStateCursor,
} from "./types";
import { validateGridDimensions, validateWasmTerminalConfig } from "./runtime-validation";
import { WasmKeyEncoder } from "./wasm-key-encoder";

export {
  CellFlags,
  type Cursor,
  DirtyState,
  type TerminalCell,
  type VtTerminalColors,
  type VtTerminalConfig,
  type VtClipboardRead,
  type VtTerminalEvent,
  KeyEncoderOption,
  type RGB,
  type RenderStateColors,
  type RenderStateCursor,
};

/** In the order of the bits of `WasmTerminal.setEvents()`, from 2 on. */
const NOTIFICATION_SUPPORT = [
  "reportClick",
  "reportClose",
  "occasion",
  "buttons",
  "sounds",
  "urgency",
  "expiresAfter",
] as const satisfies readonly (keyof IKittyNotificationSupport)[];
const EXPECTED_FACADE_STATUS = "tsvt-wasm-facade-v12";
/** Words of a placement, see `imagePlacements()` of the generated module. */
const IMAGE_PLACEMENT_WORDS = 14;
const EXPECTED_CELL_ABI_VERSION = 1;
const EXPECTED_CELL_BYTES = 24;
const CELL_WORDS = EXPECTED_CELL_BYTES / 4;
const MAX_KEY_EVENT_UTF8_BYTES = 4_096;
const DEFAULT_COLOR = 0xffffffff;
/** A cell of the scrollback or the screen. Rows have absolute numbers, as from `getFirstRow()`. */
export interface BufferPoint {
  row: number;
  column: number;
}

/** Largest input that one call of the module takes; `write` splits longer input. */
const WASM_WRITE_BYTES = 8 * 1024 * 1024;

/** Default colors as the module takes them: foreground, background, cursor and palette. */
function packedColors(colors: VtTerminalColors = {}): [number, number, number, Uint32Array] {
  return [
    colors.fgColor ?? DEFAULT_COLOR,
    colors.bgColor ?? DEFAULT_COLOR,
    colors.cursorColor ?? DEFAULT_COLOR,
    Uint32Array.from(colors.palette ?? [], (entry) => entry ?? DEFAULT_COLOR),
  ];
}

/** Where to fetch the facade binary from, or the binary itself. */
export type WasmSource = string | URL | BufferSource | WebAssembly.Module | Response;

/** The slice of Bun's runtime API the optional file loader uses. */
interface BunFileApi {
  file(path: string | URL): {
    exists(): Promise<boolean>;
    arrayBuffer(): Promise<ArrayBuffer>;
  };
}

/** The part of Node's `process` that the file loader uses. */
interface NodeProcessApi {
  getBuiltinModule?(name: "fs/promises"): {
    readFile(path: string | URL): Promise<Uint8Array>;
  };
}

function inlineWasmBytes(path: string): Uint8Array | undefined {
  const inline = /^data:[^,]*;base64,(.*)$/s.exec(path);
  if (!inline) return undefined;
  const binary = atob(inline[1]);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/** Bun and Node read paths and file: URLs from disk. */
async function readWasmFile(path: string | URL): Promise<Uint8Array | undefined> {
  const bun = (globalThis as { Bun?: BunFileApi }).Bun;
  if (typeof bun?.file === "function") {
    try {
      const file = bun.file(path);
      if (await file.exists()) return new Uint8Array(await file.arrayBuffer());
    } catch {}
  }
  try {
    // Bundlers for the browser would try to resolve an import() of this module.
    const node = (globalThis as { process?: NodeProcessApi }).process!;
    const buffer = await node.getBuiltinModule!("fs/promises").readFile(path);
    return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength).slice();
  } catch {
    return undefined;
  }
}

async function wasmInput(source: WasmSource): Promise<InitInput> {
  if (typeof source !== "string" && !(source instanceof URL)) return source;
  const url = String(source);
  const inline = inlineWasmBytes(url);
  if (inline) return inline;
  if (url.startsWith("file:") || !/^[a-z][a-z\d+.-]*:/i.test(url)) {
    const bytes = await readWasmFile(url.startsWith("file:") ? new URL(url) : url);
    if (bytes) return bytes;
  }
  // A Response lets the browser compile while the bytes arrive.
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(
      `Failed to fetch VT WASM from ${url}: ${response.status} ${response.statusText}`,
    );
  }
  // Many servers answer an address they do not know with their start page.
  if (response.headers.get("content-type")?.startsWith("text/html")) {
    throw new Error(
      `${url} is a web page, not the VT WASM file. Pass the URL of the file to init(). ` +
        'For the development server of Vite 7, set optimizeDeps: { exclude: ["@termsplit/terminal"] }.',
    );
  }
  return response;
}

let initialized: Promise<void> | undefined;
let memoryWords: Uint32Array | undefined;

/** Linear memory as words; growing the memory detaches the previous view. */
function wasmWords(): Uint32Array {
  const { buffer } = moduleMemory();
  if (memoryWords?.buffer !== buffer) memoryWords = new Uint32Array(buffer);
  return memoryWords;
}

async function initializeFacade(source: WasmSource): Promise<void> {
  initialized ??= (async () => {
    await initWasm({ module_or_path: await wasmInput(source) });
    const status = facadeStatus();
    if (status !== EXPECTED_FACADE_STATUS) {
      throw new Error(
        `Incompatible VT WASM facade: expected ${EXPECTED_FACADE_STATUS}, received ${status}`,
      );
    }
  })().catch((error: unknown) => {
    initialized = undefined;
    throw error;
  });
  return initialized;
}

/**
 * Factory for terminals and keyboard encoders. All engines of a page share one WebAssembly module, and
 * with it the memory and the limit of 2^30 scrollback cells.
 */
export class VtEngine {
  private constructor() {}

  /** Creates a keyboard encoder that is not tied to a terminal. */
  createKeyEncoder(): KeyEncoder {
    return createKeyEncoderInternal(new GeneratedKeyEncoder());
  }

  /**
   * Creates a keyboard encoder for a terminal. `getOptions` is asked for each key how the program
   * wants it, see `VtTerminal.getKeyOptions()`. Omit it for a static encoder.
   */
  createWasmKeyEncoder(getOptions?: () => number): WasmKeyEncoder {
    return new WasmKeyEncoder(this.createKeyEncoder(), getOptions);
  }

  /**
   * Creates an independent terminal. It throws when the size is outside the limits or the
   * configuration is invalid. Call `free()` on it when it is no longer used.
   */
  createTerminal(cols: number = 80, rows: number = 24, config?: VtTerminalConfig): VtTerminal {
    validateGridDimensions(cols, rows, "VtTerminal dimensions");
    validateWasmTerminalConfig(config);
    const terminal = new GeneratedTerminal(
      cols,
      rows,
      config?.scrollbackLimit ?? 10_000,
      ...packedColors(config),
      config?.imageStorageLimit ?? 0,
    );
    if (
      terminal.abiVersion() !== EXPECTED_CELL_ABI_VERSION ||
      terminal.cellBytes() !== EXPECTED_CELL_BYTES
    ) {
      terminal.free();
      throw new Error("Incompatible VT packed-cell ABI");
    }
    return createVtTerminalInternal(terminal, cols, rows);
  }

  /**
   * Many terminals of one size, for walls of small ones. Each is as independent as one of
   * `createTerminal`, but a single call into WebAssembly writes to or reads all of them.
   */
  createTerminalGroup(
    count: number,
    cols: number,
    rows: number,
    config?: VtTerminalConfig,
  ): VtTerminalGroup {
    validateGridDimensions(cols, rows, "VtTerminalGroup dimensions");
    validateWasmTerminalConfig(config);
    return createVtTerminalGroupInternal(
      new WasmTerminalGroup(
        count,
        cols,
        rows,
        config?.scrollbackLimit ?? 10_000,
        ...packedColors(config),
      ),
    );
  }

  /** Wraps `term` as the screen state of a `Terminal`. */
  wrapStateSource(term: VtTerminal): IStateSource {
    return new WasmStateSource(term);
  }

  /**
   * Loads the facade once per realm; later calls reuse it whatever `source`
   * they pass. The binary ships as its own file next to the bundle, so
   * browsers compile it while it downloads; bundlers that follow
   * `new URL(…, import.meta.url)` (Vite, webpack 5, Parcel) copy it. Elsewhere,
   * pass its URL or bytes.
   */
  static async load(source: WasmSource = bundledWasm): Promise<VtEngine> {
    await initializeFacade(source);
    return new VtEngine();
  }
}

let createKeyEncoderInternal!: (encoder: GeneratedKeyEncoder) => KeyEncoder;

/** Pure key encoder with explicit, terminal resource ownership. */
export class KeyEncoder {
  private encoder: GeneratedKeyEncoder | null;

  static {
    createKeyEncoderInternal = (encoder) => new KeyEncoder(encoder);
  }

  private constructor(encoder: GeneratedKeyEncoder) {
    this.encoder = encoder;
  }

  /**
   * Sets one option: on or off, or for `KITTY_KEYBOARD_FLAGS` the sum of the flags. Throws a
   * `RangeError` for a number that the option does not have.
   */
  setOption(option: KeyEncoderOption, value: boolean | number): void {
    const encoder = this.assertActive("setOption");
    const encoded = typeof value === "boolean" ? (value ? 1 : 0) : value;
    const largest = option === KeyEncoderOption.KITTY_KEYBOARD_FLAGS ? 31 : 1;
    if (!Number.isInteger(encoded) || encoded < 0 || encoded > largest) {
      throw new RangeError(`KeyEncoder option value must be an integer in [0, ${largest}]`);
    }
    encoder.setOption(option, encoded);
  }

  /** Sets the flags of the Kitty keyboard protocol, as `setOption` does. */
  setKittyFlags(flags: KittyKeyFlags): void {
    this.setOption(KeyEncoderOption.KITTY_KEYBOARD_FLAGS, flags);
  }

  /** Sets all options to the ones that `VtTerminal.getKeyOptions()` returned. */
  setOptions(options: number): void {
    this.assertActive("setOptions").setOptions(options);
  }

  /**
   * The bytes that a program expects for `event`; empty when the key sends nothing. Throws a
   * `RangeError` when `utf8` is longer than any key or input method produces.
   */
  encode(event: KeyEvent): Uint8Array {
    const encoder = this.assertActive("encode");
    const utf8 = event.utf8 ?? "";
    if (new TextEncoder().encode(utf8).byteLength > MAX_KEY_EVENT_UTF8_BYTES) {
      throw new RangeError(`Key event text exceeds ${MAX_KEY_EVENT_UTF8_BYTES} UTF-8 bytes`);
    }
    return encoder.encode(
      event.action,
      event.key,
      event.mods,
      event.consumedMods ?? 0,
      event.composing ?? false,
      utf8,
      event.unshiftedCodepoint ?? 0,
    );
  }

  /** Frees the encoder. A second call does nothing; the other methods throw from now on. */
  dispose(): void {
    const encoder = this.encoder;
    if (!encoder) return;
    this.encoder = null;
    encoder.free();
  }

  private assertActive(operation: string): GeneratedKeyEncoder {
    if (!this.encoder) throw new Error(`KeyEncoder.${operation}() called after dispose()`);
    return this.encoder;
  }
}

function rgb(value: number): RGB {
  return { r: (value >>> 16) & 0xff, g: (value >>> 8) & 0xff, b: value & 0xff };
}

function graphemeString(codepoints: Uint32Array): string {
  const valid = Array.from(codepoints).filter(
    (value) => value <= 0x10ffff && !(value >= 0xd800 && value <= 0xdfff),
  );
  return valid.length === 0 ? " " : String.fromCodePoint(...valid);
}

let createVtTerminalInternal!: (
  terminal: GeneratedTerminal,
  cols: number,
  rows: number,
) => VtTerminal;
let createVtTerminalGroupInternal!: (group: WasmTerminalGroup) => VtTerminalGroup;

/** Renderer-compatible owner backed by one generated WasmTerminal. */
export class VtTerminal {
  private terminal: GeneratedTerminal | null;
  private _cols: number;
  private _rows: number;
  /** Decoded viewport rows and their content revisions. Rows are immutable
   * snapshots: a changed row is decoded into a new array. */
  private rowCells: TerminalCell[][] = [];
  private rowRevisions: number[] = [];
  /** Every VT mutation sets this and clears the caches below. */
  private stale = true;
  private cellWidth = 0;
  private cellHeight = 0;
  private damage: DirtyState | undefined;
  private viewport: TerminalCell[] | undefined;
  /** Recently read history rows by offset, least recently used first. */
  private history?: Map<number, { cells: TerminalCell[] | null; wrapped: boolean }>;
  // A full update can move rows even if the damage is acknowledged
  // before the next reader asks for their contents.
  private rowsMayHaveMoved = false;

  static {
    createVtTerminalInternal = (terminal, cols, rows) => new VtTerminal(terminal, cols, rows);
  }

  private constructor(terminal: GeneratedTerminal, cols: number, rows: number) {
    this.terminal = terminal;
    this._cols = cols;
    this._rows = rows;
  }

  /** Columns of the grid. Throws after `free()`. */
  get cols(): number {
    this.assertAlive("cols");
    return this._cols;
  }

  /** Rows of the grid. Throws after `free()`. */
  get rows(): number {
    this.assertAlive("rows");
    return this._rows;
  }

  /** Feeds program output to the terminal. A string is encoded as UTF-8. */
  write(data: string | Uint8Array): void {
    const terminal = this.assertAlive("write");
    if (typeof data !== "string" && !(data instanceof Uint8Array)) {
      throw new TypeError("write expects a string or a Uint8Array");
    }
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
    if (bytes.byteLength !== 0) this.invalidate();
    for (let at = 0; at < bytes.byteLength; at += WASM_WRITE_BYTES) {
      terminal.write(bytes.subarray(at, at + WASM_WRITE_BYTES));
    }
  }

  /**
   * Changes the grid size. Does nothing when the size is unchanged. `points` on the shown screen, at most
   * 1,024 of them, move with their text; afterwards the row of one whose text is gone is below
   * `getFirstRow()`.
   */
  resize(cols: number, rows: number, points: BufferPoint[] = []): void {
    const terminal = this.assertAlive("resize");
    validateGridDimensions(cols, rows, "VtTerminal.resize");
    if (cols === this._cols && rows === this._rows) return;
    this.invalidate();
    const moved = Float64Array.from(points.flatMap(({ row, column }) => [row, column]));
    terminal.resize(cols, rows, moved);
    points.forEach((point, i) => {
      point.row = moved[i * 2];
      point.column = moved[i * 2 + 1];
    });
    this._cols = cols;
    this._rows = rows;
  }

  /**
   * What the program has to read for a click on the cell, so that its shell moves the cursor there: arrow
   * keys or a mouse event, as the shell asked (OSC 133). Empty when there is nothing to send.
   */
  promptClick({ row, column }: BufferPoint): string {
    return new TextDecoder().decode(this.assertAlive("promptClick").promptClick(row, column));
  }

  /**
   * Sets the size of a cell in CSS pixels. Programs that ask for sizes in pixels get it, and one that
   * asked to hear of its size (mode 2048) gets a reply when it changes. Until the first call such
   * questions stay unanswered.
   */
  setCellSize(width: number, height: number): void {
    const terminal = this.assertAlive("setCellSize");
    if (width === this.cellWidth && height === this.cellHeight) return;
    terminal.setCellSize(width, height);
    this.cellWidth = width;
    this.cellHeight = height;
  }

  /**
   * Replaces the default colors: a color that `colors` leaves out goes back to the built-in one. The
   * colors that the program set stay. A program that asked for it (mode 2031) gets a reply when the
   * background changes between dark and light.
   */
  setColors(colors: VtTerminalColors): void {
    const terminal = this.assertAlive("setColors");
    validateWasmTerminalConfig(colors);
    this.invalidate();
    terminal.setColors(...packedColors(colors));
  }

  /**
   * Releases the WebAssembly memory of the terminal. Calling it again does nothing; other calls
   * throw afterwards.
   */
  free(): void {
    const terminal = this.terminal;
    if (!terminal) return;
    this.terminal = null;
    this.invalidate();
    this.rowCells.length = 0;
    this.rowRevisions.length = 0;
    terminal.free();
  }

  /**
   * The images on the screen and in the scrollback, lowest `z` first, and after them those of placeholder
   * cells, with `z` -1, which are listed for the screen only. Rows count from the top of the
   * screen, so those of the scrollback are negative. Places and sizes can be fractions of a cell once
   * `setCellSize()` was called. Empty unless `imageStorageLimit` is set.
   */
  getGraphicsPlacements(): GraphicsPlacement[] {
    const words = this.assertAlive("getGraphicsPlacements").imagePlacements();
    const placements: GraphicsPlacement[] = [];
    const { cellWidth, cellHeight } = this;
    for (let at = 0; at < words.length; at += IMAGE_PLACEMENT_WORDS) {
      const [id, , , cols, rows, left, top, width, height, x, y, w, h] = Uint32Array.from(
        words.subarray(at, at + IMAGE_PLACEMENT_WORDS),
      );
      const [col, row, z] = [words[at + 1], words[at + 2], words[at + 13]];
      // Before the first `setCellSize()` the engine knows cells only.
      const sized = width !== 0 && height !== 0;
      placements.push({
        image_id: id,
        col: sized ? col + left / cellWidth : col,
        row: sized ? row + top / cellHeight : row,
        cols: sized ? width / cellWidth : cols,
        rows: sized ? height / cellHeight : rows,
        z,
        src: [x, y, w, h],
      });
    }
    return placements;
  }

  /** A number that changes with the pixels of an image, or null when the image is not stored. */
  getImageRevision(id: number): number | null {
    return this.assertAlive("getImageRevision").imageInfo(id)?.revision ?? null;
  }

  /**
   * What an image shows now: four bytes for each pixel, red, green, blue and alpha. `data` is a view of
   * the engine's memory and valid until the next call of any terminal. Null when the image is not
   * stored.
   */
  getImagePixels(
    id: number,
  ): { width: number; height: number; data: Uint8ClampedArray<ArrayBuffer> } | null {
    return this.assertAlive("getImagePixels").imagePixels(id) ?? null;
  }

  /**
   * Moves the animated images on to `now`, in milliseconds of a clock such as `performance.now()`.
   * Returns the milliseconds until the next picture is due, or null while nothing moves.
   */
  advanceImages(now: number): number | null {
    const delay = this.assertAlive("advanceImages").advanceImages(now) ?? null;
    // The last picture of an animation has a delay, too.
    if (delay !== null) this.damage = undefined;
    return delay;
  }

  /** Brings the render state up to date; repeated calls between mutations are free. */
  update(): DirtyState {
    const terminal = this.assertAlive("update");
    if (this.damage === undefined) {
      this.damage = terminal.update() as DirtyState;
      if (this.damage === DirtyState.FULL) this.rowsMayHaveMoved = true;
    }
    return this.damage;
  }

  /**
   * Cursor position, visibility, blinking and style. `followsDefaults` is true while the program
   * has not chosen a cursor style.
   */
  getCursor(): RenderStateCursor {
    const terminal = this.assertAlive("getCursor");
    this.update();
    const style = terminal.cursorStyle();
    return {
      x: terminal.cursorX(),
      y: terminal.cursorY(),
      viewportX: terminal.cursorX(),
      viewportY: terminal.cursorY(),
      visible: terminal.cursorVisible(),
      blinking: terminal.cursorBlinking(),
      followsDefaults: terminal.cursorFollowsDefaults(),
      style: style === 1 ? "underline" : style === 2 ? "bar" : "block",
    };
  }

  /** Default foreground and background colors, and the cursor color when one is set. */
  getColors(): RenderStateColors {
    const terminal = this.assertAlive("getColors");
    this.update();
    const cursor = terminal.cursorColor();
    return {
      foreground: rgb(terminal.foregroundColor()),
      background: rgb(terminal.backgroundColor()),
      cursor: cursor === undefined ? null : rgb(cursor),
    };
  }

  /** @internal The caller frees the packer. */
  createRowPacker(): RowPacker {
    return this.assertAlive("createRowPacker").view();
  }

  /** @internal The number of the terminal for a surface. */
  number(): number {
    return this.assertAlive("number").number();
  }

  /** The cursor color that the program set, or `null`. */
  getCursorColorOverride(): RGB | null {
    const terminal = this.assertAlive("getCursorColorOverride");
    this.update();
    const override = terminal.cursorColorOverride();
    return override === undefined ? null : rgb(override);
  }

  /** Kitty keyboard protocol flags that the program has set. */
  getKittyKeyboardFlags(): number {
    return this.assertAlive("getKittyKeyboardFlags").kittyKeyboardFlags();
  }

  /**
   * How the program wants its keys, for `KeyEncoder.setOptions()`: bit `n` is the option `n` of
   * `KeyEncoderOption`, and the Kitty keyboard flags begin at bit 8.
   */
  getKeyOptions(): number {
    return this.assertAlive("getKeyOptions").keyOptions();
  }

  /** OSC 133 mark of a screen row: 0 for none, 1 for a prompt, 2 for the continuation of one. */
  getRowSemantic(row: number): number {
    return this.assertAlive("getRowSemantic").rowSemantic(row);
  }

  /** OSC 133 mark of a scrollback row, offset zero is the oldest. See `getRowSemantic`. */
  getScrollbackRowSemantic(offset: number): number {
    return this.assertAlive("getScrollbackRowSemantic").scrollbackRowSemantic(offset);
  }

  /** Unicode version of the character width tables. */
  getUnicodeVersion(): string {
    this.assertAlive("getUnicodeVersion");
    return generatedUnicodeVersion();
  }

  /** Bells received since the last call. The call resets the count. */
  takeBellCount(): number {
    return this.assertAlive("takeBellCount").takeBellCount();
  }

  /**
   * The oldest title that the program set and that no call has taken yet, or `null`. The last 64 titles
   * wait here; older ones are dropped.
   */
  takeTitle(): string | null {
    return this.assertAlive("takeTitle").takeTitle() ?? null;
  }

  /**
   * Which requests of the program for the clipboard (OSC 52) `takeEvent()` returns: texts to put there
   * (`write`), and questions for what it holds (`read`). Both are off in a new terminal.
   */
  setClipboardAccess(access: { write?: boolean; read?: boolean }): void {
    this.assertAlive("setClipboardAccess").setClipboard(
      access.write === true,
      access.read === true,
    );
  }

  /**
   * Whether the program runs behind a pseudoconsole of Windows (ConPTY). A resize then leaves the
   * scrollback where it is, and `getKeyOptions()` asks for keys as Windows records while the console wants
   * them (mode 9001). Off in a new terminal.
   */
  setWindowsPty(on: boolean): void {
    this.assertAlive("setWindowsPty").setWindowsPty(on);
  }

  /**
   * Which notifications of Kitty (OSC 99) `takeEvent()` returns: none without `notifications`, which says what
   * the page can do with them. `unknownSequences` is how many bytes of an OSC or APC sequence that the engine
   * doesn't handle it returns. Both are off in a new terminal.
   */
  setReportedEvents(reported: {
    notifications?: IKittyNotificationSupport;
    unknownSequences?: number;
  }): void {
    const support = reported.notifications;
    let bits = support ? 1 : 0;
    NOTIFICATION_SUPPORT.forEach((name, i) => {
      if (support?.[name]) bits |= 2 << i;
    });
    this.assertAlive("setReportedEvents").setEvents(bits, reported.unknownSequences ?? 0);
  }

  /** Tells the program of a click on its notification, or on its button from 1 on. */
  notificationActivated(id: string, button = 0): void {
    this.assertAlive("notificationActivated").notificationActivated(id, button);
  }

  /** Tells the program that its notification is gone. */
  notificationClosed(id: string): void {
    this.assertAlive("notificationClosed").notificationClosed(id);
  }

  /**
   * Makes the scrollback take less memory without changing what it holds, at most 1,024 rows in a call.
   * Returns whether there is more to do. Call it until it returns `false` once there was no output for a
   * few seconds; `Terminal` does.
   */
  compactScrollback(): boolean {
    return this.assertAlive("compactScrollback").compactScrollback();
  }

  /**
   * The oldest event that no call has taken yet, or `null`. The newest 64 wait here, and at most
   * 16 MiB of them.
   */
  takeEvent(): VtTerminalEvent | null {
    return this.assertAlive("takeEvent").takeEvent() ?? null;
  }

  /**
   * Answers a "clipboard-read" event; `readResponse()` then has the reply. An empty text refuses, and a
   * text of more than about 780,000 bytes counts as one.
   */
  answerClipboard(request: VtClipboardRead, text: string): void {
    this.assertAlive("answerClipboard").answerClipboard(request, text);
  }

  /** Whether row `y` changed since the last `markClean()`. */
  isRowDirty(y: number): boolean {
    const terminal = this.assertAlive("isRowDirty");
    this.update();
    return terminal.rowDirty(y);
  }

  /** Clears the change marks. The next `update()` reports only changes after this call. */
  markClean(): void {
    const terminal = this.assertAlive("markClean");
    this.update();
    terminal.markClean();
    this.damage = DirtyState.NONE;
  }

  /** Flat viewport snapshot. Cell objects can be shared and must not be mutated. */
  getViewport(): TerminalCell[] {
    if (this.viewport) return this.viewport;
    const rows = this.syncRows("getViewport");
    const viewport: TerminalCell[] = new Array(this._rows * this._cols);
    let index = 0;
    for (const row of rows) for (const cell of row) viewport[index++] = cell;
    return (this.viewport = viewport);
  }

  /** The row's cells. Shared with other readers until the row changes: do not mutate. */
  getLine(y: number): TerminalCell[] | null {
    this.assertAlive("getLine");
    if (y < 0 || y >= this._rows) return null;
    return this.syncRows("getLine")[y];
  }

  /** @internal The same as `getLine`, but other rows that changed stay unread. */
  readRow(y: number): TerminalCell[] | null {
    const terminal = this.assertAlive("readRow");
    if (y < 0 || y >= this._rows) return null;
    if (!this.stale) return this.rowCells[y];
    this.update();
    const revision = terminal.rowRevision(y);
    if (this.rowRevisions[y] !== revision || this.rowCells[y].length !== this._cols) {
      this.rowCells[y] = this.decodeRow(terminal, y);
      this.rowRevisions[y] = revision;
    }
    return this.rowCells[y];
  }

  /** Whether anything changed since the last `markClean()`. */
  isDirty(): boolean {
    return this.update() !== DirtyState.NONE;
  }

  /** Whether every row changed, so the whole screen must be painted again. */
  needsFullRedraw(): boolean {
    return this.update() === DirtyState.FULL;
  }

  /** Same as `markClean()`. */
  clearDirty(): void {
    this.markClean();
  }

  /** Whether the alternate screen is active. */
  isAlternateScreen(): boolean {
    return this.assertAlive("isAlternateScreen").alternateScreen();
  }

  /** Whether bracketed paste (mode 2004) is on. */
  hasBracketedPaste(): boolean {
    return this.getMode(2004, false);
  }

  /** Whether focus reporting (mode 1004) is on. */
  hasFocusEvents(): boolean {
    return this.getMode(1004, false);
  }

  /** Whether the program asked for mouse events. */
  hasMouseTracking(): boolean {
    return this.assertAlive("hasMouseTracking").mouseTracking();
  }

  /** Grid size of the terminal. */
  getDimensions(): { cols: number; rows: number } {
    this.assertAlive("getDimensions");
    return { cols: this._cols, rows: this._rows };
  }

  /** Rows in the scrollback history. */
  getScrollbackLength(): number {
    return this.assertAlive("getScrollbackLength").scrollbackLength();
  }

  /**
   * Absolute number of the oldest row of the history. A row keeps its number while the terminal
   * scrolls; a resize that rewraps text and a restored snapshot give the rows new numbers.
   */
  getFirstRow(): number {
    return this.assertAlive("getFirstRow").firstRow();
  }

  private readScrollbackEntry(offset: number): { cells: TerminalCell[] | null; wrapped: boolean } {
    const terminal = this.assertAlive("getScrollbackLine");
    const history = (this.history ??= new Map<
      number,
      { cells: TerminalCell[] | null; wrapped: boolean }
    >());
    const cached = history.get(offset);
    if (cached !== undefined) {
      history.delete(offset);
      history.set(offset, cached);
      return cached;
    }
    this.update();
    const count = terminal.packScrollbackRow(offset);
    if (count > this._cols) {
      throw new Error(`WASM scrollback row returned ${count} cells; maximum is ${this._cols}`);
    }
    const cells = count === 0 ? null : decodeCells(terminal.cellBuffer(), count);
    const entry = { cells, wrapped: count > 0 && terminal.packedScrollbackWrapped() };
    // A few screens of history: scrolling back re-reads only rows it has not shown yet.
    if (history.size >= Math.max(256, 4 * this._rows)) history.delete(history.keys().next().value!);
    history.set(offset, entry);
    return entry;
  }

  /** Shared read-only history cells, or null outside the retained history. */
  getScrollbackLine(offset: number): TerminalCell[] | null {
    return this.readScrollbackEntry(offset).cells;
  }

  /**
   * Whether the scrollback row at `offset` continues the row before it. Offset zero is the
   * oldest row.
   */
  isScrollbackRowWrapped(offset: number): boolean {
    return this.readScrollbackEntry(offset).wrapped;
  }

  /** Whether screen row `row` continues the row before it. */
  isRowWrapped(row: number): boolean {
    const terminal = this.assertAlive("isRowWrapped");
    this.update();
    return terminal.rowWrapped(row);
  }

  /** URI of the OSC 8 hyperlink with this id, or `null`. */
  getHyperlinkUri(id: number): string | null {
    return this.assertAlive("getHyperlinkUri").hyperlinkUri(id) ?? null;
  }

  /** Whether the terminal has a reply for the program, such as an answer to a query. */
  hasResponse(): boolean {
    return this.assertAlive("hasResponse").hasResponse();
  }

  /**
   * Takes the next piece of the pending reply (at most 259 bytes) as text, or `null` when none waits.
   * Call again for the rest.
   */
  readResponse(): string | null {
    const bytes = this.assertAlive("readResponse").readResponse();
    return bytes.byteLength === 0 ? null : new TextDecoder().decode(bytes);
  }

  /** Whether a mode is set: a DEC private mode, or an ANSI mode when `isAnsi` is true. */
  getMode(mode: number, isAnsi: boolean = false): boolean {
    return this.assertAlive("getMode").mode(mode, isAnsi);
  }

  /** Code points of the grapheme cluster at a screen cell, or `null` when the cell has none. */
  getGrapheme(row: number, col: number): number[] | null {
    const terminal = this.assertAlive("getGrapheme");
    this.update();
    const values = terminal.grapheme(row, col);
    return values.byteLength === 0 ? null : Array.from(values);
  }

  /** Text of the grapheme cluster at a screen cell. A space when the cell has no code points. */
  getGraphemeString(row: number, col: number): string {
    const terminal = this.assertAlive("getGraphemeString");
    this.update();
    return graphemeString(terminal.grapheme(row, col));
  }

  /** Code points of the grapheme cluster at a scrollback cell, or `null` when the cell has none. */
  getScrollbackGrapheme(offset: number, col: number): number[] | null {
    const values = this.assertAlive("getScrollbackGrapheme").scrollbackGrapheme(offset, col);
    return values.byteLength === 0 ? null : Array.from(values);
  }

  /**
   * Text of the grapheme cluster at a scrollback cell. A space when the cell has no code points.
   */
  getScrollbackGraphemeString(offset: number, col: number): string {
    return graphemeString(
      this.assertAlive("getScrollbackGraphemeString").scrollbackGrapheme(offset, col),
    );
  }

  /**
   * Serialized terminal state, including the size. `restoreSnapshot()` loads it. With `images` it has
   * the images, too, as plain pixels; versions before 0.2.0 refuse one that has some. Throws
   * when it would be larger than 128 MiB.
   */
  snapshot(options: { images?: boolean } = {}): Uint8Array {
    return this.assertAlive("snapshot").snapshot(options.images);
  }

  /**
   * Replaces the state with a snapshot from `snapshot()`. Throws, and leaves the terminal
   * unchanged, when the bytes are not a valid snapshot.
   */
  restoreSnapshot(bytes: Uint8Array): void {
    const terminal = this.assertAlive("restoreSnapshot");
    this.invalidate();
    terminal.restoreSnapshot(bytes);
    // Revisions restart with the restored render state.
    this.rowCells = [];
    this.rowRevisions = [];
    this._cols = terminal.columns();
    this._rows = terminal.rows();
  }

  private assertAlive(operation: string): GeneratedTerminal {
    if (!this.terminal) throw new Error(`VtTerminal.${operation}() called after free()`);
    return this.terminal;
  }

  private invalidate(): void {
    this.stale = true;
    this.damage = undefined;
    this.viewport = undefined;
    if (this.history?.size) this.history.clear();
  }

  private decodeRow(terminal: GeneratedTerminal, y: number): TerminalCell[] {
    const count = terminal.packRow(y);
    if (count !== this._cols) {
      throw new Error(`WASM row ${y} returned ${count} cells; expected ${this._cols}`);
    }
    return decodeCells(terminal.cellBuffer(), count);
  }

  /** Decodes only rows whose content revision changed since the last read. */
  private syncRows(operation: string): TerminalCell[][] {
    const terminal = this.assertAlive(operation);
    if (!this.stale) return this.rowCells;
    this.update();
    const rows = this.rowCells;
    let previous: Map<number, TerminalCell[]> | undefined;
    if (this.rowsMayHaveMoved && rows.length) {
      previous = new Map();
      for (let y = 0; y < rows.length; y++) previous.set(this.rowRevisions[y], rows[y]);
    }
    for (let y = 0; y < this._rows; y++) {
      const revision = terminal.rowRevision(y);
      if (this.rowRevisions[y] === revision && rows[y].length === this._cols) continue;
      let cells = previous?.get(revision);
      if (!cells || cells.length !== this._cols) cells = this.decodeRow(terminal, y);
      rows[y] = cells;
      this.rowRevisions[y] = revision;
    }
    this.rowRevisions.length = this._rows;
    rows.length = this._rows;
    this.rowsMayHaveMoved = false;
    this.stale = false;
    return rows;
  }
}

/** Terminals of one size that are written and read together. */
export class VtTerminalGroup {
  private group: WasmTerminalGroup | null;

  static {
    createVtTerminalGroupInternal = (group) => new VtTerminalGroup(group);
  }

  private constructor(group: WasmTerminalGroup) {
    this.group = group;
  }

  /** Terminal `i` receives `data` from `offsets[i]` to `offsets[i + 1]`. */
  write(data: Uint8Array, offsets: Uint32Array): void {
    this.assertAlive("write").write(data, offsets);
  }

  /**
   * The rows that changed since the last call. `ids` has an entry for every cell, terminal by
   * terminal and row by row: zero where the row is unchanged, otherwise `n` for a cell that looks
   * like `cells[n - 1]`.
   */
  read(): { ids: Uint32Array; cells: TerminalCell[] } {
    const group = this.assertAlive("read");
    const count = group.read();
    return { ids: group.ids(), cells: decodeCells(group.cellBuffer(), count) };
  }

  /** @internal The number of terminal `i` for a surface. */
  number(i: number): number {
    return this.assertAlive("number").number(i);
  }

  /** The state of terminal `i`, for `VtTerminal.restoreSnapshot`. */
  snapshot(terminal: number): Uint8Array {
    return this.assertAlive("snapshot").snapshot(terminal);
  }

  /** Frees all terminals of the group. A second call does nothing; the other methods throw from now on. */
  free(): void {
    this.group?.free();
    this.group = null;
  }

  private assertAlive(operation: string): WasmTerminalGroup {
    if (!this.group) throw new Error(`VtTerminalGroup.${operation}() called after free()`);
    return this.group;
  }
}

/** Decodes the packed cells the facade just wrote at `address`. */
function decodeCells(address: number, count: number): TerminalCell[] {
  const words = wasmWords();
  const cells: TerminalCell[] = new Array(count);
  for (let index = 0, at = address >>> 2; index < count; index++, at += CELL_WORDS) {
    // Empty space and repeated glyphs often cover long spans. The
    // renderer only reads these snapshots, including decorations, link
    // identities and the bits distinguishing explicit and default colors.
    const prev = at - CELL_WORDS;
    if (
      index > 0 &&
      words[at] === words[prev] &&
      words[at + 1] === words[prev + 1] &&
      words[at + 2] === words[prev + 2] &&
      words[at + 3] === words[prev + 3] &&
      words[at + 4] === words[prev + 4] &&
      words[at + 5] === words[prev + 5]
    ) {
      cells[index] = cells[index - 1];
      continue;
    }
    const paint = words[at + 1];
    const background = words[at + 2];
    const shape = words[at + 3];
    const link = words[at + 4];
    const tail = words[at + 5];
    cells[index] = {
      codepoint: words[at],
      fg_r: paint & 0xff,
      fg_g: (paint >>> 8) & 0xff,
      fg_b: (paint >>> 16) & 0xff,
      bg_r: paint >>> 24,
      bg_g: background & 0xff,
      bg_b: (background >>> 8) & 0xff,
      flags: background >>> 16,
      width: shape & 0xff,
      grapheme_len: (shape >>> 8) & 0xff,
      hyperlink_id: ((shape >>> 16) | (link << 16)) >>> 0,
      ul_r: (link >>> 16) & 0xff,
      ul_g: link >>> 24,
      ul_b: tail & 0xff,
      fg_is_default: (tail & 0x100) !== 0,
      bg_is_default: (tail & 0x200) !== 0,
      ul_colored: (tail & 0x400) !== 0,
    };
  }
  return cells;
}

/** IStateSource backed by the in-process WASM terminal. */
export class WasmStateSource implements IStateSource, PackedSource {
  private renderInvalidatedListeners: Array<() => void> = [];
  private readonly bitmaps: ImageBitmaps;

  /** Reads `term`, which stays with its owner: `dispose()` does not free it. */
  constructor(private readonly term: VtTerminal) {
    this.bitmaps = new ImageBitmaps(term);
  }

  /**
   * Calls `listener` when `sync()` finds changes. The returned handle removes the listener when
   * disposed.
   */
  onRenderInvalidated(listener: () => void): { dispose(): void } {
    this.renderInvalidatedListeners.push(listener);
    let active = true;
    return {
      dispose: () => {
        if (!active) return;
        active = false;
        const index = this.renderInvalidatedListeners.indexOf(listener);
        if (index >= 0) this.renderInvalidatedListeners.splice(index, 1);
      },
    };
  }

  /**
   * Brings the state up to date with the terminal and returns what changed. Render listeners are
   * called when anything changed.
   */
  sync(): DirtyState {
    const dirty = this.term.update();
    if (dirty !== DirtyState.NONE) {
      for (const listener of [...this.renderInvalidatedListeners]) {
        try {
          listener();
        } catch (error) {
          console.error("[WasmStateSource] invalidation listener failed", error);
        }
      }
    }
    return dirty;
  }

  /** Grid size. */
  getDimensions(): { cols: number; rows: number } {
    return this.term.getDimensions();
  }

  /** Cursor position, visibility, blinking and style. */
  getCursor(): {
    x: number;
    y: number;
    visible: boolean;
    blinking: boolean;
    followsDefaults?: boolean;
    style: "block" | "bar" | "underline";
  } {
    return this.term.getCursor();
  }

  /** Cells of screen row `y`, or `null` when `y` is out of range. */
  getLine(y: number): TerminalCell[] | null {
    return this.term.getLine(y);
  }

  /** @internal Cells of the screen row `y` for a picture whose other rows are packed. */
  readRow(y: number): TerminalCell[] | null {
    return this.term.readRow(y);
  }

  /** Text of the grapheme cluster at a screen cell. */
  getGraphemeString(row: number, col: number): string {
    return this.term.getGraphemeString(row, col);
  }

  /** Whether screen row `y` changed since the last `clearDirty()`. */
  isRowDirty(y: number): boolean {
    return this.term.isRowDirty(y);
  }

  /** Whether the whole screen changed, so it must be painted again. */
  needsFullRedraw(): boolean {
    return this.term.needsFullRedraw();
  }

  /** Clears the change marks. See `VtTerminal.markClean()`. */
  clearDirty(): void {
    this.term.clearDirty();
  }

  /** Rows in the scrollback history. */
  getScrollbackLength(): number {
    return this.term.getScrollbackLength();
  }

  /** Cells of a scrollback row; offset zero is the oldest. `null` outside the history. */
  getScrollbackLine(offset: number): TerminalCell[] | null {
    return this.term.getScrollbackLine(offset);
  }

  /**
   * Same as `getScrollbackLine()`: the whole history is in memory, so nothing has to be fetched.
   */
  peekScrollbackLine(offset: number): TerminalCell[] | null {
    return this.term.getScrollbackLine(offset);
  }

  /** Resolves at once, because the whole history is in memory. */
  prefetchScrollback(): Promise<void> {
    return Promise.resolve();
  }

  /** @internal The caller frees the packer. */
  createRowPacker(): RowPacker {
    return this.term.createRowPacker();
  }

  /** The images to draw, see `VtTerminal.getGraphicsPlacements()`. A renderer asks once per frame. */
  getGraphicsPlacements(): readonly GraphicsPlacement[] {
    this.bitmaps.begin();
    return this.term.getGraphicsPlacements();
  }

  /**
   * The bitmap of an image, another one when its pixels changed. It is closed when two frames in a row
   * did not ask for it. Null when the image is not stored, and without `OffscreenCanvas`.
   */
  getGraphicsImage(imageId: number): ImageBitmap | null {
    return this.bitmaps.get(imageId);
  }

  /** See `VtTerminal.advanceImages()`. */
  advanceImages(now: number): number | null {
    return this.term.advanceImages(now);
  }

  /** Drops the render listeners and the bitmaps. The terminal is not freed; its owner frees it. */
  dispose(): void {
    this.renderInvalidatedListeners = [];
    this.bitmaps.dispose();
  }

  /** Text of the grapheme cluster at a scrollback cell. */
  getScrollbackGraphemeString(offset: number, col: number): string {
    return this.term.getScrollbackGraphemeString(offset, col);
  }

  /** Whether screen row `y` continues the row before it. */
  isRowWrapped(y: number): boolean {
    return this.term.isRowWrapped(y);
  }

  /** Whether the scrollback row at `offset` continues the row before it. */
  isScrollbackRowWrapped(offset: number): boolean {
    return this.term.isScrollbackRowWrapped(offset);
  }

  /** OSC 133 mark of a screen row: 0 for none, 1 for a prompt, 2 for the continuation of one. */
  getRowSemantic(y: number): number {
    return this.term.getRowSemantic(y);
  }

  /** OSC 133 mark of a scrollback row; offset zero is the oldest. */
  getScrollbackRowSemantic(offset: number): number {
    return this.term.getScrollbackRowSemantic(offset);
  }

  /** The cursor color that the program set, or `null`. */
  getCursorColorOverride(): RGB | null {
    return this.term.getCursorColorOverride();
  }

  /** Kitty keyboard protocol flags. Same as `getKittyKeyboardFlags()`. */
  getKittyFlags(): number {
    return this.term.getKittyKeyboardFlags();
  }

  /** Kitty keyboard protocol flags that the program has set. */
  getKittyKeyboardFlags(): number {
    return this.term.getKittyKeyboardFlags();
  }

  /** How the program wants its keys, see `VtTerminal.getKeyOptions()`. */
  getKeyOptions(): number {
    return this.term.getKeyOptions();
  }

  /** URI of the OSC 8 hyperlink at a screen cell, or `null`. */
  getHyperlinkUri(row: number, col: number): string | null {
    const scrollbackLength = this.term.isAlternateScreen() ? 0 : this.term.getScrollbackLength();
    if (row < scrollbackLength) return this.getScrollbackHyperlinkUri(row, col);
    const cell = this.term.getLine(row - scrollbackLength)?.[col];
    return !cell || cell.hyperlink_id === 0 ? null : this.term.getHyperlinkUri(cell.hyperlink_id);
  }

  /** URI of the OSC 8 hyperlink at a scrollback cell, or `null`. */
  getScrollbackHyperlinkUri(offset: number, col: number): string | null {
    const cell = this.term.getScrollbackLine(offset)?.[col];
    return !cell || cell.hyperlink_id === 0 ? null : this.term.getHyperlinkUri(cell.hyperlink_id);
  }

  /** URI of the OSC 8 hyperlink with this id, or `null` for id 0. */
  getHyperlinkUriById(id: number): string | null {
    return id === 0 ? null : this.term.getHyperlinkUri(id);
  }

  /** Default foreground and background colors. */
  getColors(): { foreground: RGB; background: RGB } {
    return this.term.getColors();
  }

  /** Whether a mode is set: a DEC private mode, or an ANSI mode when `isAnsi` is true. */
  getMode(mode: number, isAnsi: boolean): boolean {
    return this.term.getMode(mode, isAnsi);
  }

  /** Whether the alternate screen is active. */
  isAlternateScreen(): boolean {
    return this.term.isAlternateScreen();
  }

  /** Whether the program asked for mouse events. */
  hasMouseTracking(): boolean {
    return this.term.hasMouseTracking();
  }

  /** Whether the program asked for button-motion (1002) or any-motion (1003) mouse events. */
  hasButtonMotionMouse(): boolean {
    return this.term.getMode(1002, false) || this.term.getMode(1003, false);
  }

  /** Whether the program asked for any-motion mouse events (1003). */
  hasAnyMotionMouse(): boolean {
    return this.term.getMode(1003, false);
  }

  /** Whether only the X10 mouse mode (9) is on. */
  isX10Mouse(): boolean {
    return (
      this.term.getMode(9, false) &&
      !(
        this.term.getMode(1000, false) ||
        this.term.getMode(1002, false) ||
        this.term.getMode(1003, false)
      )
    );
  }

  /** Whether bracketed paste (mode 2004) is on. */
  hasBracketedPaste(): boolean {
    return this.term.hasBracketedPaste();
  }

  /** Whether focus reporting (mode 1004) is on. */
  hasFocusEvents(): boolean {
    return this.term.hasFocusEvents();
  }
}
