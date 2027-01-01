/** Encodes key events the way the legacy, `modifyOtherKeys` and Kitty protocols or a Windows console ask for. */
export class WasmKeyEncoder {
  free(): void;
  [Symbol.dispose](): void;
  encode(
    action: number,
    key: number,
    modifiers: number,
    consumedModifiers: number,
    composing: boolean,
    utf8: string,
    unshiftedCodepoint: number,
  ): Uint8Array;
  setOption(option: number, value: number): void;
  /** Sets all options: bit `n` is option `n`, and the Kitty flags begin at bit 8. */
  setOptions(options: number): void;
}

/** A question for the clipboard. `code` and `end` are for the answer. */
export interface WasmClipboardRead {
  type: "clipboard-read";
  /** "c" for the clipboard, "p" for the primary selection, "s" for the selection. */
  selection: "c" | "p" | "s";
  code: number;
  end: number;
}

/** What a notification of Kitty (OSC 99) has besides its texts. */
export interface WasmKittyNotification {
  /** Letters, digits and `-_+.`, or empty. */
  id: string;
  /** Name of the program. */
  application: string;
  /** Labels of the buttons; the first has the number 1. */
  buttons: string[];
  /** What kind of notification it is, in the words of the program. */
  kinds: string[];
  /** Names of icons, the best first: a program, or one such as `error`, `warning`, `info` or `question`. */
  icons: string[];
  /** `system` for the usual sound, `silent` for none, or another name. */
  sound: string;
  /** When to show it: always, while the terminal has no focus, or while it can't be seen either. */
  occasion: "always" | "unfocused" | "invisible";
  urgency: "low" | "normal" | "critical";
  /** After how many milliseconds to close it. 0 means never, and `null` leaves it to the system. */
  expiresAfter: number | null;
  /** A click brings the terminal to the front. */
  focusOnClick: boolean;
  /** The program waits for `notificationActivated` and for `notificationClosed`. */
  reportClick: boolean;
  reportClose: boolean;
}

/** What the program told the terminal, see `WasmTerminal.takeEvent`. */
export type WasmTerminalEvent =
  | { type: "notification"; title: string; body: string; kitty?: WasmKittyNotification }
  | { type: "notification-close"; id: string }
  | {
      type: "unknown-sequence";
      kind: "osc" | "apc";
      content: string;
      truncated: boolean;
      terminator: string;
    }
  /** 0 ended, also by a reset, 1 running, 2 failed, 3 running without a known end, 4 paused; `value` is a percentage. */
  | { type: "progress"; state: number; value: number | null }
  | { type: "directory"; uri: string }
  | { type: "clipboard-write"; selection: "c" | "p" | "s"; text: string }
  | WasmClipboardRead;

/**
 * One terminal. All terminals of a page live in the memory of one module, and the live terminals
 * and groups together may hold at most 2^30 scrollback cells (rows times columns); a constructor,
 * a resize or a restore that would exceed that throws. Output and new terminals throw while the
 * module's memory is above 3 GiB. Numbers that name a row, a column or an id must be integers from
 * 0 to 2^32 - 1, or the call throws a RangeError.
 *
 * An internal error (a trap) starts a new module instance. The terminals and groups of the old
 * instance then throw "terminal was lost" on every call, and `free()` only releases their handle;
 * terminals made afterwards work as usual.
 */
