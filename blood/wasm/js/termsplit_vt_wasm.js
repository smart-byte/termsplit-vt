/* @ts-self-types="./termsplit_vt_wasm.d.ts" */

const CELL_WORDS = 6;
/** What the group calls return when they refuse their arguments, see `tsvt_group_read`. */
const GROUP_REFUSED = 0xffffffff;
const MAX_COLUMNS = 4096;
const MAX_ROWS = 2048;
const MAX_GRID_CELLS = 1_048_576;
const MAX_SCROLLBACK_ROWS = 10_000_000;
/** Scrollback cells (rows times columns) that the live terminals of the module may hold at once. */
const MAX_SCROLLBACK_CELLS = 2 ** 30;
/**
 * Linear memory above this size refuses new terminals, output and cells for a surface, so that the module, which
 * can address 4 GiB, keeps room for one more call. Output is checked before each call of
 * `WRITE_CHUNK_BYTES`, which returns early after a lot of work. Such a call adds about 330 MB at most with
 * 9-byte REP units of 65,535 cells of styled scrollback, and about 880 MB with a compressed image of
 * `MAX_IMAGE_BYTES`, whose file, rows and pixels are in memory together.
 */
const MEMORY_SOFT_LIMIT = 3 * 2 ** 30;
const PAGE_BYTES = 64 * 1024;
const MAX_GROWTH_BYTES = 64 * 1024 * 1024;
const MAX_PALETTE_ENTRIES = 16;
const MAX_WRITE_BYTES = 8 * 1024 * 1024;
/** Bytes per call into the module, see `checkRoom`. */
const WRITE_CHUNK_BYTES = 4096;
/**
 * Bytes per call that writes to one terminal while the module holds less than `LARGE_CHUNK_MEMORY`. Most parts
 * of an image, of up to 4,096 characters each, then arrive whole, which the engine takes in faster. Such a call
 * adds about 1.2 GB at most with rows of `MAX_COLUMNS` cells that end in a line drawing character, and as much
 * as above with an image.
 */
const LARGE_CHUNK_BYTES = 64 * 1024;
const LARGE_CHUNK_MEMORY = 2 ** 30;
const SCRATCH_KEEP_BYTES = 16 * 1024 * 1024;
const MAX_U32 = 0xffffffff;
const MAX_POINT_VALUES = 2048;
const MAX_GROUP_CELLS = 4 * 1024 * 1024;
const MAX_GROUP_TERMINALS = 16_384;
/** What a new terminal of one cell takes. */
const GROUP_TERMINAL_BYTES = 2400;
const MAX_GROUP_WRITE_BYTES = 64 * 1024 * 1024;
const MAX_SNAPSHOT_BYTES = 128 * 1024 * 1024;
/** Up to 256 reply bytes and the rest of a character that they split. */
const RESPONSE_CHUNK_BYTES = 259;
/** No room for a reply with a longer text, so the module need not see it. */
const MAX_ANSWER_LENGTH = 1024 * 1024;
/** Bytes before the texts of an event, see `browser_event`. */
const EVENT_HEADER = 7;
/** The value of a progress event without one. */
const NO_PROGRESS = 0xff;
/** No title waits, see `browser_take_title`. */
const NO_TITLE = 0xffffffff;
/** Words before and for each row of what `tsvt_view_pack` writes, and words of a cell for the GPU. */
const VIEW_HEAD_WORDS = 3;
const VIEW_ROW_WORDS = 2;
const VIEW_CELL_WORDS = 4;
const SURFACE_CELL_BYTES = 16;
/** Words before the ranges that `tsvt_surface_pack` writes, and how it ends besides 0. */
const SURFACE_HEAD_WORDS = 6;
const SURFACE_ROOM = 1;
const SURFACE_GONE = 2;
const MAX_KEY_TEXT_BYTES = 4096;
const MAX_KEY_BYTES = 64 * 1024;
const LOST_ERROR = "terminal was lost: the module restarted after an internal error";
const NO_COLOR = 0xffffffff;
const MAX_IMAGE_BYTES = 160_000_000;
/** What `tsvt_images_tick` returns while nothing moves. */
const NO_IMAGE_DELAY = 0xffffffff;
const VERSION = "TermSplit(0.1.0)";

const STATE_ALTERNATE = 1;
const STATE_MOUSE = 2;
const STATE_CURSOR_VISIBLE = 4;
const STATE_CURSOR_BLINKING = 8;
const STATE_CURSOR_DEFAULT = 16;
const STATE_REPLIES = 32;
const STATE_CURSOR_SHAPE_SHIFT = 6;

const KEY_ERRORS = {
  [-1]: "key ordinal is invalid",
  [-2]: "key action is invalid",
  [-3]: "key modifiers are invalid",
  [-4]: "key encoding failed",
};
const KEY_TEXT_ERROR = "key text exceeds 4096 UTF-8 bytes";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

let wasm;
// Counts the instances of the module. A trap leaves its instance unusable: the module then starts a
// new one, and the terminals of the old one refuse every call.
let generation = 0;
let compiled;
// The table of terminals, as the two halves of its handle.
let low = 0;
let high = 0;
// One buffer passes everything between the two sides. It is only valid until the next call.
let scratch = 0;
let scratchBytes = 0;
let bytes = new Uint8Array(0);

// Scrollback cells of the live terminals, released with them.
let scrollbackCells = 0;
let starting;

/** Refuses an allocation of `extra` bytes that would take linear memory past the soft limit. */
function checkRoom(extra) {
  if (wasm.memory.buffer.byteLength + extra > MEMORY_SOFT_LIMIT) {
    throw new Error("module memory budget exhausted: free terminals before writing more");
  }
}

function checkMemory() {
  checkRoom(0);
}

/** Charges `cells` of scrollback to the budget; a negative number releases them. */
function adjustScrollback(cells) {
  if (cells > 0 && scrollbackCells + cells > MAX_SCROLLBACK_CELLS) {
    throw new Error(
      "scrollback budget exceeded: the live terminals hold at most 2^30 scrollback cells",
    );
  }
  scrollbackCells += cells;
}

