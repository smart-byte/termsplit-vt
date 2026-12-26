/**
 * FrameStateSource — IStateSource backed by FrameUpdate events.
 *
 * Lifecycle
 * ---------
 * 1. Construct: `new FrameStateSource(cols, rows)`.
 * 2. Pass it to the terminal as the state source: `new Terminal({ state })`.
 * 3. Call `onFrame(update)` for every frame your producer emits. Each applied
 *    frame invalidates one coalesced paint. See docs/FRAME-PROTOCOL.md.
 * 4. Wire `onScrollbackRequest` (lazy history paging) and `onResyncRequest`
 *    (recover from a dropped frame) to your transport. Both are optional but
 *    required for full function — without them, scrollback is inert and a
 *    sequence gap is unrecoverable.
 */

import type { TerminalCell, GraphicsPlacement, RGB } from "../types";
import type { IStateSource, RenderScrollDamage } from "../state-source";
import {
  BINARY_CELL_WORDS,
  type BinaryFramePayload,
  type CellColor,
  type FrameUpdate,
  type HyperlinkEntry,
  type WireCell,
} from "../types/frame";
import { decodeFrameUpdate, FrameDecodeError } from "../frame-decoder";
import { validateGridDimensions } from "../runtime-validation";
import {
  decodeImageDropIds,
  decodeImageTransmission,
  decodeScrollbackPage,
  ResourceDecodeError,
  TERMINAL_RESOURCE_LIMITS,
  type DecodedImageTransmission,
} from "../resource-decoder";

/**
 * Decoder seam for Kitty graphics image transmissions. Defaults to
 * createImageBitmap (which accepts both Blob and ImageData); tests inject a
 * fake because happy-dom/jsdom don't implement it.
 */
export type ImageDecoder = (source: Blob | ImageData) => Promise<ImageBitmap>;

/**
 * Payload of the eviction event of a `FrameStateSource`: an image or scrollback page was dropped to
 * keep within its memory budget.
 */
export interface ResourceEvictionEvent {
  /** The kind of resource that was dropped. */
  resource: "image" | "scrollback-page";
  /** Why it was dropped: the resident memory budget was reached. */
  reason: "resident-budget";
  /** Cumulative evictions of this resource for this source instance. */
  total: number;
}

/** Counters of a `FrameStateSource`, for diagnostics. */
export interface FrameStateDiagnostics {
  /** Sequence number of the last applied frame; 0 while a full frame is awaited. */
  sequence: number;
  /** Kind of the last applied redraw; "none" before the first frame. */
  lastRedrawKind: "full" | "partial" | "none";
  /** Number of rows waiting to be drawn. */
  dirtyRowCount: number;
  /** Number of hyperlinks held. */
  hyperlinkCount: number;
  /** Grid size in cells. */
  dimensions: { cols: number; rows: number };
  /** Session id of the current stream; null before the first frame. */
  sessionId: string | null;
  /** Epoch of the current stream; null before the first frame. */
  streamEpoch: string | null;
  /** True from `beginFrameStream()` until a full frame arrives. */
  awaitingFullFrame: boolean;
  /** Highest sequence number that arrived in the current stream. */
  highestObservedSequence: number;
  /** Frames refused by validation since the source was created. */
  frameRejectionCount: number;
  /** Resources refused by validation since the source was created. */
  resourceRejectionCount: number;
  /** Images dropped to stay within the memory budget. */
  imageEvictionCount: number;
  /** Scrollback pages dropped to stay within the memory budget. */
  scrollbackPageEvictionCount: number;
  /** Images held in memory now. */
  residentImageCount: number;
  /** Bytes of decoded image data held in memory now. */
  residentImageBytes: number;
  /** Scrollback pages held in memory now. */
  residentScrollbackPageCount: number;
  /** Cells of the scrollback pages held in memory now. */
  residentScrollbackCellCount: number;
  /** The last refused frame or resource with its error code and path; null when none. */
  lastRejection: { kind: "frame" | "resource"; code: string; path: string } | null;
}

// The full set is declared, not only the bits the renderer reads today. The positions
// are pinned by docs/bit-layout.json (see __tests__/bit-layout.test.ts).
/**
 * Bit positions of the terminal modes in a frame's mode word. Test a mode with `(modes &
 * ModeBits.X) !== 0`.
 */
export const ModeBits = {
  ALT_SCREEN: 1 << 0,
  BRACKETED_PASTE: 1 << 1,
  FOCUS_EVENTS: 1 << 2,
  MOUSE_X10: 1 << 3,
  MOUSE_VT200: 1 << 4,
  MOUSE_BTN_EVENT: 1 << 5,
  MOUSE_ANY_EVENT: 1 << 6,
  MOUSE_SGR: 1 << 7,
  MOUSE_SGR_PIXEL: 1 << 8,
  CURSOR_KEY_APP: 1 << 9,
  KEYPAD_APP: 1 << 10,
  KITTY_KBD_1: 1 << 11,
  KITTY_KBD_2: 1 << 12,
  KITTY_KBD_3: 1 << 13,
  KITTY_KBD_4: 1 << 14,
  KITTY_KBD_5: 1 << 15,
  ORIGIN_MODE: 1 << 16,
  AUTOWRAP: 1 << 17,
  /** Mode 2026 (synchronized output). No renderer behavior — the producer
   *  already gates frame emission on it; declared for wire conformance. */
  SYNC_OUTPUT: 1 << 18,
  /** DECSCNM (mode 5): while set, Default fg/bg resolution swaps. */
  REVERSE_COLORS: 1 << 19,
  /** DEC 1007 alternate-scroll DISABLED (default-on mode; set only on 1007l). */
  MOUSE_ALT_SCROLL_DISABLED: 1 << 20,
} as const;

// Color resolution: the producer sends tagged CellColor (Default/Palette/Rgb); the renderer
// needs flat fg_r/fg_g/fg_b. The palette and theme defaults are resolved client-side, here.

type Rgb3 = [number, number, number];

/** Standard xterm 256-color palette: 0–15 ANSI, 16–231 cube, 232–255 gray. */
function buildXtermPalette(): Rgb3[] {
  const p: Rgb3[] = [
    [0, 0, 0],
    [205, 0, 0],
    [0, 205, 0],
    [205, 205, 0],
    [0, 0, 238],
    [205, 0, 205],
    [0, 205, 205],
    [229, 229, 229],
    [127, 127, 127],
    [255, 0, 0],
    [0, 255, 0],
    [255, 255, 0],
    [92, 92, 255],
    [255, 0, 255],
    [0, 255, 255],
    [255, 255, 255],
  ];
  const levels = [0, 95, 135, 175, 215, 255];
  for (let r = 0; r < 6; r++)
    for (let g = 0; g < 6; g++)
      for (let b = 0; b < 6; b++) p.push([levels[r], levels[g], levels[b]]);
  for (let i = 0; i < 24; i++) {
    const v = 8 + i * 10;
    p.push([v, v, v]);
  }
  return p;
}

const XTERM_PALETTE = buildXtermPalette();

/** Expand packed row-major RGB bytes to RGBA with alpha 255. */
function expandRgbToRgba(rgb: Uint8Array): Uint8ClampedArray<ArrayBuffer> {
  const pixels = Math.floor(rgb.length / 3);
  const out = new Uint8ClampedArray(pixels * 4);
  for (let i = 0, j = 0; i < pixels; i++) {
    out[j++] = rgb[i * 3];
    out[j++] = rgb[i * 3 + 1];
    out[j++] = rgb[i * 3 + 2];
    out[j++] = 255;
  }
  return out;
}

/**
 * Field-by-field placement-list compare. The producer re-attaches the full list
 * to every full-redraw frame, so this runs on a hot path while graphics are
 * on screen — a structural compare avoids per-frame JSON serialization.
 */