export class WasmTerminal {
  /**
   * Colors are `0xRRGGBB`; `0xffffffff` keeps the default, also in `palette`, which has at most 16
   * entries. `imageBytes` is how many bytes of images each of the two screens keeps, at most
   * 160,000,000. With 0, the default, image commands are ignored.
   */
  constructor(
    columns: number,
    rows: number,
    scrollbackLimit: number,
    foreground: number,
    background: number,
    cursor: number,
    palette: Uint32Array,
    imageBytes?: number,
  );
  free(): void;
  [Symbol.dispose](): void;
  abiVersion(): number;
  alternateScreen(): boolean;
  backgroundColor(): number;
  /** Byte address in the module's memory of the row that was packed last. */
  cellBuffer(): number;
  cellBytes(): number;
  columns(): number;
  cursorBlinking(): boolean;
  cursorColor(): number | undefined;
  /** The OSC 12 color that the program set, or undefined while there is none. */
  cursorColorOverride(): number | undefined;
  cursorFollowsDefaults(): boolean;
  /** 0 block, 1 underline, 2 bar. */
  cursorStyle(): number;
  cursorVisible(): boolean;
  cursorX(): number;
  cursorY(): number;
  foregroundColor(): number;
  grapheme(row: number, column: number): Uint32Array;
  hasResponse(): boolean;
  hyperlinkUri(id: number): string | undefined;
  /** How the program wants its keys, for `WasmKeyEncoder.setOptions`. */
  keyOptions(): number;
  /** Active Kitty keyboard flags of the shown screen, zero for legacy input. */
  kittyKeyboardFlags(): number;
  /** The bells since the last call. */
  takeBellCount(): number;
  /** The oldest title that the program set and that was not taken yet, or undefined. */
  takeTitle(): string | undefined;
  /**
   * Which requests of the program for the clipboard (OSC 52) become events: texts to put there, and
   * questions for what it holds. Both are off in a new terminal.
   */
  setClipboard(write: boolean, read: boolean): void;
  /**
   * For a program behind a pseudoconsole of Windows (ConPTY): a resize leaves the scrollback where it is, and
   * `keyOptions()` asks for keys as records while mode 9001 is on. Off in a new terminal.
   */
  setWindowsPty(on: boolean): void;
  /**
   * Which notifications of Kitty (OSC 99) become events: 0 for none, or 1 plus 2 for clicks that are
   * reported, 4 for closing that is reported, 8 for `occasion`, 16 for buttons, 32 for sounds, 64 for
   * urgency and 128 for `expiresAfter`. Programs hear of it when they ask. `unknownBytes` is how much of an
   * OSC or APC sequence that the engine doesn't handle becomes an event; 0 for none. Both are off in a new
   * terminal.
   */
  setEvents(notifications: number, unknownBytes: number): void;
  /** Tells the program of a click on its notification, or on its button from 1 on. */
  notificationActivated(id: string, button: number): void;
  /** Tells the program that its notification is gone. */
  notificationClosed(id: string): void;
  /**
   * Makes the scrollback take less memory without changing it, at most 1,024 rows in a call. Returns
   * whether there is more to do.
   */
  compactScrollback(): boolean;
  /**
   * The oldest event that was not taken yet, or undefined. The newest 64 wait, and at most 16 MiB of
   * them.
   */
  takeEvent(): WasmTerminalEvent | undefined;
  /** Answers a `clipboard-read` event. An empty text refuses, and so does one that is too long. */
  answerClipboard(request: WasmClipboardRead, text: string): void;
  /** Everything up to the last `update()` has been drawn. */
  markClean(): void;
  mode(value: number, ansi: boolean): boolean;
  mouseTracking(): boolean;
  /**
   * Packs a row of the screen and returns its number of cells, zero past the last row. The cells are
   * at `cellBuffer()` until the next call into any terminal.
   */
  packRow(row: number): number;
  /** Whether the scrollback row packed last continues the line above. */
  packedScrollbackWrapped(): boolean;
  /** The prompt mark of a screen row: 0 for none, 1 for a prompt, 2 for the continuation of one. */
  rowSemantic(row: number): number;
  /** The prompt mark of a scrollback row, row zero is the oldest. See `rowSemantic`. */
  scrollbackRowSemantic(index: number): number;
  /** Packs a row of the scrollback like `packRow`; row zero is the oldest. */
  packScrollbackRow(index: number): number;
  readResponse(): Uint8Array;
  /**
   * Sets the size. Throws, with nothing changed, when the new width does not fit the scrollback
   * budget. `points`, at most 1,024 pairs of an absolute row and a column on the shown screen, move with
   * their text; the row of one whose text is gone is below `firstRow()` afterwards.
   */
  resize(columns: number, rows: number, points?: Float64Array): void;
  /**
   * What the program has to read for a click on a cell, so that the shell moves its cursor there; empty
   * when the cursor is at no prompt whose shell asked for clicks (OSC 133). `row` is an absolute number.
   */
  promptClick(row: number, column: number): Uint8Array;
  /**
   * Sets the size of a cell in pixels, at most 65,535 each. Programs that ask get it, and one that
   * turned mode 2048 on hears of the change. Until the first call questions for sizes in pixels stay
   * unanswered, and there are no Sixel images.
   */
  setCellSize(width: number, height: number): void;
  /**
   * Replaces the default colors; the arguments are those of the constructor. The colors that the
   * program set stay. A program that asked for it (mode 2031) hears of a change between a dark and a
   * light background.
   */
  setColors(foreground: number, background: number, cursor: number, palette: Uint32Array): void;
  /**
   * Takes over the cells, cursor, modes and scrollback of a snapshot, including its size, and the
   * images it has as far as the memory for images of this terminal allows, the newest first. The
   * default colors and palette stay those of this terminal, as a snapshot does not carry them.
   * Unchanged when it throws.
   */
  restoreSnapshot(snapshot: Uint8Array): void;
  /** Whether a row changed since the last `markClean()`, as of the last `update()`. */
  rowDirty(row: number): boolean;
  /**
   * A number that stays the same while the cells of the row do, also when the row moves on the
   * screen, so that a reader can keep its decoded copy. As of the last `update()`.
   */
  rowRevision(row: number): number;
  /** Whether the row continues the one above. */
  rowWrapped(row: number): boolean;
  rows(): number;
  scrollbackGrapheme(index: number, column: number): Uint32Array;
  scrollbackLength(): number;
  /**
   * Absolute number of the oldest kept row. A row keeps its number while the terminal scrolls; a resize
   * that rewraps text and a restored snapshot give the rows new numbers.
   */
  firstRow(): number;
  /**
   * The images on the screen and in the scrollback, 14 words each: image id, column, row, columns, rows,
   * offset in the first cell (x, y), size to draw (width, height), part of the image (x, y, width,
   * height) and z, lowest z first, and then those of placeholder cells, which are on the screen only.
   * Rows count from the top of the screen, so those in the scrollback are negative. Column, row and z are
   * signed; read the other words with `>>> 0`, since a program chooses them up to 32 bits.
   * Offset and sizes are in pixels of `setCellSize`; the size to draw is zero until that was called.
   * A view of the module's memory, valid until the next call.
   */
  imagePlacements(): Int32Array;
  /** Size of a stored image; `revision` changes with its pixels. Undefined when it is not stored. */
  imageInfo(id: number): { width: number; height: number; revision: number } | undefined;
  /**
   * What an image shows now as red, green, blue and alpha. `data` is a view of the module's memory, valid
   * until the next call. Undefined when the image is not stored.
   */
  imagePixels(
    id: number,
  ): { width: number; height: number; data: Uint8ClampedArray<ArrayBuffer> } | undefined;
  /**
   * Moves the animations on to `now`, in milliseconds of a clock that only goes forward. Returns the
   * milliseconds until the next frame, or undefined while nothing moves.
   */
  advanceImages(now: number): number | undefined;
  /** The state for `restoreSnapshot`, with `images` also those of both screens. Throws above 128 MiB. */
  snapshot(images?: boolean): Uint8Array;
  /** 0 nothing to draw, 1 the dirty rows, 2 everything or rows have moved. */
  update(): number;
  /** A view of the rows for one canvas; it has to be freed, too. */
  view(): WasmTerminalView;
  number(): number;
  /**
   * Writes all of `input`, at most 8 MiB per call. The module's memory is checked before every 64 KiB
   * of it, and from 1 GiB on before every 4 KiB: when that check fails the call throws, and the bytes
   * before that point have been applied.
   */
  write(input: Uint8Array): void;
}