const finalizer = (free) =>
  typeof FinalizationRegistry === "undefined" ? undefined : new FinalizationRegistry(free);
const registry = finalizer((record) => {
  if (record.generation !== generation) return;
  wasm.tsvt_free(low, high, record.index);
  scrollbackCells -= record.cells;
});
const groups = finalizer((state) => {
  if (state.generation !== generation) return;
  wasm.tsvt_group_free(low, high, state.first, state.count);
  scrollbackCells -= state.cells;
});

const views = finalizer((record) => {
  if (record.generation === generation) wasm.tsvt_view_free(low, high, record.number);
});

/** Memory of the module; growing it detaches earlier views. */
function memory() {
  if (bytes.buffer !== wasm.memory.buffer) {
    growAhead();
    bytes = new Uint8Array(wasm.memory.buffer);
  }
  return bytes;
}

/**
 * Grows memory by an eighth after the allocator had to grow it. The allocator asks for one page at a
 * time, and each time costs the engine more the larger the memory is.
 */
function growAhead() {
  const size = wasm.memory.buffer.byteLength;
  const more = Math.min(size / 8, MAX_GROWTH_BYTES);
  if (size + more > MEMORY_SOFT_LIMIT) return;
  try {
    wasm.memory.grow(Math.floor(more / PAGE_BYTES));
  } catch {
    // There is no room for more than what the module holds now.
  }
}

/**
 * Address of the shared buffer with room for `size` bytes, without what it held before. A buffer of more
 * than `SCRATCH_KEEP_BYTES`, for a large image or a snapshot, goes with the next call that needs less.
 */
function reserve(size) {
  const keep = scratchBytes <= SCRATCH_KEEP_BYTES || size > SCRATCH_KEEP_BYTES;
  if (size <= scratchBytes && keep) return scratch;
  const wanted = Math.max(size, Math.min(scratchBytes * 2, SCRATCH_KEEP_BYTES), 4096);
  if (scratch !== 0) wasm.blood_free(scratch, scratchBytes);
  scratch = 0;
  scratchBytes = 0;
  const address = wasm.blood_alloc(wanted, 16) >>> 0;
  if (address === 0) throw new Error("bounded facade allocation failed");
  scratch = address;
  scratchBytes = wanted;
  return scratch;
}

function put(input) {
  const address = reserve(input.length);
  memory().set(input, address);
  return address;
}

/** What `browser_notification` queued. */
function notification(title, texts, flags, urgency) {
  const [id, body, application, sound, expires, ...lists] = texts;
  const [buttons, kinds, icons] = lists.map((list) => (list === "" ? [] : list.split("\x01")));
  const kitty = {
    id,
    application,
    buttons,
    kinds,
    icons,
    sound,
    occasion: ["always", "unfocused", "invisible"][flags >> 3],
    urgency: ["low", "normal", "critical"][urgency],
    expiresAfter: expires === "" ? null : Number(expires),
    focusOnClick: (flags & 1) !== 0,
    reportClick: (flags & 2) !== 0,
    reportClose: (flags & 4) !== 0,
  };
  return { type: "notification", title, body, kitty };
}

/** The clipboard that an OSC 52 names. */
function selectionOf(code) {
  return code === 0x70 ? "p" : code === 0x73 ? "s" : "c";
}

/** A packed color, or `NO_COLOR` for the default. */
function checkedColor(value) {
  if (value === NO_COLOR) return NO_COLOR;
  if (!Number.isInteger(value) || value < 0 || value > 0xffffff) {
    throw new Error("color must be an integer from 0 to 0xFFFFFF, or 0xFFFFFFFF for the default");
  }
  return value;
}

/**
 * Whether a row, column or id lies outside the 32-bit range that the module takes: such a number is
 * outside every row and column, and the caller answers as for a row that does not exist. Other
 * numbers that are not integers throw.
 */
function beyondModule(value, name) {
  if (!Number.isInteger(value)) throw new RangeError(`${name} must be an integer`);
  return value < 0 || value > MAX_U32;
}

/** An integer argument within `min` and `max`. */
function integer(value, min, max, name) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

function checkBytes(input) {
  if (!(input instanceof Uint8Array)) throw new TypeError("input must be a Uint8Array");
}

function checkDimensions(columns, rows) {
  const valid = (value, limit) => Number.isInteger(value) && value > 0 && value <= limit;
  if (!valid(columns, MAX_COLUMNS) || !valid(rows, MAX_ROWS) || columns * rows > MAX_GRID_CELLS) {
    throw new Error("terminal dimensions are invalid");
  }
}

/** Checks default colors and returns the three of the text and the cursor, and those of the palette. */
function checkedColors(foreground, background, cursor, palette) {
  if (palette.length > MAX_PALETTE_ENTRIES) throw new Error("palette holds at most 16 colors");
  return [
    [foreground, background, cursor].map(checkedColor),
    Uint32Array.from(palette, checkedColor),
  ];
}

/** The arguments of `tsvt_new` and `tsvt_group_new` that say how a terminal begins. */
function settings(columns, rows, scrollbackLimit, ...defaults) {
  checkDimensions(columns, rows);
  if (
    !Number.isInteger(scrollbackLimit) ||
    scrollbackLimit < 0 ||
    scrollbackLimit > MAX_SCROLLBACK_ROWS
  ) {
    throw new Error("terminal dimensions are invalid");
  }
  const [colors, words] = checkedColors(...defaults);
  const version = encoder.encode(VERSION);
  const address = reserve(words.byteLength + version.length);
  memory().set(new Uint8Array(words.buffer), address);
  memory().set(version, address + words.byteLength);
  return [
    columns,
    rows,
    scrollbackLimit >>> 0,
    ...colors,
    address,
    words.length,
    address + words.byteLength,
    version.length,
  ];
}

