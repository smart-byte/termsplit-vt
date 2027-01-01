/**
 * IStateSource — the renderer's only contract.
 *
 * The renderer, input handling, selection, search, and link detection all read
 * terminal state exclusively through this interface, so the renderer never
 * imports a concrete VT engine. Two implementations ship: `WasmStateSource`
 * (in-process VT engine) and `FrameStateSource` (external frame
 * stream). Implement it yourself to drive the renderer from any VT engine.
 *
 * Lifecycle:
 *   - Reads (`getLine`, `getCursor`, `getDimensions`, …) are valid immediately
 *     but return empty/default state until the first frame/write is applied.
 *   - The renderer is event-driven. Apply an update atomically, then notify
 *     every `onRenderInvalidated` listener once after the new state is readable.
 *     A source that mutates without notifying cannot be rendered reliably.
 *   - `clearDirty()` is called by the renderer after it consumes the dirty set;
 *     `needsFullRedraw()` must answer true until the first full paint.
 *
 * Contract notes:
 *   - `getColors()` returns `{ foreground, background }`; cursor color is
 *     surfaced separately via the optional `getCursorColorOverride()`.
 *   - `needsFullRedraw()` is mandatory — every implementation must answer.
 *   - `getHyperlinkUri(row, col)` takes an ABSOLUTE buffer row: normal-screen
 *     history sits below `getScrollbackLength()`, the live screen above; the
 *     alternate screen is 0-based with no history. Implementations dispatch to
 *     scrollback vs the live frame accordingly.
 *   - Optional members (those marked `?`) may be omitted; callers treat an
 *     absent `getMode`-family/semantic/graphics member as the inert default.
 */

import type { TerminalCell, GraphicsPlacement, RGB } from "./types";

/** Optional paint optimization; ordinary dirty/full flags remain authoritative
 * for consumers that do not reuse pixels. Relative to the last clearDirty(),
 * move old row y + offset to y, then repaint dirtyRows. Sources must compose
 * every intervening update and discard this hint on any baseline invalidation.
 * Only the renderer consumes/acknowledges damage via clearDirty(). */
export interface RenderScrollDamage {
  /** Rows the content moved by since the last paint; positive moves the content up. */
  readonly offset: number;
  /** Rows that changed in addition to the moved ones. */
  readonly dirtyRows: ReadonlySet<number>;
}

/**
 * What a Terminal draws from: dimensions, cursor, rows and scrollback. `FrameStateSource` and
 * `WasmStateSource` implement it.
 */
export interface IStateSource {
  /** Grid size of the screen. */
  getDimensions(): { cols: number; rows: number };
  /** Cursor position, visibility, blinking and style. */
  getCursor(): {
    x: number;
    y: number;
    visible: boolean;
    blinking: boolean;
    followsDefaults?: boolean;
    style: "block" | "bar" | "underline";
  };
  /** Cells of screen row `y`, or `null` when `y` is out of range. */
  getLine(y: number): TerminalCell[] | null;
  /** Text of the grapheme cluster at a screen cell. */
  getGraphemeString(row: number, col: number): string;
  /** Whether screen row `y` changed since the last `clearDirty()`. */
  isRowDirty(y: number): boolean;
  /** Whether the whole screen changed, so it must be painted again. */
  needsFullRedraw(): boolean;
  /** Optional: the scroll that moved screen rows since the last paint, or `null`. */
  getRenderScrollDamage?(): RenderScrollDamage | null;
  /** Clears the change marks of the screen rows. */
  clearDirty(): void;