function placementsEqual(
  a: readonly GraphicsPlacement[],
  b: readonly GraphicsPlacement[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const p = a[i];
    const q = b[i];
    if (
      p.image_id !== q.image_id ||
      p.row !== q.row ||
      p.col !== q.col ||
      p.cols !== q.cols ||
      p.rows !== q.rows ||
      p.z !== q.z ||
      // The producer collapses whole-image rects to an absent `src`, so
      // present-vs-absent is a real difference (-1 never occurs as a value).
      (p.src?.[0] ?? -1) !== (q.src?.[0] ?? -1) ||
      (p.src?.[1] ?? -1) !== (q.src?.[1] ?? -1) ||
      (p.src?.[2] ?? -1) !== (q.src?.[2] ?? -1) ||
      (p.src?.[3] ?? -1) !== (q.src?.[3] ?? -1) ||
      (p.off?.[0] ?? 0) !== (q.off?.[0] ?? 0) ||
      (p.off?.[1] ?? 0) !== (q.off?.[1] ?? 0)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Build an ImageData for the decoder seam. happy-dom/jsdom don't expose the
 * ImageData constructor, so tests receive a structural stand-in with the same
 * data/width/height fields — the injected fake decoder only reads those.
 */
function makeImageData(
  rgba: Uint8ClampedArray<ArrayBuffer>,
  width: number,
  height: number,
): ImageData {
  if (typeof ImageData !== "undefined") {
    return new ImageData(rgba, width, height);
  }
  return { data: rgba, width, height, colorSpace: "srgb" } as ImageData;
}

/**
 * State source for frames streamed from another VT engine (`@termsplit/terminal/frames`). Call
 * `beginFrameStream()`, then pass each FrameUpdate to `onFrame()`. `onResyncRequest` asks the
 * producer for a full frame.
 */
export class FrameStateSource implements IStateSource {
  private isDisposed = false;

  // Active viewport: rows × cols array of renderer-ready cells (converted from
  // the wire shape in onFrame).
  private active: TerminalCell[][] = [];

  // Current frame's grapheme cluster table (index 0 is a reserved placeholder).
  // Transient: only read while converting that frame's cells in onFrame().
  private graphemes: string[] = [];

  // Resolved grapheme cluster string per active cell, parallel to `active`.
  // Resolved eagerly at ingest because a cell's wire grapheme_idx indexes its
  // own frame's table, which is already gone when the renderer asks for it.
  private activeGraphemes: (string | undefined)[][] = [];

  // Sparse per-row palette index map parallel to `active` (`cols * 3`:
  // `[fg, bg, ul]`, `-1` when non-palette). Allocated only for rows containing
  // at least one palette-indexed color so theme/OSC-4 palette updates can
  // rebake active cells in place without a full redraw.
  private activePaletteIndices: (Int16Array | undefined)[] = [];

  // Default fg/bg of cells without a color of their own. Overridable via setTheme()
  // so the embedder theme drives default-colored cells; sensible light-on-dark
  // fallback until a theme is pushed.
  private defaultFg: Rgb3 = [220, 220, 220];
  private defaultBg: Rgb3 = [30, 30, 30];

  // Per-instance 256-color palette. Starts as the standard xterm palette; the
  // first 16 ANSI entries are overridden by setTheme() so SGR 30-37/90-97 match
  // the configured terminal theme. Copied per instance so the shared module
  // XTERM_PALETTE is never mutated.
  private palette: Rgb3[] = XTERM_PALETTE.slice();

  // Program-driven color overrides (OSC 4 / 10 / 11). Replaced wholesale whenever a frame
  // carries `color_overrides` (Incremental omission = unchanged; Full omission = reset).
  // Checked BEFORE the theme palette / defaults during resolution. The producer sends a full
  // frame whenever these change, so applying them before that frame's rows are baked keeps
  // every resident cell consistent.
  private overridePalette = new Map<number, Rgb3>();
  private overrideFg: Rgb3 | null = null;
  private overrideBg: Rgb3 | null = null;
  // Cursor color override (OSC 12). Unlike fg/bg it is not baked into cells —
  // the renderer reads it live via getCursorColorOverride() when painting the
  // cursor rect. Replaced wholesale with the rest of the table.
  private overrideCursor: Rgb3 | null = null;

  // OSC 133 semantic marks. Per-active-row semantic (0 none, 1 prompt, 2 prompt
  // continuation), parallel to `active`. Wire rows omit the field for 0.
  private rowSemantics: number[] = [];
  // offset → semantic for fetched scrollback rows (resident-only, like the
  // scrollback cell cache; never triggers a fetch on read).
  private scrollbackSemantics = new Map<number, number>();

  // Kitty graphics. Current placement list (wire order). Replaced wholesale whenever a frame
  // carries `graphics` (empty = clear). Incremental omission is unchanged; Full omission
  // resets the list.
  private graphicsPlacements: GraphicsPlacement[] = [];
  // image id → decoded bitmap. Replaced on re-transmission. The producer's
  // eviction events are authoritative; a local bounded LRU is the backstop for
  // custom producers and decoded PNG expansion beyond encoded-byte budgets.
  private images = new Map<number, ImageBitmap>();
  private imageDecodedBytes = new Map<number, number>();
  private imageLastAccess = new Map<number, number>();
  private imageResidentBytes = 0;
  private imageAccessCounter = 0;
  // image id → latest ingest token, so a slow decode of an old transmission
  // can never overwrite a newer one that resolved first.
  private imageIngestTokens = new Map<number, number>();
  // Every pending decode retains its source bytes and eventual RGBA bitmap.
  // Reservations include superseded decodes until they settle so replacement
  // storms cannot exceed the terminal-wide peak budget.
  private pendingImageReservations = new Map<number, number>();
  private pendingImageBytes = 0;
  private imageIngestCounter = 0;
  // Injectable decode seam (see ImageDecoder). Lazily defaults to
  // createImageBitmap at call time so constructing the source never touches
  // the global (absent in happy-dom/jsdom test environments).
  private imageDecoder?: ImageDecoder;

  // Set of row indices that changed since the last clearDirty() call.
  private dirtyRows = new Set<number>();

  // True when the last onFrame() processed a full_redraw — cleared by clearDirty().
  private fullRedraw = false;
  private renderScrollDamage: { offset: number; dirtyRows: Set<number> } | null = null;

  private cursor: {
    x: number;
    y: number;
    visible: boolean;
    blinking: boolean;
    followsDefaults?: boolean;
    style: "block" | "bar" | "underline";
  } = { x: 0, y: 0, visible: true, blinking: false, style: "block" };

  // Terminal mode bitfield (see ModeBits above).
  private modes = 0;

  // Default to black-on-white until the producer sends a frame with explicit color data.
  private colors: { foreground: RGB; background: RGB } = {
    foreground: { r: 0, g: 0, b: 0 },
    background: { r: 255, g: 255, b: 255 },
  };

  // Scrollback (on-demand paging): the producer's history ring is the source of truth.
  // We learn its size from each frame's `scrollback_total` and lazily fetch the visible
  // window through `onScrollbackRequest`. Fetched rows
  // are cached by absolute offset (0 = oldest line currently in the ring).

  private scrollbackTotal = 0;

  // Producer-provided monotonic history content revision. This changes when the
  // ring advances at capacity even though `scrollbackTotal` stays the same.
  private scrollbackRevision = 0;
  private scrollbackOrigin = 0;
  private scrollbackEpoch: number | undefined;

  // offset → renderer-ready cells, plus the generation the entry was fetched at.
  private scrollbackCache = new Map<number, TerminalCell[]>();
  private scrollbackCacheGen = new Map<number, number>();
  private scrollbackDirtyRows = new Set<number>();
  // offset → resolved grapheme cluster string per cell (undefined = single
  // codepoint). Parallel to scrollbackCache; resolved at fetch from the
  // window's own grapheme table (cell grapheme_idx is window-local).
  private scrollbackGraphemes = new Map<number, (string | undefined)[]>();
  // URI resolved at page ingest so cached rows can be re-anchored when the
  // ring origin advances without depending on their old page-local id table.
  private scrollbackHyperlinkUris = new Map<number, (string | undefined)[]>();
  // offset → whether the scrollback line is soft-wrapped. Populated at fetch
  // from the window's per-row wrapped flags.
  private scrollbackWrapped = new Map<number, boolean>();

  // Bounded page LRU. Cell count is tracked separately because one 200-row
  // page can range from a handful of cells to hundreds of thousands.
  private scrollbackPageCells = new Map<number, number>();
  private scrollbackPageAccess = new Map<number, number>();
  private scrollbackResidentCells = 0;
  private scrollbackAccessCounter = 0;
  private lastTouchedScrollbackPage = -1;

  // Bumped whenever cached offsets may have changed. Entries from an older
  // generation are never served under the new revision.
  private scrollbackGen = 0;

  // Page index → in-flight fetch promise. Stored (not just a Set) so a
  // fire-and-forget requestScrollbackPage and an awaited prefetchScrollback that
  // race on the same page await the SAME fetch — otherwise prefetch could
  // resolve before the page is resident and the resident-only search scan would
  // miss matches on it.
  private scrollbackInflight = new Map<number, Promise<void>>();

  // Failed pages back off instead of being re-requested by every paint. The
  // map is itself bounded because a producer can advertise a very large ring.
  private scrollbackFailures = new Map<number, { attempts: number; retryAt: number }>();

  // Rows fetched per scrollback request.
  private static readonly SCROLLBACK_PAGE = TERMINAL_RESOURCE_LIMITS.maxScrollbackPageRows;

  // Hyperlink id → URI lookup built from FrameUpdate.hyperlinks.
  private hyperlinks = new Map<number, string>();

  // Identity of the currently applied producer stream. Sequence numbers have
  // meaning only within this pair; a recreated session gets a new epoch even
  // when its logical session id is reused.
  private streamSessionId: string | null = null;
  private streamEpoch: string | null = null;
  // Highest sequence seen for a not-yet-adopted identity. This closes the
  // attach race where an Incremental arrives before its epoch's Full: a delayed
  // older Full cannot establish a snapshot that omits the observed update.
  private pendingStreamIdentity: string | null = null;
  private pendingHighestObservedSeq = 0;
  // Prevent an old producer from becoming current again after a newer epoch
  // has replaced it. Stream changes are rare; cap the tombstones so a terminal
  // cached across many producer restarts still has fixed memory use.
  // Tombstones expire: they exist to block in-flight frames queued from the
  // producer that was just replaced, not to ban an epoch forever — a proxy
  // reattach legitimately re-delivers the remote VT's original epoch after a
  // disconnect dropped the pane to a local shell (value = retirement time).
  private retiredStreamIdentities = new Map<string, number>();
  private static readonly RETIRED_STREAM_LIMIT = 32;
  private static readonly RETIRED_STREAM_TTL_MS = 3000;
  // Set by beginFrameStream() while a new transport subscription is being
  // established. Incrementals are ignored until its authoritative Full lands.
  private awaitingFullFrame = false;
  // beginFrameStream() clears old bitmaps before attach. The producer re-sends
  // live images before its forced Full, so the Full must not clear those fresh
  // arrivals a second time when it switches epochs.
  private imagesPreparedForPendingStream = false;

  // Next expected sequence number. 0 means a gap is awaiting a newer Full.
  private expectedSeq = 0;

  // True after a sequence gap is detected on a partial frame. While desynced we
  // drop partial frames (applying them against stale rows would corrupt the
  // buffer) and wait for a full_redraw to recover.
  private desynced = false;

  // Last time (ms) we asked the producer for a resync redraw, so repeated drops
  // while desynced re-request at most every RESYNC_THROTTLE_MS (covers a lost
  // redraw response) without spamming one request per dropped frame.
  private lastResyncRequest = 0;
  private resyncTimer: ReturnType<typeof setTimeout> | null = null;
  private static readonly RESYNC_THROTTLE_MS = 500;
  private static readonly INCREMENTAL_HYPERLINK_PRUNE_THRESHOLD = 256;

  // Last sequence number actually committed.
  private lastSeq = 0;
  // Highest sequence observed for the active identity, including frames that
  // were dropped after a gap. Recovery Full frames must be newer than this as
  // well as newer than the last committed frame.
  private highestObservedSeq = 0;

  private lastWasFullRedraw = false;

  // Rows with soft-wrap set (active screen only, not scrollback).
  private wrappedRows = new Set<number>();

  /**
   * Creates an empty source. `initialCols` and `initialRows` are given together or not at all.
   */
  constructor(initialCols?: number, initialRows?: number) {
    if ((initialCols === undefined) !== (initialRows === undefined)) {
      throw new TypeError("FrameStateSource requires both initialCols and initialRows");
    }
    if (initialCols !== undefined && initialRows !== undefined) {
      this.resize(initialCols, initialRows);
    }
  }

  /**
   * Mark the start of a transport subscription/reconnection.
   *
   * Existing text/cell pixels remain visible while the transport attaches, but
   * decoded image bitmaps are released immediately to prevent cross-epoch id
   * reuse. No incremental frame may advance state until a Full snapshot
   * re-establishes the stream. Call once before each subscription replacement.
   */
  beginFrameStream(): void {
    if (this.isDisposed) return;
    this.renderScrollDamage = null;
    this.clearStreamImages();
    this.imagesPreparedForPendingStream = true;
    this.awaitingFullFrame = true;
    this.desynced = false;
    this.lastResyncRequest = 0;
    this.clearResyncTimer();
    this.pendingStreamIdentity = null;
    this.pendingHighestObservedSeq = 0;
  }

  /**
   * Set by the embedder to fetch scrollback pages. It resolves to the rows of wire cells, oldest
   * first from `offset`, with their OSC 8 hyperlink table. The source resolves the cells to
   * renderer cells, so color and theme resolution stays in one place. Left unset in tests and
   * standalone use, where scrollback paging is inert.
   */
  onScrollbackRequest?: (
    offset: number,
    len: number,
  ) => Promise<{
    sessionId?: string;
    offset?: number;
    totalRows?: number;
    rows: WireCell[][];
    hyperlinks: HyperlinkEntry[];
    wrapped?: boolean[];
    graphemes?: string[];
    /** Per-row OSC 133 semantic marks, parallel to `rows` (absent = all 0). */
    semantics?: number[];
    /** Stable history identity captured while the producer built this page. */
    scrollbackOrigin?: number;
    scrollbackEpoch?: number;
  }>;

  /**
   * Called when a frame desync is detected, to ask the producer to push a fresh
   * full_redraw so the client can recover. Set by the embedder to the
   * request-redraw hook; left unset in tests and standalone use.
   */
  onResyncRequest?: () => void;

  /** Stable, content-free diagnostics for rejected frame and resource values. */
  onProtocolError?: (error: FrameDecodeError) => void;

  /** Resource-only diagnostic hook (images and scrollback pages/cache budgets). */
  onResourceError?: (error: ResourceDecodeError) => void;

  /** Content-free notification when a resident cache evicts under its budget. */
  onResourceEviction?: (event: ResourceEvictionEvent) => void;

  private frameRejectionCount = 0;
  private resourceRejectionCount = 0;
  private imageEvictionCount = 0;
  private scrollbackPageEvictionCount = 0;
  private lastRejection: { kind: "frame" | "resource"; code: string; path: string } | null = null;

  /** Listeners fired when a lazily-fetched scrollback page becomes resident. */
  private scrollbackPageListeners: Array<(startOffset: number, endOffset: number) => void> = [];

  /**
   * Calls `listener` when a lazily fetched scrollback page becomes resident, with its first and
   * last offsets. The returned handle removes the listener.
   */
  onScrollbackPageLoaded(listener: (startOffset: number, endOffset: number) => void): {
    dispose(): void;
  } {
    if (this.isDisposed) return { dispose() {} };
    this.scrollbackPageListeners.push(listener);
    return this.listenerDisposable(this.scrollbackPageListeners, listener);
  }

  /** Listeners fired after a frame has been applied to the viewport state. */
  private frameAppliedListeners: Array<(update: { full: boolean; dirtyRows: number[] }) => void> =
    [];

  /**
   * Calls `listener` after a frame was applied, with the changed rows; `dirtyRows` is empty for a
   * full redraw. The returned handle removes the listener.
   */
  onFrameApplied(listener: (update: { full: boolean; dirtyRows: number[] }) => void): {
    dispose(): void;
  } {
    if (this.isDisposed) return { dispose() {} };
    this.frameAppliedListeners.push(listener);
    return this.listenerDisposable(this.frameAppliedListeners, listener);
  }

  private renderInvalidatedListeners: Array<() => void> = [];

  /**
   * Calls `listener` after a change that can alter the pixels. The returned handle removes the
   * listener.
   */
  onRenderInvalidated(listener: () => void): { dispose(): void } {
    if (this.isDisposed) return { dispose() {} };
    this.renderInvalidatedListeners.push(listener);
    return this.listenerDisposable(this.renderInvalidatedListeners, listener);
  }

  /** Last program title (OSC 0/2) seen in a frame; "" until one arrives. */
  private title = "";
  /** Listeners fired when a frame carries a changed program title. */
  private titleListeners: Array<(title: string) => void> = [];

  /** Current title, including frames received before a host subscribes. */
  getTitle(): string {
    return this.title;
  }

  /**
   * Calls `listener` when the program sets a new title. The returned handle removes the listener.
   */
  onTitleChange(listener: (title: string) => void): { dispose(): void } {
    if (this.isDisposed) return { dispose() {} };
    this.titleListeners.push(listener);
    return this.listenerDisposable(this.titleListeners, listener);
  }

  private listenerDisposable<T>(listeners: T[], listener: T): { dispose(): void } {
    let active = true;
    return {
      dispose: () => {
        if (!active) return;
        active = false;
        const index = listeners.indexOf(listener);
        if (index >= 0) listeners.splice(index, 1);
      },
    };
  }

  private notifyListeners<T>(listeners: readonly ((value: T) => void)[], value: T): void {
    for (const listener of [...listeners]) {
      try {
        listener(value);
      } catch (error) {
        console.error("[FrameStateSource] listener failed", error);
      }
    }
  }

  private invalidateRender(): void {
    for (const listener of [...this.renderInvalidatedListeners]) {
      try {
        listener();
      } catch (error) {
        console.error("[FrameStateSource] listener failed", error);
      }
    }
  }

  /**
   * Release retained resources: close cached graphics bitmaps (GPU memory),
   * drop scrollback caches, and clear listener arrays. Idempotent; the instance
   * must not be fed further frames after disposal.
   *
   * The Terminal does NOT call this automatically — the state source is
   * caller-supplied, so the owner that constructed it must dispose it on
   * teardown (otherwise GPU memory for Kitty-graphics bitmaps lingers until GC).
   */
  dispose(): void {
    if (this.isDisposed) return;
    this.isDisposed = true;
    this.clearResyncTimer();
    this.invalidateScrollbackCache();
    for (const bitmap of this.images.values()) {
      if (typeof bitmap.close === "function") bitmap.close();
    }
    this.images.clear();
    this.imageDecodedBytes.clear();
    this.imageLastAccess.clear();
    this.imageResidentBytes = 0;
    this.imageAccessCounter = 0;
    // Invalidate in-flight decodes: a bitmap that resolves after dispose finds
    // its token gone, takes the superseded path in ingestImage (closes itself),
    // and never re-populates `images`. Without this, a late decode leaks a
    // bitmap the cleanup loop above already passed.
    this.imageIngestTokens.clear();
    this.pendingImageReservations.clear();
    this.pendingImageBytes = 0;
    this.active = [];
    this.graphemes = [];
    this.activeGraphemes = [];
    this.rowSemantics = [];
    this.wrappedRows.clear();
    this.dirtyRows.clear();
    this.fullRedraw = false;
    this.renderScrollDamage = null;
    this.graphicsPlacements = [];
    this.hyperlinks.clear();
    this.streamSessionId = null;
    this.streamEpoch = null;
    this.pendingStreamIdentity = null;
    this.pendingHighestObservedSeq = 0;
    this.retiredStreamIdentities.clear();
    this.awaitingFullFrame = false;
    this.imagesPreparedForPendingStream = false;
    this.highestObservedSeq = 0;
    this.overridePalette.clear();
    this.activePaletteIndices = [];
    this.overrideFg = null;
    this.overrideBg = null;
    this.overrideCursor = null;
    this.scrollbackTotal = 0;
    this.scrollbackRevision = 0;
    this.scrollbackOrigin = 0;
    this.scrollbackEpoch = undefined;
    this.scrollbackDirtyRows.clear();
    this.title = "";
    this.imageDecoder = undefined;
    this.onScrollbackRequest = undefined;
    this.onResyncRequest = undefined;
    this.onProtocolError = undefined;
    this.onResourceError = undefined;
    this.onResourceEviction = undefined;
    this.scrollbackPageListeners.length = 0;
    this.frameAppliedListeners.length = 0;
    this.renderInvalidatedListeners.length = 0;
    this.titleListeners.length = 0;
  }

  /**
   * Effective fg/bg of cells without a color of their own: OSC 10/11
   * overrides outrank the theme defaults, and DECSCNM (REVERSE_COLORS) swaps
   * the resolved pair while set. Explicit per-cell colors are unaffected.
   */
  private resolvedDefaultFg(): Rgb3 {
    const fg = this.overrideFg ?? this.defaultFg;
    return (this.modes & ModeBits.REVERSE_COLORS) !== 0 ? (this.overrideBg ?? this.defaultBg) : fg;
  }

  private resolvedDefaultBg(): Rgb3 {
    const bg = this.overrideBg ?? this.defaultBg;
    return (this.modes & ModeBits.REVERSE_COLORS) !== 0 ? (this.overrideFg ?? this.defaultFg) : bg;
  }

  /** Palette lookup: OSC 4 overrides outrank the theme ANSI / xterm cube. */
  private resolvePaletteColor(index: number, fallback: Rgb3): Rgb3 {
    return this.overridePalette.get(index) ?? this.palette[index] ?? fallback;
  }

  private resolveColor(c: CellColor, fallback: Rgb3): Rgb3 {
    if (c === "Default") return fallback;
    if ("Palette" in c) return this.resolvePaletteColor(c.Palette, fallback);
    return c.Rgb;
  }

  /**
   * Convert a wire cell to the flat TerminalCell shape the renderer reads.
   *
   * `grapheme` is the cell's resolved cluster string (from the per-frame table),
   * or undefined for a single-codepoint cell. The renderer's `grapheme_len`
   * counts the codepoints beyond the base, and it fetches the actual cluster via
   * getGraphemeString(); here we only need the count to flag multi-codepoint cells.
   */
  private toTerminalCell(c: WireCell, grapheme?: string): TerminalCell {
    const [fr, fg, fb] = this.resolveColor(c.fg, this.resolvedDefaultFg());
    const [br, bg, bb] = this.resolveColor(c.bg, this.resolvedDefaultBg());
    // Underline color (SGR 58/59). Absent or Default = inherit the fg at draw
    // time (ul_colored=false), which keeps the renderer's INVERSE fg swap
    // applying to the underline. Explicit colors resolve through the same
    // override-aware palette path as fg/bg.
    const ul = c.ul;
    const ulColored = ul !== undefined && ul !== "Default";
    const [ur, ug, ub] = ulColored ? this.resolveColor(ul, [fr, fg, fb]) : [fr, fg, fb];
    return {
      codepoint: c.codepoint,
      fg_r: fr,
      fg_g: fg,
      fg_b: fb,
      bg_r: br,
      bg_g: bg,
      bg_b: bb,
      fg_is_default: c.fg === "Default",
      bg_is_default: c.bg === "Default",
      flags: c.flags,
      width: c.width,
      hyperlink_id: c.hyperlink_id,
      grapheme_len: grapheme ? [...grapheme].length - 1 : 0,
      ul_r: ur,
      ul_g: ug,
      ul_b: ub,
      ul_colored: ulColored,
    };
  }

  private blankCell(): TerminalCell {
    const [fr, fg, fb] = this.resolvedDefaultFg();
    const [br, bg, bb] = this.resolvedDefaultBg();
    return {
      codepoint: 0,
      fg_r: fr,
      fg_g: fg,
      fg_b: fb,
      bg_r: br,
      bg_g: bg,
      bg_b: bb,
      fg_is_default: true,
      bg_is_default: true,
      flags: 0,
      width: 1,
      hyperlink_id: 0,
      grapheme_len: 0,
    };
  }

  /**
   * Convert a binary frame row slice directly from the zero-copy Uint32Array
   * cell buffer into renderer cells, mutating `existingCells` in-place when
   * dimensions match so steady-state frames avoid allocating per-cell objects.
   */
  private convertBinaryRow(
    wire: Uint32Array,
    cellStart: number,
    cols: number,
    existingCells?: TerminalCell[],
    existingGraphemes?: (string | undefined)[],
    existingPaletteIndices?: Int16Array,
  ): {
    cells: TerminalCell[];
    graphemes: (string | undefined)[];
    paletteIndices: Int16Array | undefined;
  } {
    const reuse = existingCells !== undefined && existingCells.length === cols;
    const cells: TerminalCell[] = reuse ? existingCells : new Array(cols);
    const graphemes: (string | undefined)[] =
      reuse && existingGraphemes !== undefined && existingGraphemes.length === cols
        ? existingGraphemes
        : new Array(cols);
    let paletteIndices: Int16Array | undefined =
      reuse && existingPaletteIndices !== undefined && existingPaletteIndices.length === cols * 3
        ? existingPaletteIndices
        : undefined;
    let hasPaletteCell = false;
    if (paletteIndices) paletteIndices.fill(-1);

    const defFg = this.resolvedDefaultFg();
    const defBg = this.resolvedDefaultBg();
    const dfr = defFg[0];
    const dfg = defFg[1];
    const dfb = defFg[2];
    const dbr = defBg[0];
    const dbg = defBg[1];
    const dbb = defBg[2];
    const hasOverrides = this.overridePalette.size > 0;
    const overridePalette = this.overridePalette;
    const palette = this.palette;
    const frameGraphemes = this.graphemes;

    let base = cellStart * BINARY_CELL_WORDS;
    for (let i = 0; i < cols; i++, base += BINARY_CELL_WORDS) {
      const codepoint = wire[base];
      const fgPacked = wire[base + 1];
      const bgPacked = wire[base + 2];
      const ulPacked = wire[base + 3];
      const flagsWidth = wire[base + 4];
      const hyperlinkId = wire[base + 5];
      const graphemeIdx = wire[base + 6];

      let fr: number;
      let fg: number;
      let fb: number;
      let fgIdx = -1;
      const fgIsDefault = fgPacked === 0;
      if (fgIsDefault) {
        fr = dfr;
        fg = dfg;
        fb = dfb;
      } else if (fgPacked >>> 24 === 2) {
        fr = (fgPacked >>> 16) & 0xff;
        fg = (fgPacked >>> 8) & 0xff;
        fb = fgPacked & 0xff;
      } else {
        fgIdx = fgPacked & 0xff;
        const entry =
          (hasOverrides ? overridePalette.get(fgIdx) : undefined) ?? palette[fgIdx] ?? defFg;
        fr = entry[0];
        fg = entry[1];
        fb = entry[2];
      }

      let br: number;
      let bg: number;
      let bb: number;
      let bgIdx = -1;
      const bgIsDefault = bgPacked === 0;
      if (bgIsDefault) {
        br = dbr;
        bg = dbg;
        bb = dbb;
      } else if (bgPacked >>> 24 === 2) {
        br = (bgPacked >>> 16) & 0xff;
        bg = (bgPacked >>> 8) & 0xff;
        bb = bgPacked & 0xff;
      } else {
        bgIdx = bgPacked & 0xff;
        const entry =
          (hasOverrides ? overridePalette.get(bgIdx) : undefined) ?? palette[bgIdx] ?? defBg;
        br = entry[0];
        bg = entry[1];
        bb = entry[2];
      }

      let ur: number;
      let ug: number;
      let ub: number;
      let ulIdx = -1;
      const ulColored = ulPacked !== 0;
      if (!ulColored) {
        ur = fr;
        ug = fg;
        ub = fb;
      } else if (ulPacked >>> 24 === 2) {
        ur = (ulPacked >>> 16) & 0xff;
        ug = (ulPacked >>> 8) & 0xff;
        ub = ulPacked & 0xff;
      } else {
        ulIdx = ulPacked & 0xff;
        const entry = (hasOverrides ? overridePalette.get(ulIdx) : undefined) ?? palette[ulIdx];
        ur = entry ? entry[0] : fr;
        ug = entry ? entry[1] : fg;
        ub = entry ? entry[2] : fb;
      }

      if (fgIdx >= 0 || bgIdx >= 0 || ulIdx >= 0) {
        if (!paletteIndices) {
          paletteIndices = new Int16Array(cols * 3);
          paletteIndices.fill(-1);
        }
        paletteIndices[i * 3] = fgIdx;
        paletteIndices[i * 3 + 1] = bgIdx;
        paletteIndices[i * 3 + 2] = ulIdx;
        hasPaletteCell = true;
      }

      const g = graphemeIdx > 0 ? frameGraphemes[graphemeIdx] : undefined;
      graphemes[i] = g;
      const graphemeLen = g ? [...g].length - 1 : 0;
      const flags = flagsWidth & 0xffff;
      const width = flagsWidth >>> 16;

      if (reuse) {
        const target = cells[i];
        target.codepoint = codepoint;
        target.fg_r = fr;
        target.fg_g = fg;
        target.fg_b = fb;
        target.bg_r = br;
        target.bg_g = bg;
        target.bg_b = bb;
        target.fg_is_default = fgIsDefault;
        target.bg_is_default = bgIsDefault;
        target.flags = flags;
        target.width = width;
        target.hyperlink_id = hyperlinkId;
        target.grapheme_len = graphemeLen;
        target.ul_r = ur;
        target.ul_g = ug;
        target.ul_b = ub;
        target.ul_colored = ulColored;
      } else {
        cells[i] = {
          codepoint,
          fg_r: fr,
          fg_g: fg,
          fg_b: fb,
          bg_r: br,
          bg_g: bg,
          bg_b: bb,
          fg_is_default: fgIsDefault,
          bg_is_default: bgIsDefault,
          flags,
          width,
          hyperlink_id: hyperlinkId,
          grapheme_len: graphemeLen,
          ul_r: ur,
          ul_g: ug,
          ul_b: ub,
          ul_colored: ulColored,
        };
      }
    }
    return { cells, graphemes, paletteIndices: hasPaletteCell ? paletteIndices : undefined };
  }

  /**
   * Convert a wire row to renderer cells, resolving each cell's grapheme cluster
   * string from the current frame's table up front. Returns the cells plus a
   * parallel array of cluster strings (undefined = single codepoint) that
   * getGraphemeString() serves to the renderer.
   */
  private convertRow(wire: WireCell[]): {
    cells: TerminalCell[];
    graphemes: (string | undefined)[];
    paletteIndices: Int16Array | undefined;
  } {
    const cells: TerminalCell[] = new Array(wire.length);
    const graphemes: (string | undefined)[] = new Array(wire.length);
    let paletteIndices: Int16Array | undefined;
    for (let i = 0; i < wire.length; i++) {
      const c = wire[i];
      const g = c.grapheme_idx > 0 ? this.graphemes[c.grapheme_idx] : undefined;
      graphemes[i] = g;
      cells[i] = this.toTerminalCell(c, g);
      const fgIdx = typeof c.fg === "object" && "Palette" in c.fg ? c.fg.Palette : -1;
      const bgIdx = typeof c.bg === "object" && "Palette" in c.bg ? c.bg.Palette : -1;
      const ulIdx =
        c.ul !== undefined && typeof c.ul === "object" && "Palette" in c.ul ? c.ul.Palette : -1;
      if (fgIdx >= 0 || bgIdx >= 0 || ulIdx >= 0) {
        if (!paletteIndices) {
          paletteIndices = new Int16Array(wire.length * 3);
          paletteIndices.fill(-1);
        }
        paletteIndices[i * 3] = fgIdx;
        paletteIndices[i * 3 + 1] = bgIdx;
        paletteIndices[i * 3 + 2] = ulIdx;
      }
    }
    return { cells, graphemes, paletteIndices };
  }

  /**
   * Apply the active terminal theme.
   *
   * `foreground`/`background` are for cells without a color. `ansi`, when given, is
   * the 16 ANSI colours (indices 0-15: black, red, …, white, then the bright
   * variants) that override the palette so SGR 30-37/90-97 match the theme
   * rather than the built-in xterm defaults.
   */
  setTheme(foreground: RGB, background: RGB, ansi?: readonly RGB[]): void {
    this.renderScrollDamage = null;
    if (this.isDisposed) return;
    // Capture the RESOLVED defaults (override/DECSCNM-aware): resident cells
    // were baked with these, not necessarily the raw theme values.
    const oldFg = this.resolvedDefaultFg();
    const oldBg = this.resolvedDefaultBg();
    this.defaultFg = [foreground.r, foreground.g, foreground.b];
    this.defaultBg = [background.r, background.g, background.b];
    this.colors = { foreground, background };

    if (ansi) {
      const n = Math.min(16, ansi.length);
      for (let i = 0; i < n; i++) {
        this.palette[i] = [ansi[i].r, ansi[i].g, ansi[i].b];
      }
    }

    // Resident viewport cells bake resolved RGB at ingest. Re-map Default- and
    // Palette-colored cells in place so the visible grid tracks theme and
    // OSC-4 palette swaps synchronously without a one-frame stale flash.
    this.rebakeActiveColors(oldFg, oldBg, Boolean(ansi));

    // Cached scrollback cells were resolved against the previous theme/palette;
    // bump the generation so they re-fetch and re-resolve with the new colours.
    this.invalidateScrollbackCache();
    this.invalidateRender();
  }

  /**
   * Resize the resident viewport immediately. Before the first producer frame this
   * keeps the renderer from collapsing the canvas to 0x0; after a local fit it
   * preserves any resident cells until the producer replies with the authoritative
   * frame for the new PTY size.
   */
  resize(cols: number, rows: number): void {
    if (this.isDisposed) return;
    const { cols: safeCols, rows: safeRows } = validateGridDimensions(
      cols,
      rows,
      "FrameStateSource.resize",
      true,
    );
    const next: TerminalCell[][] = [];
    const nextGraphemes: (string | undefined)[][] = [];
    const nextPaletteIndices: (Int16Array | undefined)[] = [];
    const nextSemantics: number[] = [];

    for (let y = 0; y < safeRows; y++) {
      const oldRow = this.active[y] ?? [];
      const oldGraphemes = this.activeGraphemes[y] ?? [];
      const oldPalette = this.activePaletteIndices[y];
      const row: TerminalCell[] = [];
      const graphemes: (string | undefined)[] = [];
      let paletteRow: Int16Array | undefined;
      if (oldPalette) {
        paletteRow = new Int16Array(safeCols * 3);
        paletteRow.fill(-1);
        const copyCols = Math.min(safeCols, Math.floor(oldPalette.length / 3));
        paletteRow.set(oldPalette.subarray(0, copyCols * 3));
      }
      for (let x = 0; x < safeCols; x++) {
        row.push(oldRow[x] ?? this.blankCell());
        graphemes.push(oldGraphemes[x]);
      }
      next.push(row);
      nextGraphemes.push(graphemes);
      nextPaletteIndices.push(paletteRow);
      nextSemantics.push(this.rowSemantics[y] ?? 0);
    }

    this.active = next;
    this.activeGraphemes = nextGraphemes;
    this.activePaletteIndices = nextPaletteIndices;
    this.rowSemantics = nextSemantics;
    this.wrappedRows.clear();
    this.dirtyRows.clear();
    for (let y = 0; y < safeRows; y++) this.dirtyRows.add(y);
    this.invalidateRenderBaseline();
    this.invalidateRender();
  }

  /**
   * Re-map resident `active` cells whose fg/bg resolved from defaults (and, when
   * `rebakePalette` is true, palette-indexed fg/bg/ul cells) to the current
   * theme/override colors, marking affected rows dirty so the renderer repaints.
   */
  private rebakeActiveColors(oldFg: Rgb3, oldBg: Rgb3, rebakePalette: boolean): void {
    const [ofr, ofg, ofb] = oldFg;
    const [obr, obg, obb] = oldBg;
    const [nfr, nfg, nfb] = this.resolvedDefaultFg();
    const [nbr, nbg, nbb] = this.resolvedDefaultBg();
    for (let y = 0; y < this.active.length; y++) {
      const row = this.active[y];
      if (!row) continue;
      const paletteRow = rebakePalette ? this.activePaletteIndices[y] : undefined;
      for (let x = 0; x < row.length; x++) {
        const c = row[x];
        if (c.fg_is_default && c.fg_r === ofr && c.fg_g === ofg && c.fg_b === ofb) {
          c.fg_r = nfr;
          c.fg_g = nfg;
          c.fg_b = nfb;
          if (!c.ul_colored) {
            c.ul_r = nfr;
            c.ul_g = nfg;
            c.ul_b = nfb;
          }
        }
        if (c.bg_is_default && c.bg_r === obr && c.bg_g === obg && c.bg_b === obb) {
          c.bg_r = nbr;
          c.bg_g = nbg;
          c.bg_b = nbb;
        }
        if (paletteRow) {
          const base = x * 3;
          const fgIdx = paletteRow[base];
          if (fgIdx >= 0) {
            const [r, g, b] = this.resolvePaletteColor(fgIdx, [nfr, nfg, nfb]);
            c.fg_r = r;
            c.fg_g = g;
            c.fg_b = b;
            if (!c.ul_colored) {
              c.ul_r = r;
              c.ul_g = g;
              c.ul_b = b;
            }
          }
          const bgIdx = paletteRow[base + 1];
          if (bgIdx >= 0) {
            const [r, g, b] = this.resolvePaletteColor(bgIdx, [nbr, nbg, nbb]);
            c.bg_r = r;
            c.bg_g = g;
            c.bg_b = b;
          }
          const ulIdx = paletteRow[base + 2];
          if (ulIdx >= 0 && c.ul_colored) {
            const [r, g, b] = this.resolvePaletteColor(ulIdx, [c.fg_r, c.fg_g, c.fg_b]);
            c.ul_r = r;
            c.ul_g = g;
            c.ul_b = b;
          }
        }
      }
      this.dirtyRows.add(y);
    }
  }

  /**
   * Apply a single {@link FrameUpdate} and schedule a render. Call this for
   * every frame your producer emits — frame arrival drives painting.
   *
   * Must run on the main thread (the same tick the renderer reads on). A `Full`
   * payload replaces the active buffer; an `Incremental` payload patches the
   * named rows and must arrive in `sequence` order. A sequence gap (dropped
   * frame) triggers a throttled `onResyncRequest()` so the producer can push a
   * fresh full redraw; until `onResyncRequest` is wired, a gap is unrecoverable.
   *
   * Safe to call before the renderer exists; reads before the first frame
   * return empty/default state.
   *
   * @param value The next untrusted frame value from the producer.
   */
  onFrame(value: unknown): void {
    if (this.isDisposed) return;
    let frame: FrameUpdate;
    try {
      frame = decodeFrameUpdate(value, {
        rows: this.active.length,
        cols: this.active[0]?.length ?? 0,
      });
    } catch (error) {
      const protocolError =
        error instanceof FrameDecodeError
          ? error
          : new FrameDecodeError("invalid_shape", "frame", "frame: runtime decode failed");
      this.reportProtocolError(protocolError);
      this.enterDesync(this.observeRejectedFrameSequence(value), false);
      return;
    }
    try {
      this.applyFrame(frame);
    } catch {
      // This is an internal invariant failure: the decoder has already walked
      // every nested value. Keep diagnostics content-free and recover rather
      // than leaking terminal data through an exception object.
      this.reportProtocolError(
        new FrameDecodeError(
          "apply_failed",
          "frame",
          "frame: validated frame could not be applied",
        ),
      );
      this.enterDesync(frame.sequence, false);
    }
  }

  private observeRejectedFrameSequence(value: unknown): number {
    if (typeof value !== "object" || value === null) return this.expectedSeq;
    const raw = value as {
      sequence?: unknown;
      session_id?: unknown;
      stream_epoch?: unknown;
    };
    const sequence = raw.sequence;
    if (!Number.isSafeInteger(sequence) || (sequence as number) <= 0) {
      return this.expectedSeq;
    }
    const seq = sequence as number;
    const sessionId = typeof raw.session_id === "string" ? raw.session_id : "";
    const streamEpoch = typeof raw.stream_epoch === "string" ? raw.stream_epoch : "";
    const hasCurrent = this.streamSessionId !== null && this.streamEpoch !== null;
    if (hasCurrent && sessionId === this.streamSessionId && streamEpoch === this.streamEpoch) {
      this.highestObservedSeq = Math.max(this.highestObservedSeq, seq);
    } else if (streamEpoch.length > 0) {
      const key = this.streamIdentityKey(sessionId, streamEpoch);
      if (!this.isRetiredStream(key)) {
        this.observePendingStream(key, seq);
      }
    }
    return seq;
  }

  private reportProtocolError(error: FrameDecodeError): void {
    this.frameRejectionCount++;
    this.lastRejection = { kind: "frame", code: error.code, path: error.path };
    console.error(
      `[FrameStateSource] frame rejected (${error.code} at ${error.path}); requesting resync`,
    );
    this.notifyProtocolError(error);
  }

  private reportResourceError(error: FrameDecodeError): void {
    this.resourceRejectionCount++;
    this.lastRejection = { kind: "resource", code: error.code, path: error.path };
    console.error(`[FrameStateSource] resource rejected (${error.code} at ${error.path})`);
    if (error instanceof ResourceDecodeError) {
      try {
        this.onResourceError?.(error);
      } catch (callbackError) {
        console.error("[FrameStateSource] resource-error callback failed", callbackError);
      }
    }
    this.notifyProtocolError(error);
  }

  private reportResourceEviction(resource: ResourceEvictionEvent["resource"]): void {
    const total =
      resource === "image" ? ++this.imageEvictionCount : ++this.scrollbackPageEvictionCount;
    try {
      this.onResourceEviction?.({ resource, reason: "resident-budget", total });
    } catch (callbackError) {
      console.error("[FrameStateSource] resource-eviction callback failed", callbackError);
    }
  }

  private notifyProtocolError(error: FrameDecodeError): void {
    try {
      this.onProtocolError?.(error);
    } catch (callbackError) {
      console.error("[FrameStateSource] protocol-error callback failed", callbackError);
    }
  }

  /**
   * Apply a validated frame's rows, modes, colors, cursor, and scrollback, then
   * mark the result dirty. Any unexpected invariant failure is contained by
   * {@link onFrame}, which requests a fresh full snapshot.
   */
  private applyFrame(frame: FrameUpdate): void {
    const binary: BinaryFramePayload | undefined =
      "Binary" in frame.payload ? frame.payload.Binary : undefined;
    const isFullRedraw = binary ? binary.kind === 0 : "Full" in frame.payload;
    const scroll = binary
      ? binary.kind === 2
        ? { base_sequence: binary.base_sequence!, offset: binary.offset! }
        : undefined
      : "Scroll" in frame.payload
        ? frame.payload.Scroll
        : undefined;
    const isSnapshot = isFullRedraw || scroll !== undefined;
    const identity = this.frameIdentity(frame);
    const hasCurrentIdentity = this.streamSessionId !== null && this.streamEpoch !== null;
    const sameIdentity =
      hasCurrentIdentity &&
      this.streamSessionId === identity.sessionId &&
      this.streamEpoch === identity.streamEpoch;
    const identityChanged = hasCurrentIdentity && !sameIdentity;
    // The steady-state path compares the two component strings directly and
    // avoids constructing a compound key for every frame. Keys are needed only
    // while a stream is first observed or replaced.
    const incomingIdentityKey = sameIdentity
      ? null
      : this.streamIdentityKey(identity.sessionId, identity.streamEpoch);
    const retiredIdentity =
      identityChanged && incomingIdentityKey !== null && this.isRetiredStream(incomingIdentityKey);
    const previousHighestObserved = sameIdentity ? this.highestObservedSeq : 0;
    const pendingHighestObserved =
      incomingIdentityKey !== null && this.pendingStreamIdentity === incomingIdentityKey
        ? this.pendingHighestObservedSeq
        : 0;

    // A producer epoch may replace the current stream only with a Full frame.
    // Once replaced, a retired epoch can never roll the source back. Legacy
    // producers (no epoch) retain their old single-stream behavior.
    //
    // Exception: an owner that called beginFrameStream() has deliberately
    // re-subscribed and is waiting for the authoritative snapshot, so a Full
    // may re-adopt a just-retired identity. That is a Session the viewer
    // switched back to, not a stale producer racing a handoff — which stays
    // blocked, because such a frame arrives with no subscription pending.
    if (identityChanged && retiredIdentity && !(isFullRedraw && this.awaitingFullFrame)) return;
    if ((!hasCurrentIdentity || identityChanged) && identity.epochAware && !isFullRedraw) {
      this.observePendingStream(incomingIdentityKey!, frame.sequence);
      this.enterDesync(frame.sequence);
      return;
    }
    if (identityChanged && !isFullRedraw) {
      this.observePendingStream(incomingIdentityKey!, frame.sequence);
      this.enterDesync(frame.sequence);
      return;
    }

    const legacyRestart =
      isFullRedraw && this.awaitingFullFrame && !identity.epochAware && sameIdentity;

    // Full frames may jump FORWARD to recover from a gap, but a delayed or
    // duplicated Full in the same epoch must never roll newer state backward.
    const staleAppliedFrame = sameIdentity && frame.sequence <= this.lastSeq;
    const staleRecoverySnapshot =
      isFullRedraw &&
      frame.sequence <= (sameIdentity ? previousHighestObserved : pendingHighestObserved);
    if ((staleAppliedFrame || staleRecoverySnapshot) && !legacyRestart) {
      if (this.awaitingFullFrame || (isFullRedraw && this.desynced)) {
        this.enterDesync(frame.sequence);
      }
      return;
    }

    if (sameIdentity) {
      this.highestObservedSeq = Math.max(this.highestObservedSeq, frame.sequence);
    }

    // Scroll v2 names the exact applied baseline, so producer sequences may
    // skip after mailbox coalescing. Incrementals still require every frame.
    const inSequence = this.expectedSeq === 0 || frame.sequence === this.expectedSeq;
    if (
      !isFullRedraw &&
      (this.awaitingFullFrame ||
        (!inSequence && !scroll) ||
        this.desynced ||
        (scroll && scroll.base_sequence !== this.lastSeq))
    ) {
      this.enterDesync(frame.sequence);
      return;
    }

    if (scroll && !this.canReuseScrollRows(frame)) {
      this.reportProtocolError(
        new FrameDecodeError(
          "invalid_value",
          "frame.payload.Scroll",
          "scroll snapshots require unchanged modes and color overrides",
        ),
      );
      this.enterDesync(frame.sequence, false);
      return;
    }

    if (isFullRedraw) {
      this.desynced = false;
      this.lastResyncRequest = 0;
      this.clearResyncTimer();
    }

    // Adopt this frame's color overrides and modes BEFORE converting cells:
    // row baking resolves Palette/Default colors against them (OSC 4/10/11
    // overrides, DECSCNM swap). The producer sends a full frame whenever either
    // changes, so applying first keeps the whole resident grid consistent.
    const prevDefaultFg = this.resolvedDefaultFg();
    const prevDefaultBg = this.resolvedDefaultBg();
    const prevReverse = (this.modes & ModeBits.REVERSE_COLORS) !== 0;
    let colorTableChanged = false;
    let paletteChanged = false;
    if (isSnapshot || frame.color_overrides) {
      // Present = REPLACE the whole table. A Full is authoritative, so an
      // omitted legacy table resets rather than leaking the prior stream's
      // palette/default/cursor overrides.
      const o = frame.color_overrides;
      const nextPalette = new Map((o?.palette ?? []).map(([i, rgb]) => [i, rgb]));
      const nextFg = o?.fg ?? null;
      const nextBg = o?.bg ?? null;
      paletteChanged = !paletteMapEqual(this.overridePalette, nextPalette);
      colorTableChanged =
        !rgbOptionEqual(this.overrideFg, nextFg) ||
        !rgbOptionEqual(this.overrideBg, nextBg) ||
        paletteChanged;
      this.overridePalette = nextPalette;
      this.overrideFg = nextFg;
      this.overrideBg = nextBg;
      this.overrideCursor = o?.cursor ?? null;
    }
    this.modes = frame.modes;
    const reverseChanged = ((this.modes & ModeBits.REVERSE_COLORS) !== 0) !== prevReverse;
    if (colorTableChanged || reverseChanged) {
      // Cached scrollback rows bake effective defaults and palette overrides
      // when fetched; drop them so they re-resolve against the updated colors.
      this.invalidateScrollbackCache();
      if (!isFullRedraw) {
        this.rebakeActiveColors(prevDefaultFg, prevDefaultBg, paletteChanged);
        this.invalidateRenderBaseline();
      }
    }

    // Kitty graphics placements: present = replace the whole list (empty =
    // clear); absent = unchanged. A CHANGED list must force a repaint itself:
    // with no dirty rows and a not-yet-decoded bitmap nothing else marks the
    // frame dirty, so the image would only pop in on the next unrelated
    // repaint.
    const nextGraphics = isSnapshot ? (frame.graphics ?? []) : frame.graphics;
    if (nextGraphics) {
      if (!placementsEqual(nextGraphics, this.graphicsPlacements)) {
        this.invalidateRenderBaseline();
      }
      this.graphicsPlacements = nextGraphics;
    }

    // Adopt this frame's grapheme table before converting cells; convertRow()
    // resolves each cell's cluster string against it.
    this.graphemes = frame.graphemes ?? [];

    if (binary && binary.kind === 0) {
      const rowCount = binary.row_count;
      const rowMeta = binary.row_meta;
      const cells = binary.cells;
      const prevActive = this.active;
      const prevGraphemes = this.activeGraphemes;
      const prevPaletteIndices = this.activePaletteIndices;
      const nextActive: TerminalCell[][] = new Array(rowCount);
      const nextGraphemes: (string | undefined)[][] = new Array(rowCount);
      const nextPaletteIndices: (Int16Array | undefined)[] = new Array(rowCount);
      const nextSemantics: number[] = new Array(rowCount);
      this.wrappedRows.clear();

      let cellCursor = 0;
      for (let y = 0; y < rowCount; y++) {
        const w0 = rowMeta[y * 2];
        const w1 = rowMeta[y * 2 + 1];
        const cols = w0 >>> 16;
        const conv = this.convertBinaryRow(
          cells,
          cellCursor,
          cols,
          prevActive[y],
          prevGraphemes[y],
          prevPaletteIndices[y],
        );
        cellCursor += cols;
        nextActive[y] = conv.cells;
        nextGraphemes[y] = conv.graphemes;
        nextPaletteIndices[y] = conv.paletteIndices;
        if ((w1 & 1) !== 0) this.wrappedRows.add(y);
        nextSemantics[y] = (w1 >>> 8) & 0xff;
      }
      this.active = nextActive;
      this.activeGraphemes = nextGraphemes;
      this.activePaletteIndices = nextPaletteIndices;
      this.rowSemantics = nextSemantics;
      this.hyperlinks.clear();
      this.dirtyRows.clear();
      for (let y = 0; y < this.active.length; y++) this.dirtyRows.add(y);
      this.invalidateRenderBaseline();
    } else if ("Full" in frame.payload) {
      const rows = frame.payload.Full;
      const converted = rows.map((r) => this.convertRow(r.cells));
      this.active = converted.map((c) => c.cells);
      this.activeGraphemes = converted.map((c) => c.graphemes);
      this.activePaletteIndices = converted.map((c) => c.paletteIndices);

      this.wrappedRows.clear();
      rows.forEach((r, y) => {
        if (r.wrapped) this.wrappedRows.add(y);
      });

      // The snapshot replaces the whole semantics table (absent = 0).
      this.rowSemantics = rows.map((r) => r.semantic ?? 0);

      this.hyperlinks.clear();

      this.dirtyRows.clear();
      for (let y = 0; y < this.active.length; y++) this.dirtyRows.add(y);
      this.invalidateRenderBaseline();
    } else {
      if (scroll) {
        // Move resolved cells and grapheme strings together; wire grapheme
        // indices from retained rows belong to an older frame's table.
        const offset = scroll.offset;
        // Compose from the last painted grid, including edits before/between
        // scrolls. Never infer a painted baseline from the last received frame.
        const previousDamage = this.renderScrollDamage;
        const totalOffset = offset + (previousDamage?.offset ?? 0);
        const canReuse =
          (!this.fullRedraw || previousDamage !== null) && totalOffset < this.active.length;
        const shiftedDirty = new Set<number>();
        if (canReuse) {
          for (const y of previousDamage?.dirtyRows ?? this.dirtyRows) {
            if (y >= offset) shiftedDirty.add(y - offset);
          }
          for (let y = this.active.length - offset; y < this.active.length; y++) {
            shiftedDirty.add(y);
          }
        }
        this.active = this.active.slice(offset).concat(this.active.slice(0, offset));
        this.activeGraphemes = this.activeGraphemes
          .slice(offset)
          .concat(this.activeGraphemes.slice(0, offset));
        this.activePaletteIndices = this.activePaletteIndices
          .slice(offset)
          .concat(this.activePaletteIndices.slice(0, offset));
        this.rowSemantics = this.rowSemantics
          .slice(offset)
          .concat(this.rowSemantics.slice(0, offset));
        this.wrappedRows = new Set(
          [...this.wrappedRows].filter((y) => y >= offset).map((y) => y - offset),
        );
        // A pinned history viewport can now include newly archived rows.
        // Preserve snapshot repaint semantics while reusing decoded cells.
        this.fullRedraw = true;
        this.renderScrollDamage = canReuse
          ? { offset: totalOffset, dirtyRows: shiftedDirty }
          : null;
        for (let y = 0; y < this.active.length; y++) this.dirtyRows.add(y);
      }
      if (binary) {
        const rowCount = binary.row_count;
        const rowMeta = binary.row_meta;
        const cells = binary.cells;
        let cellCursor = 0;
        for (let i = 0; i < rowCount; i++) {
          const w0 = rowMeta[i * 2];
          const w1 = rowMeta[i * 2 + 1];
          const y = w0 & 0xffff;
          const cols = w0 >>> 16;
          if (y < 0 || y >= this.active.length) {
            this.enterDesync(frame.sequence);
            return;
          }
          const conv = this.convertBinaryRow(
            cells,
            cellCursor,
            cols,
            this.active[y],
            this.activeGraphemes[y],
            this.activePaletteIndices[y],
          );
          cellCursor += cols;
          this.active[y] = conv.cells;
          this.activeGraphemes[y] = conv.graphemes;
          this.activePaletteIndices[y] = conv.paletteIndices;
          if ((w1 & 1) !== 0) {
            this.wrappedRows.add(y);
          } else {
            this.wrappedRows.delete(y);
          }
          this.rowSemantics[y] = (w1 >>> 8) & 0xff;
          this.dirtyRows.add(y);
          this.renderScrollDamage?.dirtyRows.add(y);
        }
      } else {
        const changedRows =
          "Incremental" in frame.payload
            ? frame.payload.Incremental
            : (
                frame.payload as {
                  Scroll: {
                    rows: { y: number; cells: WireCell[]; wrapped: boolean; semantic?: number }[];
                  };
                }
              ).Scroll.rows;
        for (const r of changedRows) {
          if (r.y < 0 || r.y >= this.active.length) {
            // Producer/client disagree on row count (a resize race, or an
            // Incremental arriving before the first Full). Writing past the grid
            // would punch sparse holes — recover with a full redraw instead.
            this.enterDesync(frame.sequence);
            return;
          }
          const conv = this.convertRow(r.cells);
          this.active[r.y] = conv.cells;
          this.activeGraphemes[r.y] = conv.graphemes;
          this.activePaletteIndices[r.y] = conv.paletteIndices;
          if (r.wrapped) {
            this.wrappedRows.add(r.y);
          } else {
            this.wrappedRows.delete(r.y);
          }
          // A rewritten row's semantic is authoritative (absent = 0).
          this.rowSemantics[r.y] = r.semantic ?? 0;
          this.dirtyRows.add(r.y);
          this.renderScrollDamage?.dirtyRows.add(r.y);
        }
      }
    }

    // Reconcile the scrollback ring size and invalidate cached pages whose
    // absolute offsets may have shifted (eviction at the cap, or a reset).
    const streamReset = identityChanged || legacyRestart;
    this.reconcileScrollback(frame, streamReset);

    for (const h of frame.hyperlinks) {
      this.hyperlinks.set(h.id, h.uri);
    }
    if (
      !isFullRedraw &&
      this.hyperlinks.size > FrameStateSource.INCREMENTAL_HYPERLINK_PRUNE_THRESHOLD
    ) {
      this.pruneUnreferencedHyperlinks();
    }

    const shapeToStyle = { Block: "block", Bar: "bar", Underline: "underline" } as const;
    this.cursor = {
      x: frame.cursor.x,
      y: frame.cursor.y,
      visible: frame.cursor.visible,
      blinking: frame.cursor.blinking,
      followsDefaults: frame.cursor.follows_defaults,
      style: shapeToStyle[frame.cursor.shape] ?? "block",
    };

    if (streamReset && !this.imagesPreparedForPendingStream) {
      this.clearStreamImages();
    }
    if (identityChanged) {
      this.retireCurrentStream();
    }
    this.streamSessionId = identity.sessionId;
    this.streamEpoch = identity.streamEpoch;
    if (incomingIdentityKey !== null && this.pendingStreamIdentity === incomingIdentityKey) {
      this.pendingStreamIdentity = null;
      this.pendingHighestObservedSeq = 0;
    }
    if (!sameIdentity || legacyRestart) this.highestObservedSeq = frame.sequence;
    this.awaitingFullFrame = false;
    if (isFullRedraw) this.imagesPreparedForPendingStream = false;
    this.lastSeq = frame.sequence;
    this.lastWasFullRedraw = isFullRedraw;
    this.expectedSeq = frame.sequence + 1;

    // Incremental omission is sticky; Full omission is an authoritative reset.
    // An empty string is a real "title cleared" value in either case.
    const nextTitle = isSnapshot ? (frame.title ?? "") : frame.title;
    if (nextTitle !== undefined && nextTitle !== this.title) {
      this.title = nextTitle;
      this.notifyListeners(this.titleListeners, nextTitle);
    }

    // Announce the applied frame AFTER all state (rows, wrap flags, title, scrollback
    // total) is current, so listeners mapping viewport rows to absolute buffer
    // rows read consistent values. Row-keyed caches (the link detector) depend
    // on this: in frame mode frames are the ONLY content-change signal.
    if (this.frameAppliedListeners.length > 0) {
      let dirtyRows: number[];
      if (isFullRedraw) {
        dirtyRows = [];
      } else if (scroll) {
        dirtyRows = Array.from({ length: this.active.length }, (_, y) => y);
      } else if (binary) {
        dirtyRows = new Array(binary.row_count);
        for (let i = 0; i < binary.row_count; i++) dirtyRows[i] = binary.row_meta[i * 2] & 0xffff;
      } else {
        dirtyRows = (frame.payload as { Incremental: { y: number }[] }).Incremental.map((r) => r.y);
      }
      this.notifyListeners(this.frameAppliedListeners, { full: isFullRedraw, dirtyRows });
    }

    this.invalidateRender();
  }

  /** Grid size of the screen. */
  getDimensions(): { cols: number; rows: number } {
    return {
      cols: this.active[0]?.length ?? 0,
      rows: this.active.length,
    };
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
    return this.cursor;
  }

  /** Cells of screen row `y`, or `null` when `y` is out of range. */
  getLine(y: number): TerminalCell[] | null {
    return this.active[y] ?? null;
  }

  /**
   * Return the full grapheme cluster string for an active cell that carries
   * extra codepoints (ZWJ emoji, flags, combining marks). Resolved eagerly at
   * ingest from each frame's grapheme table; "" when the cell is a single
   * codepoint or out of range.
   */
  getGraphemeString(row: number, col: number): string {
    return this.activeGraphemes[row]?.[col] ?? "";
  }

  /** Whether screen row `y` changed since the last `clearDirty()`. */
  isRowDirty(y: number): boolean {
    return this.dirtyRows.has(y);
  }

  private invalidateRenderBaseline(): void {
    this.fullRedraw = true;
    this.renderScrollDamage = null;
  }

  /** The scroll that moved screen rows since the last paint, or `null`. */
  getRenderScrollDamage(): RenderScrollDamage | null {
    return this.renderScrollDamage;
  }

  /** Whether the whole screen changed, so it must be painted again. */
  needsFullRedraw(): boolean {
    return this.fullRedraw;
  }

  // Lets the renderer hold the cursor solid while output streams, even if the cursor
  // itself doesn't move. O(1); read before clearDirty() clears both.
  /**
   * Whether rows changed since the last `clearDirty()` or a full redraw is pending. The renderer
   * uses it to keep the cursor solid while output streams.
   */
  hasPendingOutput(): boolean {
    return this.dirtyRows.size > 0 || this.fullRedraw;
  }

  /**
   * Clears the change marks of the screen rows, including the pending output that
   * `hasPendingOutput()` reports.
   */
  clearDirty(): void {
    this.dirtyRows.clear();
    this.scrollbackDirtyRows.clear();
    this.fullRedraw = false;
    this.renderScrollDamage = null;
  }

  /** Rows in the scrollback history. */
  getScrollbackLength(): number {
    return this.scrollbackTotal;
  }

  /**
   * Stable identity of the scrollback history, as `origin` and `epoch`, or `null` when the source
   * does not track one.
   */
  getScrollbackIdentity(): { origin: number; epoch: number } | null {
    return this.scrollbackEpoch === undefined
      ? null
      : { origin: this.scrollbackOrigin, epoch: this.scrollbackEpoch };
  }

  /** Whether the scrollback row at `offset` changed since the last paint. */
  isScrollbackRowDirty(offset: number): boolean {
    return this.scrollbackDirtyRows.has(offset);
  }

  /**
   * Cells of a scrollback row; offset zero is the oldest. `null` while the row's page is not
   * resident.
   */
  getScrollbackLine(offset: number): TerminalCell[] | null {
    if (offset < 0 || offset >= this.scrollbackTotal) return null;
    const cached = this.scrollbackCache.get(offset) ?? null;
    const isCurrent = cached !== null && this.scrollbackCacheGen.get(offset) === this.scrollbackGen;
    if (!isCurrent) {
      this.requestScrollbackPage(offset);
    } else {
      this.touchScrollbackPage(Math.floor(offset / FrameStateSource.SCROLLBACK_PAGE));
    }
    return isCurrent ? cached : null;
  }

  /**
   * Same as `getScrollbackLine()`, but never fetches: `null` while the row's page is not resident.
   */
  peekScrollbackLine(offset: number): TerminalCell[] | null {
    // Resident-only: never triggers a fetch (see IStateSource). The incremental
    // search scan relies on this to sweep the ring without a fetch storm.
    if (offset < 0 || offset >= this.scrollbackTotal) return null;
    if (this.scrollbackCacheGen.get(offset) !== this.scrollbackGen) return null;
    const line = this.scrollbackCache.get(offset) ?? null;
    if (line) {
      this.touchScrollbackPage(Math.floor(offset / FrameStateSource.SCROLLBACK_PAGE));
    }
    return line;
  }

  /** Loads the scrollback that fits the resident budget. Resolves when it is loaded. */
  async prefetchScrollback(): Promise<void> {
    // Page the newest bounded history window through the same async path used
    // by rendering. The default ring fits in full at ordinary widths; wider or
    // custom oversized rings still gain useful recent residency without ever
    // defeating the page/cell cache ceilings.
    if (!this.onScrollbackRequest) return;
    const gen = this.scrollbackGen;
    const pageCount = Math.ceil(this.scrollbackTotal / FrameStateSource.SCROLLBACK_PAGE);
    if (pageCount === 0) return;
    const cols = Math.max(1, this.active[0]?.length ?? 0);
    const maxPagesByCells = Math.max(
      1,
      Math.floor(
        TERMINAL_RESOURCE_LIMITS.maxScrollbackCacheCells /
          (FrameStateSource.SCROLLBACK_PAGE * cols),
      ),
    );
    const pageBudget = Math.min(
      pageCount,
      TERMINAL_RESOURCE_LIMITS.maxScrollbackCachePages,
      maxPagesByCells,
    );
    const firstPage = pageCount - pageBudget;
    for (let page = firstPage; page < pageCount; page++) {
      // A theme or history revision can replace the generation mid-prefetch;
      // stop rather than chase a moving ring (the next search runs it again).
      if (gen !== this.scrollbackGen) return;
      const start = page * FrameStateSource.SCROLLBACK_PAGE;
      if (this.scrollbackCacheGen.get(start) === gen && this.scrollbackCache.has(start)) {
        continue;
      }
      // Sequential by design: the generation guard above re-checks between
      // pages so a theme/revision change can abort the prefetch mid-flight;
      // parallelizing would chase a moving ring.
      // eslint-disable-next-line no-await-in-loop
      await this.fetchScrollbackPage(page);
    }
  }

  /**
   * Return the full grapheme cluster string for a scrollback cell that carries
   * extra codepoints. Resolved at fetch from the window's grapheme table; ""
   * when the cell is a single codepoint or out of range.
   */
  getScrollbackGraphemeString(offset: number, col: number): string {
    return this.scrollbackGraphemes.get(offset)?.[col] ?? "";
  }

  /** Whether screen row `y` continues the row before it. */
  isRowWrapped(y: number): boolean {
    return this.wrappedRows.has(y);
  }

  /** Whether the scrollback row at `offset` continues the row before it. */
  isScrollbackRowWrapped(offset: number): boolean {
    return this.scrollbackWrapped.get(offset) ?? false;
  }

  /**
   * OSC 133 semantic mark of a LIVE screen row: 0 = none, 1 = prompt,
   * 2 = prompt continuation. Out-of-range rows are unmarked (0).
   */
  getRowSemantic(y: number): number {
    return this.rowSemantics[y] ?? 0;
  }

  /**
   * OSC 133 semantic mark of the scrollback row at absolute `offset`.
   * Resident-only: populated when the enclosing page is fetched; reading never
   * triggers a fetch, so prompt navigation can sweep the ring safely.
   */
  getScrollbackRowSemantic(offset: number): number {
    return this.scrollbackSemantics.get(offset) ?? 0;
  }

  /**
   * Program-set cursor color (OSC 12), or null when not overridden. Read live
   * by the renderer when painting the cursor (it outranks the theme cursor).
   */
  getCursorColorOverride(): RGB | null {
    const c = this.overrideCursor;
    return c ? { r: c[0], g: c[1], b: c[2] } : null;
  }

  /** Current placement list (wire order; the renderer z-sorts per layer). */
  getGraphicsPlacements(): readonly GraphicsPlacement[] {
    return this.graphicsPlacements;
  }

  /** Decoded bitmap for `imageId`, or null until its transmission decodes. */
  getGraphicsImage(imageId: number): ImageBitmap | null {
    const bitmap = this.images.get(imageId) ?? null;
    if (bitmap) this.imageLastAccess.set(imageId, ++this.imageAccessCounter);
    return bitmap;
  }

  /**
   * Inject the image decode seam (tests; or an embedder-provided decoder).
   * When unset, decoding falls back to the global createImageBitmap.
   */
  setImageDecoder(decoder: ImageDecoder): void {
    this.imageDecoder = decoder;
  }

  private reserveImageDecode(input: DecodedImageTransmission): number {
    if (this.pendingImageReservations.size >= TERMINAL_RESOURCE_LIMITS.maxConcurrentImageDecodes) {
      throw new ResourceDecodeError(
        "limit_exceeded",
        "image.pending",
        `image.pending: exceeds ${TERMINAL_RESOURCE_LIMITS.maxConcurrentImageDecodes} decodes`,
      );
    }

    let repaint = false;
    try {
      while (
        this.imageResidentBytes + this.pendingImageBytes + input.pendingBytes >
        TERMINAL_RESOURCE_LIMITS.maxImageResidentBytes
      ) {
        const evict = this.oldestResidentImage(input.imageId) ?? this.oldestResidentImage();
        if (evict === undefined) {
          throw new ResourceDecodeError(
            "limit_exceeded",
            "image.memory",
            `image.memory: exceeds ${TERMINAL_RESOURCE_LIMITS.maxImageResidentBytes} bytes`,
          );
        }
        const removedLivePixels = this.removeResidentImage(evict);
        this.reportResourceEviction("image");
        repaint = removedLivePixels || repaint;
      }
    } finally {
      if (repaint) this.invalidateRender();
    }

    const token = ++this.imageIngestCounter;
    this.imageIngestTokens.set(input.imageId, token);
    this.pendingImageReservations.set(token, input.pendingBytes);
    this.pendingImageBytes += input.pendingBytes;
    return token;
  }

  private releaseImageReservation(token: number): void {
    const bytes = this.pendingImageReservations.get(token);
    if (bytes === undefined) return;
    this.pendingImageReservations.delete(token);
    this.pendingImageBytes = Math.max(0, this.pendingImageBytes - bytes);
  }

  private handleImageDecodeFailure(imageId: number, token: number): void {
    this.releaseImageReservation(token);
    if (this.imageIngestTokens.get(imageId) !== token) return;
    this.imageIngestTokens.delete(imageId);
    if (this.isDisposed) return;
    // Keep any previously cached bitmap for this id and report a stable,
    // content-free error rather than logging the decoder's exception.
    this.reportResourceError(
      new ResourceDecodeError(
        "invalid_value",
        "image.data",
        "image.data: browser decoder rejected the payload",
      ),
    );
  }

  private oldestResidentImage(excludeId?: number): number | undefined {
    let oldestId: number | undefined;
    let oldestAccess = Number.POSITIVE_INFINITY;
    for (const id of this.images.keys()) {
      if (id === excludeId) continue;
      const access = this.imageLastAccess.get(id) ?? 0;
      if (access < oldestAccess) {
        oldestId = id;
        oldestAccess = access;
      }
    }
    return oldestId;
  }

  /** Close and remove one resident bitmap; return whether live pixels changed. */
  private removeResidentImage(imageId: number): boolean {
    const bitmap = this.images.get(imageId);
    if (!bitmap) return false;
    this.images.delete(imageId);
    this.imageResidentBytes = Math.max(
      0,
      this.imageResidentBytes - (this.imageDecodedBytes.get(imageId) ?? 0),
    );
    this.imageDecodedBytes.delete(imageId);
    this.imageLastAccess.delete(imageId);
    if (typeof bitmap.close === "function") bitmap.close();
    if (!this.graphicsPlacements.some((placement) => placement.image_id === imageId)) {
      return false;
    }
    this.invalidateRenderBaseline();
    return true;
  }

  /**
   * Ingest a Kitty graphics image transmission (pushed by the producer SEPARATELY
   * from frames). `png` data is the encoded PNG bytes; `rgb`/`rgba` are raw
   * row-major pixels (rgb is expanded to rgba with alpha 255). The decoded
   * bitmap is cached by id — a re-transmission of the same id replaces it.
   * Metadata, raw lengths, PNG IHDR dimensions, concurrent work, decoded
   * pixels, and terminal-wide bitmap residency are bounded before allocation.
   *
   * Decoding is async; when the bitmap lands for an id referenced by the
   * current placements, a full redraw and scheduled paint make it visible
   * (the same repaint path a color-override-carrying full frame uses).
   */
  ingestImage(
    imageId: number,
    format: "png" | "rgb" | "rgba",
    width: number,
    height: number,
    data: Uint8Array,
  ): void {
    if (this.isDisposed) return;
    let input: DecodedImageTransmission;
    let token: number;
    try {
      input = decodeImageTransmission(imageId, format, width, height, data);
      token = this.reserveImageDecode(input);
    } catch (error) {
      this.reportResourceError(
        error instanceof FrameDecodeError
          ? error
          : new ResourceDecodeError(
              "invalid_shape",
              "image",
              "image: runtime resource validation failed",
            ),
      );
      return;
    }

    let source: Blob | ImageData;
    try {
      if (input.format === "png") {
        source = new Blob([input.data as BlobPart], { type: "image/png" });
      } else {
        const rgba =
          input.format === "rgba" ? new Uint8ClampedArray(input.data) : expandRgbToRgba(input.data);
        source = makeImageData(rgba, input.width, input.height);
      }
    } catch {
      this.releaseImageReservation(token);
      if (this.imageIngestTokens.get(input.imageId) === token) {
        this.imageIngestTokens.delete(input.imageId);
      }
      this.reportResourceError(
        new ResourceDecodeError(
          "limit_exceeded",
          "image.data",
          "image.data: browser image source allocation failed",
        ),
      );
      return;
    }

    const decode: ImageDecoder = this.imageDecoder ?? ((s) => createImageBitmap(s));
    let decoding: Promise<ImageBitmap>;
    try {
      // Invoke synchronously so a drop/dispose immediately after ingest can
      // invalidate a decoder that has already taken ownership of its source.
      decoding = Promise.resolve(decode(source));
    } catch {
      this.handleImageDecodeFailure(input.imageId, token);
      return;
    }
    void decoding
      .then((bitmap) => {
        this.releaseImageReservation(token);
        if (this.imageIngestTokens.get(input.imageId) !== token) {
          // Superseded (re-transmission or dropImages won the race): release
          // the orphan instead of leaving GPU memory to the GC.
          if (typeof bitmap.close === "function") bitmap.close();
          return;
        }
        this.imageIngestTokens.delete(input.imageId);
        let repaint = false;
        while (
          !this.images.has(input.imageId) &&
          this.images.size >= TERMINAL_RESOURCE_LIMITS.maxResidentImages
        ) {
          const evict = this.oldestResidentImage();
          if (evict === undefined) break;
          const removedLivePixels = this.removeResidentImage(evict);
          this.reportResourceEviction("image");
          repaint = removedLivePixels || repaint;
        }
        const replaced = this.images.get(input.imageId);
        if (replaced) {
          this.imageResidentBytes -= this.imageDecodedBytes.get(input.imageId) ?? 0;
        }
        this.images.set(input.imageId, bitmap);
        this.imageDecodedBytes.set(input.imageId, input.decodedBytes);
        this.imageResidentBytes += input.decodedBytes;
        this.imageLastAccess.set(input.imageId, ++this.imageAccessCounter);
        if (replaced && replaced !== bitmap && typeof replaced.close === "function") {
          replaced.close();
        }
        if (this.graphicsPlacements.some((p) => p.image_id === input.imageId)) {
          // Mirror the color-override repaint path: needsFullRedraw() drives
          // the renderer's forceAll on the scheduled render.
          this.invalidateRenderBaseline();
          repaint = true;
        }
        if (repaint) this.invalidateRender();
      })
      .catch(() => {
        this.handleImageDecodeFailure(input.imageId, token);
      });
  }

  /**
   * Evict cached bitmaps for images the producer freed (ImagesDropped push:
   * LRU eviction, kitty `d=A`/`d=I` frees). Keeps the client cache in step
   * with the producer's 64 MiB store instead of growing unbounded, and closes
   * the stale-bitmap window when an id is reused later (the reuse arrives as
   * a fresh transmission).
   *
   * Bumps the per-id ingest token so an in-flight decode for a dropped id
   * discards on landing (same supersede mechanism as re-transmission). A
   * dropped id referenced by live placements shouldn't happen — the producer
   * sweeps placements before freeing — but repaints defensively: a blank
   * cell beats stale pixels.
   */
  /** Drops the images with these ids from the source. */
  dropImages(imageIds: readonly number[]): void;
  /** A value that is not a list of image ids is reported as a resource error. */
  dropImages(value: unknown): void {
    if (this.isDisposed) return;
    let imageIds: readonly number[];
    try {
      imageIds = decodeImageDropIds(value);
    } catch (error) {
      this.reportResourceError(
        error instanceof FrameDecodeError
          ? error
          : new ResourceDecodeError(
              "invalid_shape",
              "imageDrop",
              "imageDrop: runtime resource validation failed",
            ),
      );
      return;
    }
    let repaint = false;
    for (const id of imageIds) {
      this.imageIngestTokens.delete(id);
      repaint = this.removeResidentImage(id) || repaint;
    }
    if (repaint) this.invalidateRender();
  }

  /**
   * URI of the OSC 8 hyperlink at an absolute buffer row and column, or `null`. See `IStateSource`.
   */
  getHyperlinkUri(row: number, col: number): string | null {
    // `row` is an ABSOLUTE buffer row. On the NORMAL screen, rows below the
    // scrollback length are history. Their ids were resolved at page ingest
    // because they can collide with ids in the live frame.
    // The ALTERNATE screen never shows history (buffer.active is
    // the alt buffer, 0-based with scrollback forced to 0), so the row is a
    // live alt-buffer row even when scrollbackTotal is non-zero.
    if (!this.isAlternateScreen() && row < this.scrollbackTotal) {
      return this.getScrollbackHyperlinkUri(row, col);
    }
    const screenRow = this.isAlternateScreen() ? row : row - this.scrollbackTotal;
    const id = this.active[screenRow]?.[col]?.hyperlink_id ?? 0;
    return id === 0 ? null : (this.hyperlinks.get(id) ?? null);
  }

  /** URI of the OSC 8 hyperlink at a scrollback cell, or `null`. */
  getScrollbackHyperlinkUri(offset: number, col: number): string | null {
    return this.scrollbackHyperlinkUris.get(offset)?.[col] ?? null;
  }

  /** URI of the OSC 8 hyperlink with this id, or `null`. */
  getHyperlinkUriById(id: number): string | null {
    return id === 0 ? null : (this.hyperlinks.get(id) ?? null);
  }

  /** Default foreground and background colors. */
  getColors(): { foreground: RGB; background: RGB } {
    return this.colors;
  }

  /**
   * Query a terminal mode.
   *
   * The producer delivers modes as a compact bitfield, so only the DEC private
   * modes that map to a known bit can be answered; everything else is false.
   *
   * Mode 1 (DECCKM) is the important one: the InputHandler queries it on every
   * key to decide whether arrow/navigation keys emit application-cursor (SS3)
   * sequences. Without this, apps that set DECCKM (vim, less, fzf, …) receive
   * normal-mode arrows.
   */
  getMode(mode: number, isAnsi: boolean): boolean {
    if (isAnsi) return false;
    switch (mode) {
      case 1: // DECCKM — application cursor keys
        return (this.modes & ModeBits.CURSOR_KEY_APP) !== 0;
      case 66: // DECKPAM — application keypad
        return (this.modes & ModeBits.KEYPAD_APP) !== 0;
      case 47:
      case 1047:
      case 1049:
        return this.isAlternateScreen();
      case 9:
        return (this.modes & ModeBits.MOUSE_X10) !== 0;
      case 1000:
        return (this.modes & ModeBits.MOUSE_VT200) !== 0;
      case 1002:
        return (this.modes & ModeBits.MOUSE_BTN_EVENT) !== 0;
      case 1003:
        return (this.modes & ModeBits.MOUSE_ANY_EVENT) !== 0;
      case 1004:
        return this.hasFocusEvents();
      case 1006:
        return (this.modes & ModeBits.MOUSE_SGR) !== 0;
      case 1016:
        return (this.modes & ModeBits.MOUSE_SGR_PIXEL) !== 0;
      case 1007:
        // Default-on: enabled unless the DISABLED bit is present (1007l). Absent
        // bit (older producer) correctly reads as enabled.
        return (this.modes & ModeBits.MOUSE_ALT_SCROLL_DISABLED) === 0;
      case 2004:
        return this.hasBracketedPaste();
      default:
        return false;
    }
  }

  /**
   * Decode the live Kitty keyboard protocol flags from the latest frame's mode
   * bits into the libghostty `KittyKeyFlags` space (0..31).
   *
   * The producer exposes the negotiated enhancement level as five KITTY_KBD_*
   * mode bits (see `read_modes`). The InputHandler consults this to decide when
   * to capture keys it would otherwise pass through (e.g. report-all). The
   * mapping mirrors the producer's: KITTY_KBD_1↔DISAMBIGUATE(1),
   * _2↔REPORT_EVENTS(2), _3↔REPORT_ALTERNATES(4), _4↔REPORT_ALL(8),
   * _5↔REPORT_ASSOCIATED(16).
   */
  getKittyFlags(): number {
    let flags = 0;
    if (this.modes & ModeBits.KITTY_KBD_1) flags |= 1;
    if (this.modes & ModeBits.KITTY_KBD_2) flags |= 2;
    if (this.modes & ModeBits.KITTY_KBD_3) flags |= 4;
    if (this.modes & ModeBits.KITTY_KBD_4) flags |= 8;
    if (this.modes & ModeBits.KITTY_KBD_5) flags |= 16;
    return flags;
  }

  /** Whether the alternate screen is active. */
  isAlternateScreen(): boolean {
    return (this.modes & ModeBits.ALT_SCREEN) !== 0;
  }

  /** Whether the program asked for mouse events. */
  hasMouseTracking(): boolean {
    return (
      (this.modes &
        (ModeBits.MOUSE_X10 |
          ModeBits.MOUSE_VT200 |
          ModeBits.MOUSE_BTN_EVENT |
          ModeBits.MOUSE_ANY_EVENT)) !==
      0
    );
  }

  /** DECSET 1002/1003: button-held motion (drag) reporting. */
  hasButtonMotionMouse(): boolean {
    return (this.modes & (ModeBits.MOUSE_BTN_EVENT | ModeBits.MOUSE_ANY_EVENT)) !== 0;
  }

  /** DECSET 1003: any-motion (bare move) reporting. */
  hasAnyMotionMouse(): boolean {
    return (this.modes & ModeBits.MOUSE_ANY_EVENT) !== 0;
  }

  /** Mode 9 (X10): press-only — set and none of VT200/BTN/ANY also set. */
  isX10Mouse(): boolean {
    return (
      (this.modes & ModeBits.MOUSE_X10) !== 0 &&
      (this.modes &
        (ModeBits.MOUSE_VT200 | ModeBits.MOUSE_BTN_EVENT | ModeBits.MOUSE_ANY_EVENT)) ===
        0
    );
  }

  /** Whether bracketed paste (mode 2004) is on. */
  hasBracketedPaste(): boolean {
    return (this.modes & ModeBits.BRACKETED_PASTE) !== 0;
  }

  /** Whether focus reporting (mode 1004) is on. */
  hasFocusEvents(): boolean {
    return (this.modes & ModeBits.FOCUS_EVENTS) !== 0;
  }

  /** Counters of this source, for diagnostics. */
  getDiagnostics(): FrameStateDiagnostics {
    return {
      sequence: this.awaitingFullFrame ? 0 : this.lastSeq,
      lastRedrawKind:
        this.awaitingFullFrame || this.lastSeq === 0
          ? "none"
          : this.lastWasFullRedraw
            ? "full"
            : "partial",
      dirtyRowCount: this.dirtyRows.size,
      hyperlinkCount: this.hyperlinks.size,
      dimensions: this.getDimensions(),
      sessionId: this.streamSessionId,
      streamEpoch: this.streamEpoch,
      awaitingFullFrame: this.awaitingFullFrame,
      highestObservedSequence: this.highestObservedSeq,
      frameRejectionCount: this.frameRejectionCount,
      resourceRejectionCount: this.resourceRejectionCount,
      imageEvictionCount: this.imageEvictionCount,
      scrollbackPageEvictionCount: this.scrollbackPageEvictionCount,
      residentImageCount: this.images.size,
      residentImageBytes: this.imageResidentBytes,
      residentScrollbackPageCount: this.scrollbackPageCells.size,
      residentScrollbackCellCount: this.scrollbackResidentCells,
      lastRejection: this.lastRejection ? { ...this.lastRejection } : null,
    };
  }

  /**
   * Offsets are absolute from the oldest line currently in the ring. The wire contract
   * makes any explicit revision change authoritative: reflow and ring movement can rewrite
   * rows even when total length grows, so every resident page is discarded rather than served
   * under the wrong revision. A full redraw without a revision is treated just as
   * conservatively.
   *
   * Content that changes while the total holds steady is not a ring eviction. It is
   * indistinguishable from an in-place screen redraw (a TUI such as Claude Code rewrites rows
   * ~60 times a second without growing history), so treating it as one would invalidate the
   * cache on every frame and discard in-flight scrollback page fetches.
   *
   * The producer-side `scrollback_revision` is the explicit signal that separates real history
   * movement from in-place TUI redraws with an unchanged revision. See frame-source.test.ts
   * "in-place redraw starves scrollback fetch".
   */
  private canReuseScrollRows(frame: FrameUpdate): boolean {
    if (frame.modes !== this.modes) return false;
    const overrides = frame.color_overrides;
    const same = (a: readonly number[] | null, b: readonly number[] | null | undefined): boolean =>
      a == null ? b == null : b != null && a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
    if (
      !same(this.overrideFg, overrides?.fg) ||
      !same(this.overrideBg, overrides?.bg) ||
      !same(this.overrideCursor, overrides?.cursor)
    )
      return false;
    const palette = overrides?.palette ?? [];
    return (
      palette.length === this.overridePalette.size &&
      palette.every(([index, rgb]) => same(this.overridePalette.get(index) ?? null, rgb))
    );
  }

  private reconcileScrollback(frame: FrameUpdate, streamReset = false): void {
    const newTotal = frame.scrollback_total ?? 0;
    const hasRevision = frame.scrollback_revision !== undefined;
    const isFullRedraw =
      "Binary" in frame.payload
        ? frame.payload.Binary.kind !== 1
        : "Full" in frame.payload || "Scroll" in frame.payload;
    const newRevision = frame.scrollback_revision ?? (isFullRedraw ? 0 : this.scrollbackRevision);
    const hasStableIdentity =
      frame.scrollback_origin !== undefined && frame.scrollback_epoch !== undefined;
    const newOrigin = frame.scrollback_origin ?? this.scrollbackOrigin;
    const newEpoch = frame.scrollback_epoch;
    const shrank = newTotal < this.scrollbackTotal;
    const revisionChanged = hasRevision && newRevision !== this.scrollbackRevision;
    const legacyFullWithoutRevision = !hasRevision && isFullRedraw;
    const epochChanged =
      hasStableIdentity && this.scrollbackEpoch !== undefined && newEpoch !== this.scrollbackEpoch;

    if (streamReset || legacyFullWithoutRevision || shrank || epochChanged) {
      this.invalidateScrollbackCache();
    } else if (hasStableIdentity && newOrigin > this.scrollbackOrigin) {
      this.advanceScrollbackOrigin(newOrigin - this.scrollbackOrigin);
    } else if (!hasStableIdentity && revisionChanged) {
      // Older producers cannot prove which absolute rows survived.
      this.invalidateScrollbackCache();
    }
    this.scrollbackTotal = newTotal;
    this.scrollbackRevision = newRevision;
    this.scrollbackOrigin = newOrigin;
    this.scrollbackEpoch = newEpoch;
  }

  /** Preserve retained absolute rows when a capped history ring evicts from
   * its head. Public APIs stay ring-relative, so resident row keys shift down
   * by the exact origin delta and only evicted rows are discarded. */
  private advanceScrollbackOrigin(delta: number): void {
    if (delta <= 0) return;
    this.scrollbackGen++;
    this.scrollbackInflight.clear();
    this.scrollbackFailures.clear();
    const gen = this.scrollbackGen;
    const shift = <T>(map: Map<number, T>): void => {
      const retained = [...map.entries()]
        .map(([offset, value]) => [offset - delta, value] as const)
        .filter(([offset]) => offset >= 0);
      map.clear();
      for (const [offset, value] of retained) map.set(offset, value);
    };
    shift(this.scrollbackCache);
    shift(this.scrollbackGraphemes);
    shift(this.scrollbackHyperlinkUris);
    shift(this.scrollbackWrapped);
    shift(this.scrollbackSemantics);
    const shiftedDirtyRows = [...this.scrollbackDirtyRows]
      .map((offset) => offset - delta)
      .filter((offset) => offset >= 0);
    this.scrollbackDirtyRows.clear();
    for (const offset of shiftedDirtyRows) this.scrollbackDirtyRows.add(offset);
    this.scrollbackCacheGen.clear();
    for (const offset of this.scrollbackCache.keys()) {
      this.scrollbackCacheGen.set(offset, gen);
    }

    // Page membership changes when the origin advances by a non-page-aligned
    // amount. Rebuild bounded LRU accounting from retained rows.
    this.scrollbackPageCells.clear();
    this.scrollbackPageAccess.clear();
    this.scrollbackResidentCells = 0;
    for (const [offset, cells] of this.scrollbackCache) {
      const page = Math.floor(offset / FrameStateSource.SCROLLBACK_PAGE);
      this.scrollbackPageCells.set(page, (this.scrollbackPageCells.get(page) ?? 0) + cells.length);
      this.scrollbackResidentCells += cells.length;
    }
    for (const page of this.scrollbackPageCells.keys()) {
      this.scrollbackPageAccess.set(page, ++this.scrollbackAccessCounter);
    }
    this.lastTouchedScrollbackPage = -1;
  }

  private invalidateScrollbackCache(): void {
    if (this.scrollbackCache.size > 0) this.invalidateRenderBaseline();
    this.scrollbackGen++;
    this.scrollbackInflight.clear();
    this.scrollbackFailures.clear();
    this.scrollbackCache.clear();
    this.scrollbackCacheGen.clear();
    this.scrollbackDirtyRows.clear();
    this.scrollbackGraphemes.clear();
    this.scrollbackHyperlinkUris.clear();
    this.scrollbackWrapped.clear();
    this.scrollbackSemantics.clear();
    this.scrollbackPageCells.clear();
    this.scrollbackPageAccess.clear();
    this.scrollbackResidentCells = 0;
    this.scrollbackAccessCounter = 0;
    this.lastTouchedScrollbackPage = -1;
  }

  private touchScrollbackPage(page: number): void {
    if (!this.scrollbackPageCells.has(page)) return;
    if (this.lastTouchedScrollbackPage === page) return;
    this.lastTouchedScrollbackPage = page;
    this.scrollbackPageAccess.set(page, ++this.scrollbackAccessCounter);
  }

  private oldestScrollbackPage(excludePage?: number): number | undefined {
    let oldestPage: number | undefined;
    let oldestAccess = Number.POSITIVE_INFINITY;
    for (const page of this.scrollbackPageCells.keys()) {
      if (page === excludePage) continue;
      const access = this.scrollbackPageAccess.get(page) ?? 0;
      if (access < oldestAccess) {
        oldestPage = page;
        oldestAccess = access;
      }
    }
    return oldestPage;
  }

  private removeScrollbackPage(page: number): void {
    const start = page * FrameStateSource.SCROLLBACK_PAGE;
    const end = start + FrameStateSource.SCROLLBACK_PAGE;
    for (let offset = start; offset < end; offset++) {
      if (this.scrollbackCache.has(offset)) this.scrollbackDirtyRows.add(offset);
      this.scrollbackCache.delete(offset);
      this.scrollbackCacheGen.delete(offset);
      this.scrollbackGraphemes.delete(offset);
      this.scrollbackHyperlinkUris.delete(offset);
      this.scrollbackWrapped.delete(offset);
      this.scrollbackSemantics.delete(offset);
    }
    this.scrollbackResidentCells = Math.max(
      0,
      this.scrollbackResidentCells - (this.scrollbackPageCells.get(page) ?? 0),
    );
    this.scrollbackPageCells.delete(page);
    this.scrollbackPageAccess.delete(page);
    if (this.lastTouchedScrollbackPage === page) this.lastTouchedScrollbackPage = -1;
  }

  private reserveScrollbackPage(page: number, cellCount: number): void {
    this.removeScrollbackPage(page);
    while (
      this.scrollbackPageCells.size >= TERMINAL_RESOURCE_LIMITS.maxScrollbackCachePages ||
      this.scrollbackResidentCells + cellCount > TERMINAL_RESOURCE_LIMITS.maxScrollbackCacheCells
    ) {
      const evict = this.oldestScrollbackPage(page);
      if (evict === undefined) {
        throw new ResourceDecodeError(
          "limit_exceeded",
          "scrollback.rows",
          "scrollback.rows: page exceeds the resident cache budget",
        );
      }
      this.removeScrollbackPage(evict);
      this.reportResourceEviction("scrollback-page");
    }
  }

  private recordScrollbackFailure(page: number): void {
    const previous = this.scrollbackFailures.get(page);
    const attempts = Math.min((previous?.attempts ?? 0) + 1, 16);
    const delay = Math.min(
      TERMINAL_RESOURCE_LIMITS.scrollbackRetryMaxMs,
      TERMINAL_RESOURCE_LIMITS.scrollbackRetryBaseMs * 2 ** (attempts - 1),
    );
    this.scrollbackFailures.delete(page);
    this.scrollbackFailures.set(page, { attempts, retryAt: Date.now() + delay });
    while (this.scrollbackFailures.size > TERMINAL_RESOURCE_LIMITS.maxScrollbackFailureEntries) {
      const oldest = this.scrollbackFailures.keys().next().value;
      if (oldest === undefined) break;
      this.scrollbackFailures.delete(oldest);
    }
  }

  private frameIdentity(frame: FrameUpdate): {
    sessionId: string;
    streamEpoch: string;
    epochAware: boolean;
  } {
    const sessionId = typeof frame.session_id === "string" ? frame.session_id : "";
    const streamEpoch = typeof frame.stream_epoch === "string" ? frame.stream_epoch : "";
    return {
      sessionId,
      streamEpoch,
      epochAware: streamEpoch.length > 0,
    };
  }

  private currentStreamIdentity(): string | null {
    if (this.streamSessionId === null || this.streamEpoch === null) return null;
    return this.streamIdentityKey(this.streamSessionId, this.streamEpoch);
  }

  private streamIdentityKey(sessionId: string, streamEpoch: string): string {
    return `${sessionId.length}:${sessionId}${streamEpoch}`;
  }

  private observePendingStream(identity: string, sequence: number): void {
    if (this.pendingStreamIdentity !== identity) {
      this.pendingStreamIdentity = identity;
      this.pendingHighestObservedSeq = sequence;
      return;
    }
    this.pendingHighestObservedSeq = Math.max(this.pendingHighestObservedSeq, sequence);
  }

  private retireCurrentStream(): void {
    const current = this.currentStreamIdentity();
    if (!current) return;
    this.retiredStreamIdentities.set(current, Date.now());
    while (this.retiredStreamIdentities.size > FrameStateSource.RETIRED_STREAM_LIMIT) {
      const oldest = this.retiredStreamIdentities.keys().next().value;
      if (oldest === undefined) break;
      this.retiredStreamIdentities.delete(oldest);
    }
  }

  /** Tombstone check with lazy expiry: an entry older than the TTL no longer
   *  blocks the epoch (proxy reattach re-delivers the same remote epoch). */
  private isRetiredStream(identityKey: string): boolean {
    const retiredAt = this.retiredStreamIdentities.get(identityKey);
    if (retiredAt === undefined) return false;
    if (Date.now() - retiredAt >= FrameStateSource.RETIRED_STREAM_TTL_MS) {
      this.retiredStreamIdentities.delete(identityKey);
      return false;
    }
    return true;
  }

  private clearStreamImages(): void {
    const repaint = this.images.size > 0 && this.graphicsPlacements.length > 0;
    for (const bitmap of this.images.values()) {
      if (typeof bitmap.close === "function") bitmap.close();
    }
    this.images.clear();
    this.imageDecodedBytes.clear();
    this.imageLastAccess.clear();
    this.imageResidentBytes = 0;
    // Late decodes from the retired stream see their token missing and close
    // themselves instead of repopulating the new epoch's cache.
    this.imageIngestTokens.clear();
    if (repaint) {
      this.invalidateRenderBaseline();
      this.invalidateRender();
    }
  }

  /**
   * Fetch (once per generation) the page enclosing `offset` via the wired
   * `onScrollbackRequest` hook and populate the cache. No-op when the hook is
   * unset (tests and standalone use) or a fetch for this page is already in flight.
   */
  private requestScrollbackPage(offset: number): void {
    const page = Math.floor(offset / FrameStateSource.SCROLLBACK_PAGE);
    // Fire-and-forget; getScrollbackLine serves null meanwhile. Failures are
    // diagnosed and backed off inside fetchScrollbackPage.
    void this.fetchScrollbackPage(page);
  }

  /**
   * Fetch a single scrollback page and populate the cache. Returns a promise
   * that resolves when the page is resident (or immediately when the hook is
   * unset, the page is already in flight, or the fetch is superseded). Shared
   * by the fire-and-forget requestScrollbackPage and the awaited
   * prefetchScrollback so both go through the identical fetch path.
   */
  private fetchScrollbackPage(page: number): Promise<void> {
    if (this.isDisposed || !this.onScrollbackRequest) return Promise.resolve();
    const failure = this.scrollbackFailures.get(page);
    if (failure && Date.now() < failure.retryAt) return Promise.resolve();
    // Coalesce concurrent fetches of the same page onto one promise so an awaiting
    // caller truly waits for residency even when a fire-and-forget
    // `requestScrollbackPage` started the fetch first.
    const existing = this.scrollbackInflight.get(page);
    if (existing) return existing;
    if (this.scrollbackInflight.size >= TERMINAL_RESOURCE_LIMITS.maxConcurrentScrollbackRequests) {
      return Promise.resolve();
    }
    const promise = this.loadScrollbackPage(page).finally(() => {
      if (this.scrollbackInflight.get(page) === promise) {
        this.scrollbackInflight.delete(page);
      }
    });
    this.scrollbackInflight.set(page, promise);
    return promise;
  }

  private async loadScrollbackPage(page: number): Promise<void> {
    if (this.isDisposed || !this.onScrollbackRequest) return;
    const gen = this.scrollbackGen;
    const start = page * FrameStateSource.SCROLLBACK_PAGE;
    try {
      const value: unknown = await this.onScrollbackRequest(
        start,
        FrameStateSource.SCROLLBACK_PAGE,
      );
      if (this.isDisposed || gen !== this.scrollbackGen) return;
      const { rows, hyperlinks, graphemes, wrapped, semantics, cellCount } = decodeScrollbackPage(
        value,
        {
          start,
          requestedRows: FrameStateSource.SCROLLBACK_PAGE,
          totalRows: this.scrollbackTotal,
          sessionId: this.streamSessionId ?? undefined,
          scrollbackOrigin: this.scrollbackOrigin,
          scrollbackEpoch: this.scrollbackEpoch,
        },
      );

      // Window-local hyperlink ids resolve against this page's own table.
      const pageHyperlinks = new Map(hyperlinks.map((entry) => [entry.id, entry.uri]));
      // Cell grapheme_idx values are window-local: resolve each against this
      // page's own grapheme table, store the cluster per offset, and feed it to
      // toTerminalCell so grapheme_len flags multi-codepoint cells.
      const gtable = graphemes ?? [];
      const wflags = wrapped ?? [];
      const sems = semantics ?? [];
      const converted = rows.map((wireCells) => {
        let clusters: (string | undefined)[] | undefined;
        let linkUris: (string | undefined)[] | undefined;
        const cells = new Array<TerminalCell>(wireCells.length);
        for (let col = 0; col < wireCells.length; col++) {
          const cell = wireCells[col];
          const grapheme = cell.grapheme_idx > 0 ? gtable[cell.grapheme_idx] : undefined;
          if (grapheme !== undefined) (clusters ??= new Array(wireCells.length))[col] = grapheme;
          if (cell.hyperlink_id !== 0) {
            (linkUris ??= new Array(wireCells.length))[col] = pageHyperlinks.get(cell.hyperlink_id);
          }
          // History rows are immutable. Unlike live binary rows, their
          // repeated cells are never overwritten in place during a diff.
          const prev = col === 0 ? undefined : wireCells[col - 1];
          cells[col] =
            prev &&
            cell.codepoint === prev.codepoint &&
            cell.width === prev.width &&
            cell.flags === prev.flags &&
            cell.fg === prev.fg &&
            cell.bg === prev.bg &&
            cell.ul === prev.ul &&
            cell.grapheme_idx === prev.grapheme_idx &&
            cell.hyperlink_id === prev.hyperlink_id
              ? cells[col - 1]
              : this.toTerminalCell(cell, grapheme);
        }
        return { cells, clusters, linkUris };
      });

      // Conversion is complete before any resident state changes. Evict old
      // LRU pages only when this whole page is ready to commit.
      this.reserveScrollbackPage(page, cellCount);
      converted.forEach(({ cells, clusters, linkUris }, index) => {
        const offset = start + index;
        this.scrollbackCache.set(offset, cells);
        if (clusters) this.scrollbackGraphemes.set(offset, clusters);
        if (linkUris) this.scrollbackHyperlinkUris.set(offset, linkUris);
        this.scrollbackWrapped.set(offset, wflags[index] ?? false);
        this.scrollbackSemantics.set(offset, sems[index] ?? 0);
        this.scrollbackCacheGen.set(offset, gen);
        this.scrollbackDirtyRows.add(offset);
      });
      this.scrollbackPageCells.set(page, cellCount);
      this.scrollbackResidentCells += cellCount;
      this.touchScrollbackPage(page);
      this.scrollbackFailures.delete(page);
      // Notify row-keyed caches (e.g. the link detector, which may have
      // scanned these rows pre-residency and cached "no links").
      if (rows.length > 0) {
        const range = [start, start + rows.length - 1] as const;
        for (const listener of [...this.scrollbackPageListeners]) {
          try {
            listener(range[0], range[1]);
          } catch (error) {
            console.error("[FrameStateSource] listener failed", error);
          }
        }
        this.invalidateRender();
      }
    } catch (error) {
      // The in-flight entry is cleared by fetchScrollbackPage's finally. Back
      // off render-triggered retries and surface only stable, content-free
      // diagnostics; never log a provider exception or terminal row value.
      if (this.isDisposed || gen !== this.scrollbackGen) return;
      this.recordScrollbackFailure(page);
      this.reportResourceError(
        error instanceof FrameDecodeError
          ? error
          : new ResourceDecodeError(
              "invalid_value",
              "scrollback",
              "scrollback: provider request failed",
            ),
      );
    }
  }

  /**
   * Enter desynced mode after a sequence gap on a partial frame.
   *
   * Drops the offending frame, resets `expectedSeq` so a newer recovering Full
   * may jump over the gap, and asks the producer to push that redraw (throttled).
   * Partial frames are ignored until the redraw arrives.
   *
   * @param receivedSeq - The sequence number of the out-of-order frame.
   * @param logSequenceGap - False when another content-free diagnostic already
   * explains why recovery is required.
   */
  private pruneUnreferencedHyperlinks(): void {
    const live = new Set<number>();
    for (let y = 0; y < this.active.length; y++) {
      const row = this.active[y];
      if (!row) continue;
      for (let x = 0; x < row.length; x++) {
        const id = row[x].hyperlink_id;
        if (id > 0) live.add(id);
      }
    }
    for (const id of this.hyperlinks.keys()) {
      if (!live.has(id)) this.hyperlinks.delete(id);
    }
  }

  private clearResyncTimer(): void {
    if (this.resyncTimer !== null) {
      clearTimeout(this.resyncTimer);
      this.resyncTimer = null;
    }
  }

  private fireResyncRequest(): void {
    try {
      this.onResyncRequest?.();
    } catch (error) {
      console.error("[FrameStateSource] resync callback failed", error);
    }
  }

  private enterDesync(receivedSeq: number, logSequenceGap = true): void {
    if (this.isDisposed) return;
    this.renderScrollDamage = null;
    if (!this.desynced && logSequenceGap) {
      console.warn(
        `[FrameStateSource] sequence gap: expected ${this.expectedSeq}, received ${receivedSeq}. Dropping frames until a newer full redraw.`,
      );
    }
    this.desynced = true;
    // A recovering Full may skip forward; stale Full frames remain rejected.
    this.expectedSeq = 0;

    const now = Date.now();
    const elapsed = now - this.lastResyncRequest;
    if (elapsed >= FrameStateSource.RESYNC_THROTTLE_MS) {
      this.clearResyncTimer();
      this.lastResyncRequest = now;
      this.fireResyncRequest();
    } else if (this.resyncTimer === null) {
      // Schedule one trailing retry for the remainder of the throttle window
      // so a gap arriving just after a previous request still recovers even if
      // no more frames arrive.
      const remaining = FrameStateSource.RESYNC_THROTTLE_MS - elapsed;
      this.resyncTimer = setTimeout(() => {
        this.resyncTimer = null;
        if (this.isDisposed || !this.desynced) return;
        this.lastResyncRequest = Date.now();
        this.fireResyncRequest();
      }, remaining);
    }
  }
}

function rgbOptionEqual(a: Rgb3 | null, b: Rgb3 | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

function paletteMapEqual(a: Map<number, Rgb3>, b: Map<number, Rgb3>): boolean {
  if (a.size !== b.size) return false;
  for (const [index, rgb] of a) {
    const other = b.get(index);
    if (!other || rgb[0] !== other[0] || rgb[1] !== other[1] || rgb[2] !== other[2]) {
      return false;
    }
  }
  return true;
}