function snapshotOf(index, images = false) {
  const most = images ? MAX_SNAPSHOT_BYTES : 0;
  let length = wasm.tsvt_snapshot(low, high, index, most, reserve(4096), scratchBytes) >>> 0;
  if (length > MAX_SNAPSHOT_BYTES) {
    throw new Error("terminal snapshot failed: snapshot exceeds the WASM facade limit");
  }
  if (length > scratchBytes) {
    length = wasm.tsvt_snapshot(low, high, index, most, reserve(length), scratchBytes) >>> 0;
  }
  return memory().slice(scratch, scratch + length);
}

export class WasmTerminal {
  /** Shared with the finalizer: the release needs no reference to this object. */
  #record;

  #columns;

  #limit;

  constructor(...options) {
    const args = settings(...options);
    const [columns, , limit, , , , , images = 0] = options;
    integer(images, 0, MAX_IMAGE_BYTES, "image storage");
    checkMemory();
    adjustScrollback(columns * limit);
    const index = wasm.tsvt_new(low, high, ...args, images);
    this.#record = { index, cells: columns * limit, generation };
    this.#columns = columns;
    this.#limit = limit;
    registry?.register(this, this.#record, this);
  }

  free() {
    const record = this.#record;
    if (record === undefined) return;
    registry?.unregister(this);
    this.#record = undefined;
    if (record.generation !== generation) return;
    wasm.tsvt_free(low, high, record.index);
    scrollbackCells -= record.cells;
  }

  [Symbol.dispose ?? Symbol.for("Symbol.dispose")]() {
    this.free();
  }

  #live() {
    const record = this.#record;
    if (record === undefined) throw new Error("terminal was freed");
    if (record.generation !== generation) throw new Error(LOST_ERROR);
    return record.index;
  }