  /** Rows in the scrollback history. */
  getScrollbackLength(): number;
  /**
   * Stable history identity for preserving a scrolled viewport while a bounded
   * ring appends/evicts. Older/fully-resident sources may omit this and retain
   * conservative length-based anchoring.
   */
  getScrollbackIdentity?(): { origin: number; epoch: number } | null;
  /** Resident history rows whose pixels changed since the preceding paint. */
  isScrollbackRowDirty?(offset: number): boolean;
  /** Cells of a scrollback row; offset zero is the oldest. `null` when the row is not available. */
  getScrollbackLine(offset: number): TerminalCell[] | null;
  /**
   * Resident-only scrollback read: return the row at `offset` ONLY if it is already
   * in memory, otherwise null. Unlike getScrollbackLine this NEVER triggers a fetch,
   * so callers can sweep the whole ring without provoking a fetch storm. In WASM mode
   * all scrollback is already resident, so this is identical to getScrollbackLine.
   */
  peekScrollbackLine(offset: number): TerminalCell[] | null;
  /**
   * Prefetch through the normal async path. Bounded sources load the complete
   * ring when it fits, otherwise the newest window their resident budget can
   * hold. WASM mode resolves immediately (already in memory).
   */
  prefetchScrollback(): Promise<void>;
  /**
   * Optional: register a listener fired when a lazily-fetched scrollback page becomes
   * resident, with the inclusive absolute-offset range it covers. Consumers holding
   * caches keyed by buffer row use this to invalidate. A row scanned before its page
   * arrived may have cached "no links". WASM mode is fully resident and omits it.
   */
  onScrollbackPageLoaded?(listener: (startOffset: number, endOffset: number) => void): {
    dispose(): void;
  };
  /**
   * Optional frame-specific metadata hook, fired after a frame is applied with
   * viewport-relative dirty rows (empty for a full redraw). Row-keyed caches
   * use this to invalidate precisely. It does NOT cover async image work,
   * scrollback residency, theme rebakes, or arbitrary custom mutations and is
   * therefore not a substitute for onRenderInvalidated. Non-frame sources may
   * omit it.
   */
  onFrameApplied?(listener: (update: { full: boolean; dirtyRows: number[] }) => void): {
    dispose(): void;
  };
  /**
   * Register a listener for any source-side change that can alter rendered
   * pixels. Implementations MUST notify after committed frames/writes and after
   * asynchronous visual work such as image decodes, evictions, theme rebakes,
   * resizes, or newly resident scrollback pages. The renderer deliberately does
   * not poll at 60 Hz.
   */
  onRenderInvalidated(listener: () => void): { dispose(): void };
  /**
   * Optional: register a listener fired when a producer frame carries a new
   * program title (OSC 0/2). Frame mode surfaces the title via frames; WASM
   * mode parses it from write() and omits this hook.
   */
  onTitleChange?(listener: (title: string) => void): { dispose(): void };
  /** Text of the grapheme cluster at a scrollback cell. */
  getScrollbackGraphemeString(offset: number, col: number): string;
  /** Whether a row continues the row before it. Live screen rows only (not scrollback). The frame-backed source derives
   *  this from `frame.dirty_rows[].wrapped` / `frame.rows[].wrapped`. */
  isRowWrapped(y: number): boolean;
  /** Whether the scrollback line at absolute `offset` continues the
   *  line before it. Lets selection/copy join wrapped logical lines in history. */
  isScrollbackRowWrapped(offset: number): boolean;
  /** Hyperlink URI at an ABSOLUTE buffer row. Normal-screen rows below
   *  scrollbackLength are history (window-local ids -> page table); rows above,
   *  and all alternate-screen rows, resolve via the live frame's id table. */
  getHyperlinkUri(row: number, col: number): string | null;
  /** Scrollback-row hyperlink by page-local offset (offset 0 = oldest history line). */
  getScrollbackHyperlinkUri(offset: number, col: number): string | null;
  /**
   * Resolve a hyperlink URI by its id (coordinate-agnostic). The id is already known
   * from the scanned cell.
   */
  getHyperlinkUriById(id: number): string | null;

  /** Default foreground and background colors. */
  getColors(): { foreground: RGB; background: RGB };
  /** Whether a mode is set: a DEC private mode, or an ANSI mode when `isAnsi` is true. */
  getMode(mode: number, isAnsi: boolean): boolean;
  /**
   * Live Kitty keyboard protocol flags
   * (DISAMBIGUATE=1, REPORT_EVENTS=2, REPORT_ALTERNATES=4, REPORT_ALL=8,
   * REPORT_ASSOCIATED=16). Optional: callers treat an absent value as 0.
   */
  getKittyFlags?(): number;
  /** How the program wants its keys, see `VtTerminal.getKeyOptions()`. Absent for sources whose
   *  producer encodes the keys. */
  getKeyOptions?(): number;
  /**
   * OSC 133 semantic mark for a LIVE screen row (not scrollback): 0 = none,
   * 1 = prompt, 2 = prompt continuation. Optional: callers treat an absent
   * value as 0.
   */
  getRowSemantic?(y: number): number;
  /** OSC 133 semantic mark for the scrollback row at absolute `offset`.
   *  Resident-only (populated when the page is fetched); 0 when unknown. */
  getScrollbackRowSemantic?(offset: number): number;
  /** Program-set cursor color (OSC 12), or null when not overridden. The
   *  renderer prefers it over the theme cursor color. */
  getCursorColorOverride?(): RGB | null;
  /** Current Kitty graphics placements on the active viewport (wire order). */
  getGraphicsPlacements?(): readonly GraphicsPlacement[];
  /** Decoded bitmap for a transmitted image id, or null until it arrives. */
  getGraphicsImage?(imageId: number): ImageBitmap | null;
  /**
   * Moves animated images on to `now`, in milliseconds of `performance.now()`, before a frame is drawn.
   * Returns the milliseconds until the next picture is due, or null while nothing moves. Absent for
   * sources whose producer sends each picture.
   */
  advanceImages?(now: number): number | null;
  /** Whether the alternate screen is active. */
  isAlternateScreen(): boolean;
  /** Whether the program asked for mouse events. */
  hasMouseTracking(): boolean;
  /** DECSET 1002 or 1003 — button-held motion (drag) reporting is enabled. */
  hasButtonMotionMouse(): boolean;
  /** DECSET 1003 — any-motion (bare move, no button) reporting is enabled. */
  hasAnyMotionMouse(): boolean;
  /** Mode 9 (X10): press-only, no release, no modifier bits in the encoding. */
  isX10Mouse(): boolean;
  /** Whether bracketed paste (mode 2004) is on. */
  hasBracketedPaste(): boolean;
  /** Whether focus reporting (mode 1004) is on. */
  hasFocusEvents(): boolean;

  /**
   * Optional: release retained resources (e.g. GPU bitmaps, caches, listeners).
   * Call when replacing the source or unmounting. The instance must not be used
   * after disposal. Sources with nothing to release may omit it.
   */
  dispose?(): void;
}