/** What `WasmTerminalView.pack` found. Views of the module's memory, valid until the next call. */
export interface PackedView {
  /**
   * Words of requests to answer first, 0xffffffff when there is no room for another tile. Unless it
   * is zero, nothing was packed.
   */
  requests: number;
  /** The place in the buffer of the first row of the picture; the others follow in a ring. */
  first: number;
  /** For each row of the picture: bit 0 for blinking text, bit 1 for a row that has no cells. */
  flags: Uint32Array;
  /** The places that were packed, and their cells, four words each. */
  places: Uint32Array;
  cells: Uint32Array;
}

/**
 * The rows of a terminal as cells for the GPU, for one canvas. `blood/wasm/view.blood` describes the
 * words of a picture and of a cell. The terminal has to be up to date with `update()`.
 */
export class WasmTerminalView {
  private constructor();
  free(): void;
  /** Packs the rows that the buffer of the canvas does not have yet. */
  pack(picture: Uint32Array): PackedView;
  /** The requests of the last `pack`, ten words and further scalars each. */
  requests(words: number): Uint32Array;
  /**
   * Answers request number `request`: 0 for a tile, with its place, extent, page and whether it has no
   * color of its own; 1 when another kind of tile has to be tried; 2 when there is none. A request for
   * a grey takes the grey.
   */
  answer(
    request: number,
    answer: number,
    place?: number,
    extent?: number,
    page?: number,
    tint?: boolean,
  ): void;
  /** How the browser groups colors: 1 by the upper two bits of each channel, 2 by the luminance. */
  setGreyRule(rule: number): void;
  /** Forgets the tiles of a page of the glyph atlas in all terminals. */
  get dropTilePage(): (page: number) => void;
}