  /** Sets the scrollback cells of this terminal to `columns` times its scrollback limit. */
  #charge(columns) {
    const record = this.#record;
    const cells = columns * this.#limit;
    adjustScrollback(cells - record.cells);
    record.cells = cells;
    this.#columns = columns;
  }

  #state() {
    return wasm.tsvt_state(low, high, this.#live());
  }

  abiVersion() {
    return 1;
  }

  cellBytes() {
    return CELL_WORDS * 4;
  }

  /**
   * Feeds `input` in calls of up to `LARGE_CHUNK_BYTES`, or `WRITE_CHUNK_BYTES` when memory is short. The
   * memory check comes before each call, so a refused write has applied the bytes before the refused call.
   */
  write(input) {
    checkBytes(input);
    if (input.length > MAX_WRITE_BYTES) throw new Error("input exceeds the WASM facade limit");
    const index = this.#live();
    let at = 0;
    do {
      checkMemory();
      const large = wasm.memory.buffer.byteLength < LARGE_CHUNK_MEMORY;
      const piece = input.subarray(at, at + (large ? LARGE_CHUNK_BYTES : WRITE_CHUNK_BYTES));
      at += wasm.tsvt_write(low, high, index, put(piece), piece.length);
    } while (at < input.length);
  }

  resize(columns, rows, points = new Float64Array(0)) {
    checkDimensions(columns, rows);
    if (
      !(points instanceof Float64Array) ||
      points.length % 2 !== 0 ||
      points.length > MAX_POINT_VALUES
    ) {
      throw new TypeError("points must be a Float64Array with pairs of a row and a column");
    }
    for (const value of points) integer(value, 0, Number.MAX_SAFE_INTEGER, "point");
    const index = this.#live();
    checkMemory();
    const address = put(new Uint8Array(points.buffer, points.byteOffset, points.byteLength));
    this.#charge(columns);
    wasm.tsvt_resize(low, high, index, columns, rows, address, points.length);
    points.set(new Float64Array(wasm.memory.buffer, address, points.length));
  }

  promptClick(row, column) {
    const index = this.#live();
    integer(row, 0, Number.MAX_SAFE_INTEGER, "row");
    integer(column, 0, MAX_U32, "column");
    checkMemory();
    const keys = (size) =>
      wasm.tsvt_prompt_click(low, high, index, row, column, reserve(size), scratchBytes) >>> 0;
    let length = keys(4096);
    if (length > scratchBytes) length = keys(length);
    return memory().slice(scratch, scratch + length);
  }

  setCellSize(width, height) {
    const index = this.#live();
    integer(width, 0, 0xffff, "width");
    integer(height, 0, 0xffff, "height");
    wasm.tsvt_set_cell_size(low, high, index, width, height);
  }

  setColors(...defaults) {
    const index = this.#live();
    const [colors, words] = checkedColors(...defaults);
    const address = put(new Uint8Array(words.buffer));
    wasm.tsvt_set_colors(low, high, index, ...colors, address, words.length);
  }

  update() {
    return wasm.tsvt_update(low, high, this.#live());
  }

  view() {
    return new WasmTerminalView(() => this.#live());
  }

  /** The number of the terminal in the module, for `WasmSurface.set`. */
  number() {
    return this.#live();
  }

  columns() {
    return wasm.tsvt_size(low, high, this.#live()) & 0xffff;
  }

  rows() {
    return wasm.tsvt_size(low, high, this.#live()) >>> 16;
  }

  cursorX() {
    return wasm.tsvt_cursor(low, high, this.#live()) & 0xffff;
  }

  cursorY() {
    return wasm.tsvt_cursor(low, high, this.#live()) >>> 16;
  }

  cursorVisible() {
    return (this.#state() & STATE_CURSOR_VISIBLE) !== 0;
  }

  cursorBlinking() {
    return (this.#state() & STATE_CURSOR_BLINKING) !== 0;
  }

  cursorFollowsDefaults() {
    return (this.#state() & STATE_CURSOR_DEFAULT) !== 0;
  }

  cursorStyle() {
    return (this.#state() >> STATE_CURSOR_SHAPE_SHIFT) & 3;
  }

  foregroundColor() {
    return wasm.tsvt_color(low, high, this.#live(), 0) >>> 0;
  }

  /** The OSC 12 color the program set, or undefined while there is none. */
  cursorColorOverride() {
    const color = wasm.tsvt_cursor_override(low, high, this.#live()) >>> 0;
    return color === NO_COLOR ? undefined : color;
  }

  kittyKeyboardFlags() {
    return wasm.tsvt_kitty_flags(low, high, this.#live()) >>> 0;
  }

  /** How the program wants its keys, for `WasmKeyEncoder.setOptions`. */
  keyOptions() {
    return wasm.tsvt_key_options(low, high, this.#live()) >>> 0;
  }

  /** The bells since the last call. */
  takeBellCount() {
    return wasm.tsvt_take_bells(low, high, this.#live()) >>> 0;
  }

  /** The oldest title that the program set and the page has not read, or undefined. */
  takeTitle() {
    const index = this.#live();
    let length = wasm.tsvt_take_title(low, high, index, reserve(4096), scratchBytes) >>> 0;
    if (length === NO_TITLE) return undefined;
    if (length > scratchBytes) {
      length = wasm.tsvt_take_title(low, high, index, reserve(length), scratchBytes) >>> 0;
    }
    return decoder.decode(memory().subarray(scratch, scratch + length));
  }

  /** Which requests for the clipboard become events. Without `write` they are dropped, without `read` ignored. */
  setClipboard(write, read) {
    wasm.tsvt_set_clipboard(low, high, this.#live(), (write ? 1 : 0) | (read ? 2 : 0));
  }

  /** Whether the program runs behind a pseudoconsole of Windows (ConPTY). */
  setWindowsPty(on) {
    wasm.tsvt_set_windows_pty(low, high, this.#live(), on ? 1 : 0);
  }

  /** Which notifications of Kitty (OSC 99) and how many bytes of an unknown sequence become events. */
  setEvents(notifications, unknownBytes) {
    integer(notifications, 0, 255, "notifications");
    integer(unknownBytes, 0, MAX_U32, "unknownBytes");
    wasm.tsvt_set_events(low, high, this.#live(), notifications, unknownBytes);
  }

  /** Tells the program of a click on its notification, or on its button from 1 on. */
  notificationActivated(id, button) {
    integer(button, 0, MAX_U32, "button");
    this.#notificationReply(id, button, 0);
  }

  /** Tells the program that its notification is gone. */
  notificationClosed(id) {
    this.#notificationReply(id, 0, 1);
  }

  #notificationReply(id, button, closed) {
    const index = this.#live();
    const bytes = encoder.encode(id);
    checkMemory();
    wasm.tsvt_notification_reply(low, high, index, button, closed, put(bytes), bytes.length);
  }

  /** Makes the scrollback smaller, at most 1,024 rows in a call. Returns whether there is more to do. */
  compactScrollback() {
    return wasm.tsvt_compact_scrollback(low, high, this.#live()) !== 0;
  }

  /** The oldest event that waits, or undefined. */
  takeEvent() {
    const index = this.#live();
    let length = wasm.tsvt_take_event(low, high, index, reserve(4096), scratchBytes) >>> 0;
    if (length === 0) return undefined;
    if (length > scratchBytes) {
      checkMemory();
      length = wasm.tsvt_take_event(low, high, index, reserve(length), scratchBytes) >>> 0;
    }
    const event = memory().subarray(scratch, scratch + length);
    const [type, first, second] = event;
    const split = EVENT_HEADER + new DataView(event.buffer, event.byteOffset).getUint32(3, true);
    const text = decoder.decode(event.subarray(EVENT_HEADER, split));
    switch (type) {
      case 1:
        return { type: "notification", title: text, body: decoder.decode(event.subarray(split)) };
      case 2:
        return { type: "progress", state: first, value: second === NO_PROGRESS ? null : second };
      case 3:
        return { type: "directory", uri: text };
      case 4:
        return { type: "clipboard-write", selection: selectionOf(first), text };
      case 5:
        return { type: "clipboard-read", selection: selectionOf(first), code: first, end: second };
      case 6:
        return notification(text, decoder.decode(event.subarray(split)).split("\0"), first, second);
      case 7:
        return { type: "notification-close", id: text };
      default:
        return {
          type: "unknown-sequence",
          kind: (first & 1) !== 0 ? "apc" : "osc",
          content: text,
          truncated: (first & 2) !== 0,
          terminator: second === 0 ? "\x07" : "\x1b\\",
        };
    }
  }

  /** Answers a `clipboard-read` event; an empty text refuses. */
  answerClipboard(request, text) {
    const index = this.#live();
    const bytes = encoder.encode(text.length > MAX_ANSWER_LENGTH ? "" : text);
    checkMemory();
    wasm.tsvt_answer_clipboard(
      low,
      high,
      index,
      request.code,
      request.end,
      put(bytes),
      bytes.length,
    );
  }

  /** Whether the scrollback row packed last continues the line above. */
  packedScrollbackWrapped() {
    return wasm.tsvt_scrollback_wrapped(low, high, this.#live()) !== 0;
  }

  /** The prompt mark of a screen row: 0 for none, 1 for a prompt, 2 for the continuation of one. */
  rowSemantic(row) {
    const index = this.#live();
    if (beyondModule(row, "row")) return 0;
    return wasm.tsvt_row_semantic(low, high, index, row, false) >>> 0;
  }

  /** The prompt mark of a scrollback row, row zero is the oldest. See `rowSemantic`. */
  scrollbackRowSemantic(index) {
    const live = this.#live();
    if (beyondModule(index, "index")) return 0;
    return wasm.tsvt_row_semantic(low, high, live, index, true) >>> 0;
  }

  backgroundColor() {
    return wasm.tsvt_color(low, high, this.#live(), 1) >>> 0;
  }

  cursorColor() {
    const color = wasm.tsvt_color(low, high, this.#live(), 2) >>> 0;
    return color === NO_COLOR ? undefined : color;
  }

  rowDirty(row) {
    const index = this.#live();
    if (beyondModule(row, "row")) return false;
    return wasm.tsvt_row_dirty(low, high, index, row) !== 0;
  }

  markClean() {
    wasm.tsvt_mark_clean(low, high, this.#live());
  }

  rowRevision(row) {
    const index = this.#live();
    if (beyondModule(row, "row")) return 0;
    return wasm.tsvt_row_revision(low, high, index, row);
  }

  packRow(row) {
    return this.#pack(row, 0);
  }

  packScrollbackRow(index) {
    return this.#pack(index, 1);
  }

  #pack(row, scrollback) {
    const index = this.#live();
    if (beyondModule(row, "row")) return 0;
    const cells = wasm.tsvt_pack_row(
      low,
      high,
      index,
      row,
      scrollback,
      reserve(4096),
      scratchBytes >> 2,
    );
    const size = cells * CELL_WORDS * 4;
    if (size <= scratchBytes) return cells;
    return wasm.tsvt_pack_row(low, high, index, row, scrollback, reserve(size), scratchBytes >> 2);
  }

  cellBuffer() {
    return scratch;
  }

  grapheme(row, column) {
    return this.#scalars(row, column, 0);
  }

  scrollbackGrapheme(index, column) {
    return this.#scalars(index, column, 1);
  }

  #scalars(row, column, scrollback) {
    const index = this.#live();
    if (beyondModule(row, "row") || beyondModule(column, "column")) return new Uint32Array(0);
    const address = reserve(4096);
    const count = wasm.tsvt_scalars(low, high, index, row, column, scrollback, address, 1024);
    return new Uint32Array(wasm.memory.buffer, address, count).slice();
  }

  scrollbackLength() {
    return wasm.tsvt_scrollback_rows(low, high, this.#live());
  }

  firstRow() {
    return wasm.tsvt_first_row(low, high, this.#live());
  }

  rowWrapped(row) {
    const index = this.#live();
    if (beyondModule(row, "row")) return false;
    return wasm.tsvt_row_wrapped(low, high, index, row) !== 0;
  }

  alternateScreen() {
    return (this.#state() & STATE_ALTERNATE) !== 0;
  }

  mouseTracking() {
    return (this.#state() & STATE_MOUSE) !== 0;
  }

  mode(value, ansi) {
    const index = this.#live();
    if (beyondModule(value, "mode")) return false;
    return wasm.tsvt_mode(low, high, index, value, ansi) !== 0;
  }

  hyperlinkUri(id) {
    const index = this.#live();
    if (beyondModule(id, "id")) return undefined;
    let length = wasm.tsvt_link(low, high, index, id, reserve(4096), scratchBytes);
    if (length === 0) return undefined;
    if (length > scratchBytes) {
      length = wasm.tsvt_link(low, high, index, id, reserve(length), scratchBytes);
    }
    return decoder.decode(memory().subarray(scratch, scratch + length));
  }

  hasResponse() {
    return (this.#state() & STATE_REPLIES) !== 0;
  }

  readResponse() {
    const address = reserve(RESPONSE_CHUNK_BYTES);
    const count = wasm.tsvt_replies(low, high, this.#live(), address, RESPONSE_CHUNK_BYTES);
    return memory().slice(address, address + count);
  }

  imagePlacements() {
    const index = this.#live();
    let words = wasm.tsvt_images(low, high, index, reserve(4096), scratchBytes >> 2) >>> 0;
    if (words > scratchBytes >> 2) {
      checkRoom(words * 4);
      words = wasm.tsvt_images(low, high, index, reserve(words * 4), scratchBytes >> 2) >>> 0;
    }
    return new Int32Array(wasm.memory.buffer, scratch, words);
  }

  imageInfo(id) {
    const index = this.#live();
    if (beyondModule(id, "id")) return undefined;
    const address = reserve(16);
    if (wasm.tsvt_image_info(low, high, index, id, address, 4) === 0) return undefined;
    const [width, height, lower, upper] = new Uint32Array(wasm.memory.buffer, address, 4);
    return { width, height, revision: upper * 2 ** 32 + lower };
  }

  imagePixels(id) {
    const info = this.imageInfo(id);
    if (info === undefined) return undefined;
    const length = info.width * info.height * 4;
    if (length > scratchBytes) checkRoom(length);
    const address = reserve(length);
    if (wasm.tsvt_image_rgba(low, high, this.#live(), id, address, length) === 0) return undefined;
    const data = new Uint8ClampedArray(wasm.memory.buffer, address, length);
    return { width: info.width, height: info.height, data };
  }

  advanceImages(now) {
    const index = this.#live();
    if (!(now >= 0 && now <= Number.MAX_SAFE_INTEGER)) {
      throw new RangeError("the time must be a number of milliseconds from 0");
    }
    const delay = wasm.tsvt_images_tick(low, high, index, now) >>> 0;
    return delay === NO_IMAGE_DELAY ? undefined : delay;
  }

  snapshot(images = false) {
    const index = this.#live();
    if (images) checkMemory();
    return snapshotOf(index, images);
  }

  /**
   * Replaces the state by `snapshot`. The size in its header must be within the terminal limits, and
   * the scrollback budget is charged for its width before the restore runs, so a refused restore
   * changes nothing.
   */
  restoreSnapshot(snapshot) {
    checkBytes(snapshot);
    if (snapshot.length > MAX_SNAPSHOT_BYTES)
      throw new Error("input exceeds the WASM facade limit");
    const index = this.#live();
    checkMemory();
    const address = put(snapshot);
    const side = (rows) => wasm.tsvt_snapshot_side(address, snapshot.length, rows);
    const size = [side(0), side(1)];
    const columns = this.#columns;
    if (size[0] !== 0) {
      checkDimensions(...size);
      this.#charge(size[0]);
    }
    if (wasm.tsvt_restore(low, high, index, address, snapshot.length) === 0) {
      this.#charge(columns);
      throw new Error("terminal snapshot failed: not a valid snapshot");
    }
  }
}

/** The rows of a terminal as cells for the GPU, for one canvas. See `WasmTerminal.view`. */
export class WasmTerminalView {
  /** Shared with the finalizer: the release needs no reference to this object. */
  #record;
  #terminal;

  /** `terminal` returns the index of a live terminal, or throws. */
  constructor(terminal) {
    this.#terminal = terminal;
    checkMemory();
    this.#record = { number: wasm.tsvt_view_new(low, high) >>> 0, generation };
    views?.register(this, this.#record, this);
  }

  free() {
    const record = this.#record;
    if (record === undefined) return;
    views?.unregister(this);
    this.#record = undefined;
    if (record.generation === generation) wasm.tsvt_view_free(low, high, record.number);
  }

  pack(picture) {
    const index = this.#terminal();
    if (this.#record === undefined) throw new Error("terminal view was freed");
    checkMemory();
    const columns = wasm.tsvt_size(low, high, index) & 0xffff;
    const rows = integer(picture[0], 1, MAX_ROWS + 1, "rows");
    const cellsAt = VIEW_HEAD_WORDS + rows * VIEW_ROW_WORDS;
    const words = cellsAt + rows * columns * VIEW_CELL_WORDS;
    const address = reserve((picture.length + words) * 4);
    const out = address + picture.length * 4;
    memory().set(new Uint8Array(picture.buffer, picture.byteOffset, picture.byteLength), address);
    const { number } = this.#record;
    if (wasm.tsvt_view_pack(low, high, number, index, address, picture.length, out, words) === 0)
      throw new Error("terminal view refused its arguments");
    const [packed, requests, first] = new Uint32Array(memory().buffer, out, VIEW_HEAD_WORDS);
    const at = (word, length) => new Uint32Array(memory().buffer, out + word * 4, length);
    return {
      requests,
      first,
      flags: at(VIEW_HEAD_WORDS, rows),
      places: at(VIEW_HEAD_WORDS + rows, packed),
      cells: at(cellsAt, packed * columns * VIEW_CELL_WORDS),
    };
  }

  /** Outlives the view, as the pages of the atlas do. */
  get dropTilePage() {
    return dropTilePage;
  }

  /** The words of the requests that the last `pack` counted. */
  requests(words) {
    this.#terminal();
    const address = reserve(words * 4);
    wasm.tsvt_tile_requests(low, high, address, words);
    return new Uint32Array(memory().buffer, address, words).slice();
  }

  answer(request, answer, place = 0, extent = 0, page = 0, tint = false) {
    this.#terminal();
    wasm.tsvt_tile_answer(low, high, request, answer, place, extent, page, tint ? 1 : 0);
  }

  setGreyRule(rule) {
    this.#terminal();
    wasm.tsvt_tile_rule(low, high, rule);
  }
}

/** Forgets the tiles of a page of the glyph atlas in all terminals. */
function dropTilePage(page) {
  wasm.tsvt_tile_drop(low, high, page);
}

const surfaces = finalizer((record) => {
  if (record.generation !== generation) return;
  wasm.tsvt_surface_free(low, high, record.number);
  if (record.area) wasm.blood_free(record.area, record.cells * SURFACE_CELL_BYTES);
});

/** Terminals that are packed together for one canvas, see `tsvt_surface_pack`. */
export class WasmSurface {
  /** Shared with the finalizer: the release needs no reference to this object. */
  #record;
  #spots = 0;
  #rows = 0;
  #used = 0;
  #all = true;

  constructor() {
    checkMemory();
    const number = wasm.tsvt_surface_new(low, high) >>> 0;
    this.#record = { number, generation, area: 0, cells: 0 };
    surfaces?.register(this, this.#record, this);
  }

  free() {
    const record = this.#record;
    if (record === undefined) return;
    surfaces?.unregister(this);
    this.#record = undefined;
    if (record.generation !== generation) return;
    wasm.tsvt_surface_free(low, high, record.number);
    if (record.area) wasm.blood_free(record.area, record.cells * SURFACE_CELL_BYTES);
  }

  #live() {
    const record = this.#record;
    if (record === undefined) throw new Error("terminal surface was freed");
    if (record.generation !== generation) throw new Error(LOST_ERROR);
    return record.number;
  }

  /** Shows the terminal with that number. */
  set(spot, terminal, font, width, cursor) {
    this.#spots = Math.max(this.#spots, spot + 1);
    wasm.tsvt_surface_set(low, high, this.#live(), spot, terminal, font, width, cursor);
  }

  /** Shows nothing at a spot. Its terminal can be freed at once then. */
  clear(spot) {
    const record = this.#record;
    if (record?.generation !== generation) return;
    this.#spots = Math.max(this.#spots, spot + 1);
    wasm.tsvt_surface_set(low, high, record.number, spot, MAX_U32, 0, 1, 0);
  }

  /** Packs every row again with the next `pack`. */
  forget() {
    this.#all = true;
  }

  /**
   * Packs what changed since the last call. `ranges` has the first cell and the end of each part that
   * was written, `spots` the first cell, columns and rows of each spot if one of them changed.
   */
  pack() {
    const number = this.#live();
    const record = this.#record;
    let moved = this.#all;
    for (;;) {
      checkMemory();
      const words = SURFACE_HEAD_WORDS + this.#rows * 2;
      const out = reserve(words * 4);
      const { area, cells } = record;
      const all = this.#all;
      const end = wasm.tsvt_surface_pack(low, high, number, all, area, cells * 4, out, words);
      if (end === SURFACE_GONE) throw new Error("a terminal of the surface was freed");
      const head = new Uint32Array(wasm.memory.buffer, out, SURFACE_HEAD_WORDS);
      const [requests, count, blinks, changed, used, rows] = head;
      moved ||= changed !== 0;
      if (end === SURFACE_ROOM) {
        this.#rows = Math.ceil(rows * 1.25);
        this.#all = true;
        this.#grow(used);
        continue;
      }
      this.#all = false;
      this.#used = used;
      const ranges = new Uint32Array(wasm.memory.buffer, out + SURFACE_HEAD_WORDS * 4, count * 2);
      const result = {
        requests,
        blinks: blinks !== 0,
        used,
        ranges: ranges.slice(),
        spots: undefined,
      };
      if (moved) {
        const places = reserve(this.#spots * 12);
        wasm.tsvt_surface_spots(low, high, number, places, this.#spots * 3);
        result.spots = new Uint32Array(wasm.memory.buffer, places, this.#spots * 3).slice();
      }
      return result;
    }
  }

  /** Makes room for `used` cells and some more. What was packed is lost. */
  #grow(used) {
    const record = this.#record;
    if (used <= record.cells) return;
    const wanted = Math.ceil(used * 1.25);
    checkRoom(wanted * SURFACE_CELL_BYTES);
    if (record.area) wasm.blood_free(record.area, record.cells * SURFACE_CELL_BYTES);
    record.area = record.cells = 0;
    const area = wasm.blood_alloc(wanted * SURFACE_CELL_BYTES, 16) >>> 0;
    if (area === 0) throw new Error("bounded facade allocation failed");
    record.area = area;
    record.cells = wanted;
  }

  cells() {
    this.#live();
    return new Uint32Array(wasm.memory.buffer, this.#record.area, this.#used * 4);
  }

  requests(words) {
    this.#live();
    const address = reserve(words * 4);
    wasm.tsvt_tile_requests(low, high, address, words);
    return new Uint32Array(memory().buffer, address, words).slice();
  }

  answer(request, answer, place = 0, extent = 0, page = 0, tint = false) {
    const number = this.#live();
    wasm.tsvt_surface_answer(low, high, number, request, answer, place, extent, page, tint ? 1 : 0);
  }

  setGreyRule(rule) {
    this.#live();
    wasm.tsvt_tile_rule(low, high, rule);
  }
}

export class WasmTerminalGroup {
  #first;
  #count;
  #columns;
  #rows;
  /** Shared with the finalizer: the release needs no reference to this object. */
  #state = null;
  #ids = undefined;

  constructor(count, ...options) {
    const [columns, rows, scrollbackLimit] = options;
    checkDimensions(columns, rows);
    if (
      !Number.isInteger(count) ||
      count < 1 ||
      count > MAX_GROUP_TERMINALS ||
      count * columns * rows > MAX_GROUP_CELLS
    ) {
      throw new Error("terminal group size is invalid");
    }
    const args = settings(...options);
    checkMemory();
    const cells = count * columns * scrollbackLimit;
    adjustScrollback(cells);
    // One block for all of them, given back at once, lets memory grow in one step.
    const room = count * GROUP_TERMINAL_BYTES;
    const block = wasm.blood_alloc(room, 16) >>> 0;
    if (block !== 0) wasm.blood_free(block, room);
    this.#first = wasm.tsvt_group_new(low, high, count, ...args) >>> 0;
    this.#count = count;
    this.#columns = columns;
    this.#rows = rows;
    this.#state = { first: this.#first, count, cells, generation };
    groups?.register(this, this.#state, this);
  }

  free() {
    if (this.#first === undefined) return;
    groups?.unregister(this);
    if (this.#state.generation === generation) {
      wasm.tsvt_group_free(low, high, this.#first, this.#count);
      scrollbackCells -= this.#state.cells;
    }
    this.#first = undefined;
  }

  [Symbol.dispose ?? Symbol.for("Symbol.dispose")]() {
    this.free();
  }

  #live() {
    if (this.#first === undefined) throw new Error("terminal group was freed");
    if (this.#state.generation !== generation) throw new Error(LOST_ERROR);
    return this.#first;
  }

  /**
   * Terminal `i` gets the bytes from `offsets[i]` to `offsets[i + 1]`. The module gets them in calls
   * of at most `WRITE_CHUNK_BYTES`: each call takes a run of `data` and gives every terminal the part
   * of its range that lies in the run, so the memory check runs between the calls.
   */
  write(data, offsets) {
    checkBytes(data);
    if (!(offsets instanceof Uint32Array)) throw new TypeError("offsets must be a Uint32Array");
    if (offsets.length !== this.#count + 1) throw new Error("terminal group offsets are invalid");
    if (data.length > MAX_GROUP_WRITE_BYTES) throw new Error("input exceeds the WASM facade limit");
    for (let i = 1; i < offsets.length; i++) {
      if (offsets[i] < offsets[i - 1]) throw new Error("terminal group offsets are invalid");
    }
    const start = offsets[0];
    const end = offsets[offsets.length - 1];
    if (end > data.length) throw new Error("terminal group offsets are invalid");
    const first = this.#live();
    const bounds = new Uint32Array(offsets.length);
    let at = start;
    do {
      checkMemory();
      const stop = Math.min(at + WRITE_CHUNK_BYTES, end);
      for (let i = 0; i < offsets.length; i++) {
        bounds[i] = Math.min(Math.max(offsets[i], at), stop) - at;
      }
      const piece = data.subarray(at, stop);
      const address = reserve(bounds.byteLength + piece.length);
      const from = address + bounds.byteLength;
      memory().set(new Uint8Array(bounds.buffer), address);
      memory().set(piece, from);
      if (!wasm.tsvt_group_write(low, high, first, address, bounds.length, from, piece.length)) {
        throw new Error("terminal group offsets are invalid");
      }
      at = stop;
    } while (at < end);
  }

  read() {
    const cells = this.#count * this.#columns * this.#rows;
    const words = cells * CELL_WORDS;
    const address = reserve((cells + words) * 4);
    const ids = address + words * 4;
    const changed =
      wasm.tsvt_group_read(
        low,
        high,
        this.#live(),
        this.#columns,
        this.#rows,
        ids,
        cells,
        address,
        words,
      ) >>> 0;
    if (changed === GROUP_REFUSED) throw new Error("terminal group read refused its arguments");
    this.#ids = new Uint32Array(wasm.memory.buffer, ids, cells).slice();
    return changed;
  }

  /** The number of terminal `i` in the module, for `WasmSurface.set`. */
  number(i) {
    integer(i, 0, this.#count - 1, "terminal");
    return this.#live() + i;
  }

  /** The terminal ids of the last `read`, copied by it. Throws before the first `read`. */
  ids() {
    this.#live();
    if (this.#ids === undefined) throw new Error("terminal group was not read");
    return this.#ids;
  }

  cellBuffer() {
    return scratch;
  }

  snapshot(terminal) {
    if (!Number.isInteger(terminal) || terminal < 0 || terminal >= this.#count) {
      throw new Error("terminal is not in the group");
    }
    return snapshotOf(this.#live() + terminal);
  }
}

export class WasmKeyEncoder {
  #options = 0;

  free() {}

  [Symbol.dispose ?? Symbol.for("Symbol.dispose")]() {}

  setOption(option, value) {
    if (!Number.isInteger(option) || option < 0 || option > 7)
      throw new Error("key encoder option is invalid");
    if (!Number.isInteger(value) || value < 0 || value > (option === 5 ? 0x1f : 1)) {
      throw new RangeError(`key encoder option ${option} accepts 0..${option === 5 ? 31 : 1}`);
    }
    const [shift, mask] = option === 5 ? [8, 0x1f] : [option, 1];
    this.#options = (this.#options & ~(mask << shift)) | (value << shift);
  }

  /** Sets all options: bit `n` is option `n`, and the Kitty flags begin at bit 8. */
  setOptions(options) {
    if (!Number.isInteger(options) || (options & ~0x1fdf) !== 0)
      throw new RangeError("key encoder options are invalid");
    this.#options = options;
  }

  encode(action, key, modifiers, consumedModifiers, composing, utf8, unshiftedCodepoint) {
    integer(action, 0, 0xffffffff, "action");
    integer(key, 0, 0xffffffff, "key");
    integer(modifiers, 0, 0xffffffff, "modifiers");
    integer(consumedModifiers, 0, 0xffffffff, "consumedModifiers");
    integer(unshiftedCodepoint, 0, 0x10ffff, "unshiftedCodepoint");
    const text = encoder.encode(utf8);
    if (text.length > MAX_KEY_TEXT_BYTES) throw new Error(KEY_TEXT_ERROR);
    const address = reserve(text.length + MAX_KEY_BYTES);
    memory().set(text, address);
    const out = address + text.length;
    const count = wasm.tsvt_encode_key(
      this.#options,
      action,
      key,
      modifiers,
      consumedModifiers,
      composing,
      unshiftedCodepoint,
      address,
      text.length,
      out,
      MAX_KEY_BYTES,
    );
    if (count < 0) throw new Error(KEY_ERRORS[count]);
    return memory().slice(out, out + count);
  }
}

/** The memory of the current module instance. A trap replaces the instance. */
export function moduleMemory() {
  return wasm.memory;
}

export function facadeStatus() {
  return "tsvt-wasm-facade-v12";
}

/** The Unicode version of the width and grapheme tables. */
export function unicodeVersion() {
  const address = reserve(16);
  const length = wasm.tsvt_unicode_version(address, 16);
  return decoder.decode(memory().slice(address, address + length));
}

/**
 * Creates an instance of `module` with an empty table of terminals. Every call of an export goes
 * through `trapping`, so a trap starts a new instance.
 */
function boot(module) {
  compiled = module;
  const instance = new WebAssembly.Instance(module, {});
  generation += 1;
  wasm = instance.exports;
  scrollbackCells = 0;
  scratch = 0;
  scratchBytes = 0;
  bytes = new Uint8Array(0);
  wasm.__wasm_call_ctors?.();
  const seed = crypto.getRandomValues(new Uint8Array(16));
  const table = wasm.tsvt_open(put(seed), seed.length);
  low = Number(table & 0xffffffffn);
  high = Number(table >> 32n);
  wasm = guard(instance.exports);
  return wasm;
}

/** The exports with every function wrapped by `trapping`. */
function guard(exports) {
  const guarded = {};
  for (const [name, value] of Object.entries(exports)) {
    guarded[name] = typeof value === "function" ? trapping(value) : value;
  }
  return guarded;
}

/**
 * A trap in the module leaves its state unknown. The instance is replaced at once, so later calls
 * work on new terminals, while the terminals of the old instance refuse every call.
 */
function trapping(exported) {
  return (...args) => {
    try {
      return exported(...args);
    } catch (error) {
      if (error instanceof WebAssembly.RuntimeError) boot(compiled);
      throw error;
    }
  };
}

export function initSync(source) {
  if (wasm !== undefined) return wasm;
  const { module: input = source } = source;
  const module = input instanceof WebAssembly.Module ? input : new WebAssembly.Module(input);
  return boot(module);
}

async function load(input) {
  if (input instanceof WebAssembly.Module) return input;
  if (typeof Response !== "function" || !(input instanceof Response)) {
    return WebAssembly.compile(input);
  }
  if (!input.ok) throw new Error(`WASM module request failed with status ${input.status}`);
  if (input.headers.get("Content-Type") === "application/wasm") {
    return WebAssembly.compileStreaming(input);
  }
  return WebAssembly.compile(await input.arrayBuffer());
}

async function startFrom(options) {
  let input = await options.module_or_path;
  const remote =
    typeof input === "string" ||
    input instanceof URL ||
    (typeof Request === "function" && input instanceof Request);
  if (remote) input = await fetch(input);
  const module = await load(input);
  // `initSync` may have started the module meanwhile.
  return wasm ?? boot(module);
}

/** Concurrent calls share the first load; a failed load can be retried. */
function init(options) {
  if (wasm !== undefined) return Promise.resolve(wasm);
  starting ??= startFrom(options).catch((error) => {
    starting = undefined;
    throw error;
  });
  return starting;
}

export default init;