/** Terminals that are packed together for one canvas. */
export class WasmSurface {
  free(): void;
  set(spot: number, terminal: number, font: number, width: number, cursor: boolean): void;
  clear(spot: number): void;
  forget(): void;
  pack(): {
    requests: number;
    blinks: boolean;
    used: number;
    ranges: Uint32Array;
    spots: Uint32Array | undefined;
  };
  cells(): Uint32Array;
  requests(words: number): Uint32Array;
  answer(
    request: number,
    answer: number,
    place?: number,
    extent?: number,
    page?: number,
    tint?: boolean,
  ): void;
  setGreyRule(rule: number): void;
}

/** Terminals of one size that one call writes to or reads. */
export class WasmTerminalGroup {
  /**
   * `count` terminals (at most 16,384, and at most 4,194,304 cells in all); the other arguments are
   * those of `WasmTerminal`.
   */
  constructor(
    count: number,
    columns: number,
    rows: number,
    scrollbackLimit: number,
    foreground: number,
    background: number,
    cursor: number,
    palette: Uint32Array,
  );
  number(i: number): number;
  free(): void;
  [Symbol.dispose](): void;
  /** Terminal `i` gets `data` from `offsets[i]` to `offsets[i + 1]`. */
  write(data: Uint8Array, offsets: Uint32Array): void;
  /**
   * Reads the rows that changed since the last call. Returns how many different cells they have;
   * those are at `cellBuffer()`, and `ids()` tells where they are, until the next call into any
   * terminal.
   */
  read(): number;
  /**
   * For every cell, terminal by terminal and row by row: zero where the row is unchanged, `n` for
   * the look of cell `n - 1`. `read()` copies them, so the array stays valid across later calls.
   * Throws after `free()` and before the first `read()`.
   */
  ids(): Uint32Array;
  cellBuffer(): number;
  /** The state of terminal `i`, for `WasmTerminal.restoreSnapshot`. */
  snapshot(terminal: number): Uint8Array;
}

/** The memory of the current module instance. A trap replaces the instance. */
export function moduleMemory(): WebAssembly.Memory;

/** Version of this interface. */
export function facadeStatus(): string;

/** The Unicode version of the width and grapheme tables. */
export function unicodeVersion(): string;

export type SyncInitInput = BufferSource | WebAssembly.Module;
export type InitInput = RequestInfo | URL | Response | SyncInitInput;
export type InitOutput = WebAssembly.Exports & { readonly memory: WebAssembly.Memory };

export function initSync(source: { module: SyncInitInput } | SyncInitInput): InitOutput;

/** Loads the module once; later calls return the same instance. */
export default function init(options: {
  module_or_path: InitInput | Promise<InitInput>;
}): Promise<InitOutput>;
