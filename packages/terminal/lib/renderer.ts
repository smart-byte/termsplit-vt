/**
 * High-performance canvas-based renderer that draws the terminal using renderer-facing
 * terminal state sources. Dirty line optimization targets 60 FPS.
 */

import { CoverageClasses } from "./renderers/coverage-classes";
import type {
  AcceleratedCell,
  FrameAccelerator,
  PackedProjection,
  RasterSlot,
} from "./renderers/frame-accelerator";
import type { ITheme } from "./interfaces";
import type { SelectionManager } from "./selection-manager";
import type { RenderScrollDamage } from "./state-source";
import { computeCellMetrics, type FontUnitMetrics } from "./font-metrics";
import {
  validateCanvasBackingStore,
  validateCellMetrics,
  validateDevicePixelRatio,
  validateFontMetrics,
  validateFontSize,
  validateGridDimensions,
  validateLineHeight,
  validateStemDarkening,
} from "./runtime-validation";
import { clearRectSnapped, drawSpriteGlyph, fillRectSnapped, lineThickness } from "./sprite-glyphs";
import type { TerminalCell, GraphicsPlacement, RGB } from "./types";
import { CellFlags, UL_STYLE_MASK, UL_STYLE_SHIFT, UlStyle, leadingColumn } from "./types";

/**
 * Kitty graphics unicode placeholder (U+10EEEE). Cells carrying it are image
 * anchors, not text: the producer derives a graphics placement from them, so
 * the text pass must not paint the codepoint (tofu in every real font) — or
 * its underline, whose color encodes the placement id — under the image.
 */
const KITTY_PLACEHOLDER_CP = 0x10eeee;

/** What a renderer reads from the terminal state: visible rows, the cursor and the dirty rows. */
export interface IRenderable {
  /** The cells of visible row `y`, or null when there is no such row. */
  getLine(y: number): TerminalCell[] | null;
  /** The cursor, with its optional per-frame shape and blink state. */
  getCursor(): {
    /** Column on the screen. */
    x: number;
    /** Row on the screen. */
    y: number;
    /** Whether the cursor is shown. */
    visible: boolean;
    /** Per-frame cursor shape (e.g. from DECSCUSR). Falls back to the
     *  `cursorStyle` option when absent. */
    style?: "block" | "underline" | "bar";
    /** Per-frame blink state. Falls back to the `cursorBlink` option. */
    blinking?: boolean;
    followsDefaults?: boolean;
  };
  /** Grid size in cells. */
  getDimensions(): { cols: number; rows: number };
  /** Whether row `y` changed since the last `clearDirty()`. */
  isRowDirty(y: number): boolean;
  /** Returns true if a full redraw is needed (e.g., screen change) */
  needsFullRedraw?(): boolean;
  /** Scroll that moved rows since the last paint, so the renderer can copy them instead of drawing. */
  getRenderScrollDamage?(): RenderScrollDamage | null;
  /**
   * Whether new terminal output (dirty rows or a screen change) is pending for
   * this frame, i.e. activity that should reset the cursor blink phase even when
   * the cursor itself hasn't moved (e.g. streaming output below a fixed prompt).
   * O(1). Optional — sources that don't implement it simply don't reset blink on
   * output (cursor-movement reset still applies). Must be read before clearDirty().
   */
  hasPendingOutput?(): boolean;
  /** Marks every row clean. Call it after the frame is painted. */
  clearDirty(): void;
  /**
   * Get the full grapheme string for a cell at (row, col).
   * For cells with grapheme_len > 0, this returns all codepoints combined.
   * For simple cells, returns the single character.
   */
  getGraphemeString?(row: number, col: number): string;
  /**
   * Whether the alternate screen is active. The alternate buffer has no
   * scrollback, so search-match mapping must treat scrollback as 0 here. When
   * absent (e.g. in tests), the normal screen is assumed.
   */
  isAlternateScreen?(): boolean;
  /**
   * Program-set cursor color (OSC 12), or null when not overridden. When
   * present it outranks the theme cursor color for the cursor rect. Absent
   * (WASM source / tests) keeps the theme color.
   */
  getCursorColorOverride?(): RGB | null;
  /**
   * Current Kitty graphics placements on the active viewport. z < 0 layers
   * composite after the background pass and before text; z >= 0 after text.
   * Absent or empty = no graphics.
   */
  getGraphicsPlacements?(): readonly GraphicsPlacement[];
  /** Decoded bitmap for a placement's image id, or null until it has been
   *  transmitted — placements without a bitmap draw nothing. */
  getGraphicsImage?(imageId: number): ImageBitmap | null;
}

/** Read access to the scrollback. `getScrollbackLine` returns `null` for an offset outside it. */
export interface IScrollbackProvider {
  /** The cells of scrollback row `offset`, or null when it is outside the scrollback. */
  getScrollbackLine(offset: number): TerminalCell[] | null;
  /** Number of scrollback rows. */
  getScrollbackLength(): number;
  /** Origin and epoch of the scrollback; the epoch changes when a reflow or reset invalidates the row numbering. */
  getScrollbackIdentity?(): { origin: number; epoch: number } | null;
  /** Rows whose resident pixels changed since the preceding paint. */
  isScrollbackRowDirty?(offset: number): boolean;
  /** The full grapheme string of a scrollback cell with more than one codepoint. */
  getScrollbackGraphemeString?(offset: number, col: number): string;
}

/** Width of the canvas-drawn scrollbar track, in CSS px. */
const SCROLLBAR_WIDTH = 8;
/**
 * Right gutter reserved on the canvas so the scrollbar floats clear of the last
 * text column instead of painting over it. The grid is `cols * cellWidth` wide;
 * the canvas is that plus this gutter, and the scrollbar draws inside the gutter.
 * FitAddon subtracts the same amount when proposing cols, so the canvas still
 * fits its container. Must be >= SCROLLBAR_WIDTH.
 */
export const SCROLLBAR_GUTTER = 16;

/**
 * Resolve the source for viewport row `y` when scrolled up by `viewportY`.
 *
 * `viewportY` may be fractional during smooth scroll, but the renderer draws at
 * integer rows (no sub-pixel offset), so the scrollback/screen split floors it.
 * Returns the absolute scrollback offset for a row drawn from history, or `null`
 * when the row comes from the active screen (caller uses `y - floor(viewportY)`
 * as the screen row).
 *
 * Both sides must use the same floored count, or the boundary row is read past the end
 * of scrollback and the screen rows skip `active[0]`.
 */
export function scrollbackOffsetForViewportRow(
  y: number,
  viewportY: number,
  scrollbackLength: number,
): number | null {
  const scrolledLines = Math.floor(viewportY);
  if (scrolledLines <= 0 || y >= scrolledLines) return null;
  return scrollbackLength - scrolledLines + y;
}

/** A single search match in ABSOLUTE buffer coordinates (row 0 = top of
 *  scrollback on the normal screen; row 0 = top of the visible grid on the
 *  alternate screen). */
export interface SearchMatch {
  startRow: number;
  startCol: number;
  endRow: number;
  endCol: number;
}

/**
 * Options of the renderers. Every field is optional; the defaults are the values listed on each
 * field.
 */
export interface RendererOptions {
  /** Font size in CSS pixels. Default: 15. */
  fontSize?: number;
  /** Font family, as in CSS. Default: "monospace". */
  fontFamily?: string;
  /** Cursor shape until a program changes it. Default: "block". */
  cursorStyle?: "block" | "underline" | "bar";
  /** Blink the cursor. Default: false. */
  cursorBlink?: boolean;
  /** Colors. Slots that are not given keep the default theme. */
  theme?: ITheme;
  /** Device pixels per CSS pixel. Default: window.devicePixelRatio. */
  devicePixelRatio?: number;
  /**
   * Canvas backing-store color space (experimental). "display-p3" composites
   * antialiased glyph coverage in gamma-P3 and emits fg/bg via the sRGB→P3
   * matrix Ghostty uses, approximating Ghostty's native macOS rendering.
   * Default "srgb".
   */
  colorSpace?: "srgb" | "display-p3";
  /**
   * When true, the base/row/clear fills use clearRect (alpha 0) instead of an
   * opaque theme-background fill, so the themed DOM behind an alpha:true canvas
   * shows through. Default-bg cells (skipped via `transparentBackground`) then
   * become truly transparent; explicit cell colors, selection, and the cursor
   * still paint. Default false (opaque, preserves golden snapshots).
   */
  allowTransparency?: boolean;
  /**
   * Cell background color treated as transparent: cells whose resolved
   * background equals it are not painted, so the theme background shows
   * through. Defaults to the theme background — which keeps "default" cells
   * transparent while painting explicit colors (including black). Accepts
   * `#rgb` or `#rrggbb`.
   */
  transparentBackground?: string;
  /**
   * Darken glyph stems by re-drawing each glyph at this fraction of its alpha
   * (0..1). Boosts partial-coverage edge pixels — the photometric effect of
   * macOS font smoothing — making text heavier WITHOUT growing its geometry,
   * to compensate for canvas `fillText` rendering lighter than CoreText.
   * 0 disables it (default).
   */
  stemDarkening?: number;
  /**
   * Multiplier on the computed cell height to add line spacing (leading).
   * Canvas can't read the font's hhea line-gap (it runs larger than the
   * fontBoundingBox we measure), so this recovers Ghostty-like line spacing.
   * 1 = the font's natural box (default).
   */
  lineHeight?: number;
  /**
   * Exact font vertical metrics (design units) read from the font's tables.
   * When set, the cell box uses these instead of canvas measurement, matching
   * Ghostty's hhea-based line metrics. Omit to fall back to measurement.
   */
  fontMetrics?: FontUnitMetrics;
  /** Request one coalesced host render after renderer-owned visual state changes. */
  onRequestRender?: () => void;
}

/** Cell size in CSS pixels. `getMetrics()` returns it, and fitting a grid uses it. */
export interface FontMetrics {
  /** Character cell width in CSS pixels. */
  width: number;
  /** Character cell height in CSS pixels. */
  height: number;
  /** Distance from the top of the cell to the text baseline, in CSS pixels. */
  baseline: number;
}

export const DEFAULT_THEME: Required<ITheme> = {
  foreground: "#d4d4d4",
  background: "#1e1e1e",
  cursor: "#ffffff",
  cursorAccent: "#1e1e1e",
  // Selection colors: solid colors that replace cell bg/fg when selected
  // Using Ghostty's approach: selection bg = default fg, selection fg = default bg
  selectionBackground: "#d4d4d4",
  selectionForeground: "#1e1e1e",
  searchMatchBackground: "#d29922",
  searchActiveMatchBackground: "#58a6ff",
  black: "#000000",
  red: "#cd3131",
  green: "#0dbc79",
  yellow: "#e5e510",
  blue: "#2472c8",
  magenta: "#bc3fbc",
  cyan: "#11a8cd",
  white: "#e5e5e5",
  brightBlack: "#666666",
  brightRed: "#f14c4c",
  brightGreen: "#23d18b",
  brightYellow: "#f5f543",
  brightBlue: "#3b8eea",
  brightMagenta: "#d670d6",
  brightCyan: "#29b8db",
  brightWhite: "#ffffff",
};

/** Parse a `#rgb` or `#rrggbb` CSS hex color to RGB. Returns null otherwise. */
function hexToRgb(color: string): { r: number; g: number; b: number } | null {
  const hex = color.trim().replace(/^#/, "");
  const parse = (s: string) => {
    const n = parseInt(s, 16);
    return Number.isNaN(n) ? null : n;
  };
  if (hex.length === 3) {
    const r = parse(hex[0] + hex[0]);
    const g = parse(hex[1] + hex[1]);
    const b = parse(hex[2] + hex[2]);
    return r === null || g === null || b === null ? null : { r, g, b };
  }
  if (hex.length === 6) {
    const r = parse(hex.slice(0, 2));
    const g = parse(hex.slice(2, 4));
    const b = parse(hex.slice(4, 6));
    return r === null || g === null || b === null ? null : { r, g, b };
  }
  return null;
}

const rasterDocuments = new WeakMap<Document, { id: number; fonts: number }>();
let nextRasterDocument = 0;
function rasterDocument(ownerDocument: Document = document): { id: number; fonts: number } {
  let identity = rasterDocuments.get(ownerDocument);
  if (!identity) {
    identity = { id: ++nextRasterDocument, fonts: 0 };
    rasterDocuments.set(ownerDocument, identity);
  }
  return identity;
}

/** Draws the state of a Terminal. `CanvasRenderer` and `WebGPURenderer` implement it. */
export interface TerminalRenderer {
  /** Columns and rows that the canvas currently presents. */
  readonly gridSize: { cols: number; rows: number };
  /** CSS pixels (zero or negative) by which the host translates the canvas for a sub-row scroll. */
  readonly pixelScrollOffset: number;
  /**
   * While a sub-row scroll is painted, the rows between the bottom of the scrollback and the top row
   * of the canvas, which then holds one row more than the grid. Otherwise `null`.
   */
  readonly stripViewportY: number | null;
  /** Cell width in CSS pixels. */
  readonly charWidth: number;
  /** Cell height in CSS pixels. */
  readonly charHeight: number;
  /**
   * Called after every grid resize, including resizes that adopt the grid of a frame. Must not call
   * `resize()`.
   */
  onGridResize?: (cols: number, rows: number, cssWidth: number, cssHeight: number) => void;
  /** Tells the renderer whether its canvas is on screen. */
  setRenderVisible(visible: boolean): void;
  /**
   * Measures the cells again for the current font and resizes the canvas for the same grid.
   * Call it after a web font has loaded. The grid in cells does not change.
   */
  remeasureFont(): void;
  /**
   * Throws when a grid of this size exceeds the cell or backing-pixel budgets. The canvas is not
   * changed.
   */
  validateResize(cols: number, rows: number): void;
  /** Sets the grid to `cols` by `rows` and resizes the canvas to it. */
  resize(cols: number, rows: number): void;
  /**
   * Draws `buffer`. `forceAll` repaints every row instead of the changed ones. `viewportY` may
   * be fractional for a sub-row scroll; `scrollbackProvider` supplies the rows above the screen.
   */
  render(
    buffer: IRenderable,
    forceAll?: boolean,
    viewportY?: number,
    scrollbackProvider?: IScrollbackProvider,
    scrollbarOpacity?: number,
  ): void;
  /** Applies the colors of a theme. */
  setTheme(theme: ITheme): void;
  /** Sets whether the background is erased to transparent, and repaints everything. */
  setAllowTransparency(allow: boolean): void;
  /** Sets the font size and measures the cells again. */
  setFontSize(size: number): void;
  /** Sets the device pixel ratio that the backing store is sized for. */
  setDevicePixelRatio(ratio: number): void;
  /**
   * Sets the font family and measures the cells again. Setting the same string again does nothing.
   */
  setFontFamily(family: string): void;
  /** Sets glyph stem darkening from 0 to 1. Lower values draw lighter glyphs. */
  setStemDarkening(value: number): void;
  /** Sets exact font metrics, or `undefined` to measure the font on the canvas. */
  setFontMetrics(metrics?: FontUnitMetrics): void;
  /** Sets the line height and measures the cells again. */
  setLineHeight(lineHeight: number): void;
  /** Sets the shape of the cursor. */
  setCursorStyle(style: "block" | "underline" | "bar"): void;
  /**
   * Tells the renderer whether the terminal has keyboard focus. Cursor blinking runs only while it
   * has focus.
   */
  setFocused(focused: boolean): void;
  /** Enables or disables cursor blinking. */
  setCursorBlink(enabled: boolean): void;
  /** Cell size and font metrics, in CSS pixels. */
  getMetrics(): FontMetrics;
  /**
   * Font and renderer state for diagnostics. `loadedFaces` lists the faces of the font family and
   * their load status.
   */
  getDiagnostics(): {
    fontFamily: string;
    fontSize: number;
    cellWidth: number;
    cellHeight: number;
    baseline: number;
    devicePixelRatio: number;
    loadedFaces: Array<{ family: string; style: string; weight: string; status: string }>;
  };
  /** The canvas element that the renderer draws into. */
  getCanvas(): HTMLCanvasElement;
  /** Sets the selection that the renderer paints. */
  setSelectionManager(manager: SelectionManager): void;
  /** Highlights search matches; `activeIndex` marks the current one. An empty list clears them. */
  setSearchHighlights(matches: SearchMatch[], activeIndex: number): void;
  /** Sets the OSC 8 hyperlink id under the pointer, which is drawn highlighted. */
  setHoveredHyperlinkId(hyperlinkId: number): void;
  /**
   * Highlights a range of cells under the pointer, for example a detected URL. `null` clears it.
   */
  setHoveredLinkRange(
    range: {
      startX: number;
      startY: number;
      endX: number;
      endY: number;
    } | null,
  ): void;
  /** Clears the canvas and schedules a repaint. */
  clear(): void;
  /** Releases the resources of the renderer. */
  dispose(): void;
  /** Whether the last paint had an image in view. Animated images only keep the terminal painting then. */
  readonly showsImages: boolean;
}

/** Text coverage classes of one raster key; see CanvasRenderer.tintGrey(). */
interface Coverage {
  ctx: CanvasRenderingContext2D;
  /** Font currently set on `ctx`; assigning one re-parses it. */
  font: string;
  classes: CoverageClasses;
  colorGlyphs: Map<string, boolean>;
}
const coverageByKey = new Map<string, Coverage>();

/** Draws the terminal on a 2D canvas. `WebGPURenderer` falls back to it when WebGPU is missing. */
export class CanvasRenderer implements TerminalRenderer {
  protected accelerator?: FrameAccelerator;
  private acceleratedLastFrame = false;
  /** Start and duration of the last Canvas paint after the accelerator rejected a frame. */
  private fallbackStart = -1;
  private fallbackMs = 0;
  private rasterRevision = 0;
  private rasterKeyRevision = -1;
  private rasterFontEpoch = -1;
  private rasterKey = "";

  /** Tells the renderer whether its canvas is on screen. */
  public setRenderVisible(visible: boolean): void {
    this.renderVisible = visible;
    this.syncTextBlink();
    this.accelerator?.setVisible?.(visible);
  }
  private renderVisible = true;
  private textBlinkRows = new Set<number>();
  private textBlinkVisible = true;
  private paintedTextBlinkVisible = true;
  private textBlinkInterval?: number;
  private rasterCanvas?: HTMLCanvasElement;
  private spriteProbe?: HTMLCanvasElement;
  private spriteFits = new Map<string, boolean>();
  private acceleratedColorsSafe = true;
  private acceleratedBaseBackground = 0;

  protected invalidateFrame(force = true): void {
    this.forceNextRender ||= force;
    this.requestRender();
  }

  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private readonly requestRender: () => void;
  private fontSize: number;
  private fontFamily: string;
  private cursorStyle: "block" | "underline" | "bar";
  private cursorBlink: boolean;
  private stemDarkening: number;
  /**
   * One-shot flag: force the next render() to repaint every row regardless of
   * per-row dirty tracking. Live setters that change appearance (e.g.
   * stemDarkening) trip this so existing on-screen content re-renders without
   * waiting for new producer output. Cleared after the frame it forces.
   */
  private forceNextRender = false;
  /**
   * Whether the previous frame had Kitty graphics placements. Image layers
   * repaint the whole grid while visible (alpha layers can't composite over
   * partial repaints), and ONE more full repaint after they clear erases the
   * stale image pixels.
   */
  private hadGraphics = false;

  get showsImages(): boolean {
    return this.hadGraphics;
  }

  private graphicsSnapshot: { key: string; image: ImageBitmap | null | undefined }[] = [];
  private lineHeight: number;
  private fontMetrics?: FontUnitMetrics;
  private gridCols: number = 0;
  private gridRows: number = 0;
  private theme: Required<ITheme>;
  private devicePixelRatio: number;
  private metrics: FontMetrics;

  // Configured "transparent" background (raw option) and its parsed RGB. A
  // cell whose resolved bg matches `transparentBg` is not painted, so the
  // theme background shows through. Defaults to the theme background.
  private transparentBackgroundOption?: string;
  private transparentBg: { r: number; g: number; b: number } | null;
  // When true, background clears erase to transparent (clearRect) instead of an
  // opaque theme-bg fill, letting the themed DOM behind the canvas show through.
  private allowTransparency: boolean;

  private cursorVisible: boolean = true;
  private cursorBlinkInterval?: number;
  private lastCursorPosition: { x: number; y: number } = { x: 0, y: 0 };
  private lastCursorStyle: "block" | "underline" | "bar" = "block";
  // Cached `ctx.font`: the canvas re-parses the font shorthand on every
  // assignment, so we only set it when the computed string changes. Must be
  // reset whenever the context is recreated (see `resize`).
  private currentFont: string = "";
  private textFonts: string[] = [];
  private lastRGB = -1;
  private lastRGBStyle = "";
  private measuredFont = "";
  private measuredGlyphs = new Map<string, boolean>();
  private paintedBuffer: IRenderable | null = null;
  private scrollPixelsValid = false;
  private trackGlyphBounds = false;
  private overflowRows = new Set<number>();
  private glyphBounds = new Map<string, Map<string, boolean>>();

  private invalidatePixelGeometry(): void {
    this.rasterRevision++;
    this.spriteFits.clear();
    this.scrollPixelsValid = false;
    this.glyphBounds.clear();
    this.measuredFont = "";
    this.textFonts = [];
    this.forceNextRender = true;
  }
  // Last-painted cursor visibility, so blink repaints the cursor row only on a
  // visible↔hidden flip rather than every frame while blink is enabled.
  private lastCursorVisible: boolean = true;
  // Last visibility reported by the state source (DEC mode 25 / frame cursor).
  // This is separate from the renderer's blink-phase visibility above.
  private lastSourceCursorVisible: boolean = true;
  private lastCursorColor = -1;

  // Pane focus (per-view render state). Unfocused panes draw a hollow cursor and
  // suppress blink, matching Ghostty's renderer. Not sourced from the frame —
  // focus is a property of the view, not the PTY/producer session.
  private focused: boolean = true;
  private lastFocused: boolean = true;

  private lastViewportY: number = 0;
  private lastViewportAbsoluteTop: number | undefined;
  private lastViewportEpoch: number | undefined;

  private currentViewportY = 0;
  private currentScrollbackLength = 0;
  // Sub-row (pixel) scroll. While viewportY is fractional the canvas holds one
  // extra row: the rows+1 strip at ceil(viewportY), whose row r is row r-1 of
  // floor(viewportY). The host translates the canvas by pixelScrollOffset.
  private overscanRows = 0;
  private rowShift = 0;
  private pixelScrollOffsetPx = 0;
  private currentScrollbackProvider?: IScrollbackProvider;
  private currentBuffer: IRenderable | null = null;

  private selectionManager?: SelectionManager;
  private gutterCanvas?: HTMLCanvasElement;
  // Cached selection coordinates for current render pass (viewport-relative)
  private currentSelectionCoords: {
    startCol: number;
    startRow: number;
    endCol: number;
    endRow: number;
    rectangular?: boolean;
  } | null = null;

  // Search highlight state (absolute buffer coords).
  private searchMatches: SearchMatch[] = [];
  private searchActiveIndex: number = -1;
  // Per-frame: viewport row -> spans to paint. Rebuilt each render().
  private searchSpansByRow: Map<number, { startCol: number; endCol: number; active: boolean }[]> =
    new Map();
  private previousSearchRows: Set<number> = new Set();

  private hoveredHyperlinkId: number = 0;
  private previousHoveredHyperlinkId: number = 0;

  // Regex link hover tracking (for links without hyperlink_id)
  private hoveredLinkRange: { startX: number; startY: number; endX: number; endY: number } | null =
    null;
  private previousHoveredLinkRange: {
    startX: number;
    startY: number;
    endX: number;
    endY: number;
  } | null = null;

  private readonly colorSpace: "srgb" | "display-p3";
  private readonly webKitRasterizer: boolean;
  private readonly fonts?: FontFaceSet;
  private readonly onFontsLoaded = () => {
    // New font faces invalidate cached ink in both backends. Cell measurements
    // belong to the host's remeasure -> fit -> PTY resize transaction: changing
    // them here silently shrinks/expands the existing grid without a refit.
    rasterDocument(this.canvas.ownerDocument).fonts++;
    this.invalidatePixelGeometry();
    this.requestRender();
  };

  /** Creates a Canvas 2D renderer that draws into `canvas`. */
  constructor(canvas: HTMLCanvasElement, options: RendererOptions = {}) {
    const fontSize = validateFontSize(options.fontSize ?? 15, "CanvasRenderer.fontSize");
    const stemDarkening = validateStemDarkening(
      options.stemDarkening ?? 0,
      "CanvasRenderer.stemDarkening",
    );
    const lineHeight = validateLineHeight(options.lineHeight ?? 1, "CanvasRenderer.lineHeight");
    const fontMetrics = options.fontMetrics;
    if (fontMetrics !== undefined) {
      validateFontMetrics(fontMetrics, "CanvasRenderer.fontMetrics");
    }
    const devicePixelRatio = validateDevicePixelRatio(
      options.devicePixelRatio ?? window.devicePixelRatio ?? 1,
      "CanvasRenderer.devicePixelRatio",
    );

    this.canvas = canvas;
    const userAgent =
      (canvas.ownerDocument?.defaultView?.navigator ?? globalThis.navigator)?.userAgent ?? "";
    this.webKitRasterizer =
      /AppleWebKit\//.test(userAgent) && !/(Chrome|Chromium|Edg)\//.test(userAgent);
    this.requestRender = options.onRequestRender ?? (() => {});
    this.colorSpace = options.colorSpace ?? "srgb";
    // An unsupported colorSpace falls back to srgb per the Canvas spec.
    const ctx = canvas.getContext("2d", { alpha: true, colorSpace: this.colorSpace });
    if (!ctx) {
      throw new Error("Failed to get 2D rendering context");
    }
    this.ctx = ctx;

    this.fontSize = fontSize;
    this.fontFamily = options.fontFamily ?? "monospace";
    this.cursorStyle = options.cursorStyle ?? "block";
    this.cursorBlink = options.cursorBlink ?? false;
    this.stemDarkening = stemDarkening;
    this.lineHeight = lineHeight;
    this.fontMetrics = fontMetrics;
    this.theme = { ...DEFAULT_THEME, ...options.theme };
    this.transparentBackgroundOption = options.transparentBackground;
    this.transparentBg = hexToRgb(this.transparentBackgroundOption ?? this.theme.background);
    this.allowTransparency = options.allowTransparency ?? false;
    this.updateAcceleratedColorSupport();
    this.devicePixelRatio = devicePixelRatio;

    this.metrics = this.measureFont();
    this.fonts = canvas.ownerDocument?.fonts;
    this.fonts?.addEventListener("loadingdone", this.onFontsLoaded);

    if (this.cursorBlink) {
      this.startCursorBlink();
    }
  }

  private measureFont(
    fontSize = this.fontSize,
    fontFamily = this.fontFamily,
    // `null` measures the face itself, ignoring the current exact metrics.
    fontMetrics: FontUnitMetrics | null | undefined = this.fontMetrics,
    lineHeight = this.lineHeight,
  ): FontMetrics {
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d")!;

    ctx.font = `${fontSize}px ${fontFamily}`;

    const m = ctx.measureText("M");

    let ascent: number;
    let descent: number;
    let lineGap: number;
    if (fontMetrics) {
      // Exact metrics from the font's tables (matches Ghostty). Width still
      // comes from the measured advance so it tracks what the engine renders.
      const scale = fontSize / fontMetrics.unitsPerEm;
      ascent = fontMetrics.ascent * scale;
      descent = fontMetrics.descent * scale;
      lineGap = fontMetrics.lineGap * scale;
    } else {
      // Prefer the font-level bounding box: its ascent/descent come from the font's own metrics
      // (including descenders). actualBoundingBox* describe only the measured glyph's ink, and
      // 'M' has no descender, so the line height would collapse. Fall back to the ink box, then
      // to size-relative estimates, on engines that don't report fontBoundingBox*.
      ascent = m.fontBoundingBoxAscent || m.actualBoundingBoxAscent || fontSize * 0.8;
      descent = m.fontBoundingBoxDescent || m.actualBoundingBoxDescent || fontSize * 0.2;
      // Canvas exposes no separate line-gap metric.
      lineGap = 0;
    }

    const metrics = computeCellMetrics({ ascent, descent, lineGap, advance: m.width }, lineHeight);
    validateCellMetrics(metrics, "CanvasRenderer.metrics");
    return metrics;
  }

  /**
   * Remeasure font metrics (call after font loads or changes)
   */
  public remeasureFont(): void {
    const metrics = this.measureFont();
    this.calculateCanvasDimensions(this.gridCols, this.gridRows, metrics);
    this.metrics = metrics;
    rasterDocument(this.canvas.ownerDocument).fonts++;
    this.invalidatePixelGeometry();
    this.requestRender();
  }

  private rgbToCSS(r: number, g: number, b: number): string {
    const key = (r << 16) | (g << 8) | b;
    if (key === this.lastRGB) return this.lastRGBStyle;
    this.lastRGB = key;
    if (this.colorSpace === "display-p3") {
      const [pr, pg, pb] = this.srgbToDisplayP3(r, g, b);
      this.lastRGBStyle = `color(display-p3 ${pr} ${pg} ${pb})`;
    } else {
      this.lastRGBStyle = `rgb(${r}, ${g}, ${b})`;
    }
    return this.lastRGBStyle;
  }

  /**
   * sRGB (0..255) → gamma-encoded Display-P3 (0..1) via the same
   * appearance-preserving pipeline as Ghostty's shader `load_color`: linearize
   * (sRGB transfer) → linear sRGB→P3 matrix → re-encode (P3 shares the sRGB
   * transfer). Lets the experimental P3 canvas reproduce Ghostty's colors.
   */
  private srgbToDisplayP3(r: number, g: number, b: number): [string, string, string] {
    const lin = (c: number) => {
      const x = c / 255;
      return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
    };
    const enc = (v: number) => {
      const c = v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055;
      return Math.min(1, Math.max(0, c)).toFixed(4);
    };
    const lr = lin(r);
    const lg = lin(g);
    const lb = lin(b);
    // linear sRGB → linear Display-P3 (D65) — the matrix Ghostty composes.
    return [
      enc(0.8224621 * lr + 0.177538 * lg),
      enc(0.0331941 * lr + 0.9668058 * lg),
      enc(0.0170827 * lr + 0.0723974 * lg + 0.9105199 * lb),
    ];
  }

  private fillRect(x: number, y: number, width: number, height: number): void {
    fillRectSnapped(this.ctx, this.devicePixelRatio, x, y, width, height);
  }

  /**
   * Clear a background region. With allowTransparency the region is erased to alpha 0
   * (clearRect) so the themed DOM behind the canvas shows through; otherwise it is filled
   * opaque with the theme background.
   */
  private clearBackgroundRect(x: number, y: number, width: number, height: number): void {
    if (this.allowTransparency) {
      clearRectSnapped(this.ctx, this.devicePixelRatio, x, y, width, height);
    } else {
      this.ctx.fillStyle = this.theme.background;
      this.fillRect(x, y, width, height);
    }
  }

  private drawDecorationLine(x: number, y: number, width: number, thickness = 1): void {
    this.fillRect(x, Math.round(y), width, thickness);
  }

  /**
   * Keep the reserved scrollbar gutter free of terminal glyph overflow. Text is
   * intentionally allowed to bleed between cells, but it must stop at the grid
   * edge so stale overhangs cannot sit behind or beside the scrollbar.
   */
  private clearScrollbarGutter(cols: number, rows: number): void {
    const gridWidth = cols * this.metrics.width;
    const canvasWidth = this.canvas.width / this.devicePixelRatio;
    const gutterWidth = Math.max(0, canvasWidth - gridWidth);
    if (gutterWidth <= 0) return;
    this.clearBackgroundRect(gridWidth, 0, gutterWidth, rows * this.metrics.height);
  }

  /**
   * Draw a cell's underline in its SGR 4:x style (single/double/curly/dotted/
   * dashed). The current ctx.fillStyle is the cell's resolved text color
   * (inverse/selection already applied); SGR 58 underline colors override it
   * for the underline only and are restored afterwards so the strikethrough/
   * hover decorations that follow keep using the fg.
   */
  private drawStyledUnderline(
    cell: TerminalCell,
    cellX: number,
    cellY: number,
    cellWidth: number,
    underlineY: number,
    thickness: number,
  ): void {
    const style = (cell.flags & UL_STYLE_MASK) >> UL_STYLE_SHIFT;
    const prevFill = this.ctx.fillStyle;
    if (cell.ul_colored) {
      this.ctx.fillStyle = this.rgbToCSS(cell.ul_r ?? 0, cell.ul_g ?? 0, cell.ul_b ?? 0);
    }

    switch (style) {
      case UlStyle.DOUBLE: {
        // Two thin lines with a one-thickness gap, shifted up as a pair when
        // the regular underline position would push the lower line out of the
        // cell.
        const y1 = Math.max(
          cellY,
          Math.min(underlineY, cellY + this.metrics.height - 3 * thickness),
        );
        this.drawDecorationLine(cellX, y1, cellWidth, thickness);
        this.drawDecorationLine(cellX, y1 + 2 * thickness, cellWidth, thickness);
        break;
      }
      case UlStyle.CURLY:
        this.drawCurlyUnderline(cellX, cellY, cellWidth, underlineY, thickness);
        break;
      case UlStyle.DOTTED: {
        // Thickness-wide dashes with thickness-wide gaps (fillRect-based to
        // reuse the pixel-snapped drawDecorationLine path).
        const xEnd = cellX + cellWidth;
        for (let x = cellX; x < xEnd; x += 2 * thickness) {
          this.drawDecorationLine(x, underlineY, Math.min(thickness, xEnd - x), thickness);
        }
        break;
      }
      case UlStyle.DASHED: {
        // ~3-thickness dashes with ~2-thickness gaps.
        const xEnd = cellX + cellWidth;
        for (let x = cellX; x < xEnd; x += 5 * thickness) {
          this.drawDecorationLine(x, underlineY, Math.min(3 * thickness, xEnd - x), thickness);
        }
        break;
      }
      default:
        // SINGLE — and defensively a 0 style with the UNDERLINE bit set —
        // draws one rect.
        this.drawDecorationLine(cellX, underlineY, cellWidth, thickness);
        break;
    }

    if (cell.ul_colored) {
      this.ctx.fillStyle = prevFill;
    }
  }

  /**
   * Curly (SGR 4:3) underline: a quadratic wave across the cell width with
   * amplitude ≈ thickness and period ≈ 4×thickness, stroked at the underline
   * thickness in the current fillStyle. The stroke band is snapped to device
   * pixels the same way fillRectSnapped snaps rect edges.
   */
  private drawCurlyUnderline(
    cellX: number,
    cellY: number,
    cellWidth: number,
    underlineY: number,
    thickness: number,
  ): void {
    const scale = this.devicePixelRatio || 1;
    const snap = (v: number) => Math.round(v * scale) / scale;

    const amplitude = Math.max(1, thickness);
    // Period ≈ 4×thickness, rounded to an even number of half periods that
    // fills the cell exactly: each cell ends below the midline, so the next
    // cell's rising first hump continues one wave.
    const halfPeriods = Math.max(2, 2 * Math.round(cellWidth / (4 * thickness)));
    const halfPeriod = cellWidth / halfPeriods;
    // Center the stroke on the underline band, raised just enough that the
    // wave's lower extreme (midline + amplitude + half the stroke) stays
    // inside the cell. Snap the band's top edge to device pixels (like
    // fillRectSnapped) and re-center so the stroke stays crisp.
    const maxMid = cellY + this.metrics.height - amplitude - thickness / 2;
    const rawMid = Math.min(underlineY + thickness / 2, maxMid);
    const yMid = snap(rawMid - thickness / 2) + thickness / 2;

    this.ctx.beginPath();
    this.ctx.moveTo(snap(cellX), yMid);
    let direction = -1; // first hump rises above the midline
    for (let i = 0; i < halfPeriods; i++) {
      const x = cellX + i * halfPeriod;
      const next = i + 1 === halfPeriods ? cellX + cellWidth : x + halfPeriod;
      // A control point offset of 2×amplitude makes the curve peak ≈ amplitude.
      this.ctx.quadraticCurveTo((x + next) / 2, yMid + direction * 2 * amplitude, snap(next), yMid);
      direction = -direction;
    }
    // fillStyle already carries the underline color (SGR 58 or resolved fg).
    this.ctx.strokeStyle = this.ctx.fillStyle;
    this.ctx.lineWidth = thickness;
    this.ctx.stroke();
  }

  private calculateCanvasDimensions(
    cols: number,
    rows: number,
    metrics = this.metrics,
    devicePixelRatio = this.devicePixelRatio,
  ): { cssWidth: number; cssHeight: number; width: number; height: number } {
    validateGridDimensions(cols, rows, "CanvasRenderer.resize", true);
    const cssWidth = cols * metrics.width + SCROLLBAR_GUTTER;
    const cssHeight = rows * metrics.height;
    const { width, height } = validateCanvasBackingStore(
      cssWidth,
      cssHeight,
      devicePixelRatio,
      "CanvasRenderer.resize",
    );
    return { cssWidth, cssHeight, width, height };
  }

  /** Validate a grid against both cell and backing-pixel budgets without mutating the canvas. */
  public validateResize(cols: number, rows: number): void {
    this.calculateCanvasDimensions(cols, rows);
  }

  /** The grid the canvas currently renders (frame-adopted or explicit). */
  public get gridSize(): { cols: number; rows: number } {
    return { cols: this.gridCols, rows: this.gridRows };
  }

  /** Notified after every canvas grid resize, including frame-adoption
   * resizes that never pass through Terminal.resize(). Presentation-layer
   * hook; must not re-enter resize(). */
  public onGridResize?: (cols: number, rows: number, cssWidth: number, cssHeight: number) => void;

  /** Sets the grid to `cols` by `rows` and resizes the canvas to it. */
  public resize(cols: number, rows: number): void {
    const { cssWidth, cssHeight } = this.calculateCanvasDimensions(cols, rows);
    if (this.overscanRows && !this.overscanFits(cols, rows)) this.overscanRows = 0;
    this.sizeCanvas(cols, rows + this.overscanRows);
    this.gridCols = cols;
    this.gridRows = rows;
    this.requestRender();
    this.onGridResize?.(cols, rows, cssWidth, cssHeight);
  }

  /**
   * While a sub-row scroll is painted, the rows between the bottom of the scrollback and the top row
   * of the canvas, which then holds one row more than the grid. Otherwise `null`.
   */
  public get stripViewportY(): number | null {
    return this.rowShift ? this.currentViewportY : null;
  }

  /** CSS px (<= 0) the host must translate the canvas by to show a sub-row scroll. */
  public get pixelScrollOffset(): number {
    return this.pixelScrollOffsetPx;
  }

  /** Whether the canvas may hold the extra row of a sub-row scroll. */
  private overscanFits(cols: number, rows: number): boolean {
    try {
      this.calculateCanvasDimensions(cols, rows + 1);
      return true;
    } catch {
      return false;
    }
  }

  /** Size the backing canvas without changing the grid it presents. */
  private sizeCanvas(cols: number, rows: number): void {
    const { cssWidth, cssHeight, width, height } = this.calculateCanvasDimensions(cols, rows);
    this.scrollPixelsValid = false;
    this.overflowRows.clear();
    this.accelerator?.holdPresentation?.();

    this.canvas.style.width = `${cssWidth}px`;
    this.canvas.style.height = `${cssHeight}px`;

    this.canvas.width = width;
    this.canvas.height = height;

    // Scale context to match DPI (setting canvas.width/height resets the context)
    this.ctx.scale(this.devicePixelRatio, this.devicePixelRatio);

    this.ctx.textBaseline = "alphabetic";
    this.ctx.textAlign = "left";
    // Setting canvas.width/height above reset the context font to its default;
    // invalidate the cache so the next cell reassigns it.
    this.currentFont = "";

    this.clearBackgroundRect(0, 0, cssWidth, cssHeight);
  }

  /**
   * Draws `buffer`. `forceAll` repaints every row instead of the changed ones.
   * `viewportY` may be fractional for a sub-row scroll; `scrollbackProvider` supplies the rows above the screen.
   */
  public render(
    buffer: IRenderable,
    forceAll: boolean = false,
    viewportY: number = 0,
    scrollbackProvider?: IScrollbackProvider,
    scrollbarOpacity: number = 1,
  ): void {
    this.currentBuffer = buffer;

    // getCursor() calls update() internally to ensure fresh state.
    // Multiple update() calls are safe - dirty state persists until clearDirty().
    const cursor = buffer.getCursor();
    // Per-frame cursor shape (e.g. from DECSCUSR) takes precedence over the
    // option-level default; fall back when the source doesn't report it.
    const cursorStyle =
      cursor.followsDefaults === true ? this.cursorStyle : (cursor.style ?? this.cursorStyle);
    // Explicit VT requests override host preferences. Legacy producers only report a boolean,
    // so their blink opt-in behavior is preserved.
    const cursorBlink =
      cursor.followsDefaults === false
        ? (cursor.blinking ?? false)
        : cursor.followsDefaults === true
          ? this.cursorBlink
          : cursor.blinking || this.cursorBlink;
    // Suppress blink while unfocused: the hollow cursor is always shown.
    // stopCursorBlink() resets cursorVisible=true, so the box stays painted.
    this.syncCursorBlink(cursorBlink && this.focused);
    const sourceDims = buffer.getDimensions();
    const isAlternateScreen = buffer.isAlternateScreen?.() ?? false;
    // Alternate-screen content is always viewport-local and has no history.
    // A stale normal-screen scroll offset must not make the renderer fetch or
    // paint scrollback behind a full-screen app.
    if (isAlternateScreen) viewportY = 0;
    const scrollbarViewportY = viewportY;
    const subRow = viewportY - Math.floor(viewportY);
    // Without room for the extra row, the view shows whole rows.
    const overscan = subRow > 0 && this.overscanFits(sourceDims.cols, sourceDims.rows) ? 1 : 0;
    if (overscan) viewportY = Math.ceil(viewportY);
    this.rowShift = overscan;
    this.pixelScrollOffsetPx = overscan ? -(1 - subRow) * this.metrics.height : 0;
    const dims = overscan ? { ...sourceDims, rows: sourceDims.rows + 1 } : sourceDims;
    const scrollbackLength =
      !isAlternateScreen && scrollbackProvider ? scrollbackProvider.getScrollbackLength() : 0;

    this.currentViewportY = viewportY;
    this.currentScrollbackLength = scrollbackLength;
    this.currentScrollbackProvider = scrollbackProvider;

    // Map ABSOLUTE search matches to viewport rows for this frame. The
    // alternate buffer has no scrollback, so its matches live at rows 0..rows-1
    // (sb=0); using the normal scrollbackLength would push them offscreen.
    const searchSb = isAlternateScreen ? 0 : scrollbackLength;
    this.searchSpansByRow.clear();
    const searchRows = new Set<number>();
    if (this.searchMatches.length > 0) {
      const floored = Math.floor(viewportY);
      for (let i = 0; i < this.searchMatches.length; i++) {
        const m = this.searchMatches[i];
        const start = m.startRow - searchSb + floored;
        const end = m.endRow - searchSb + floored;
        for (let vrow = Math.max(0, start); vrow <= Math.min(end, dims.rows - 1); vrow++) {
          let spans = this.searchSpansByRow.get(vrow);
          if (!spans) {
            spans = [];
            this.searchSpansByRow.set(vrow, spans);
          }
          spans.push({
            startCol: vrow === start ? m.startCol : 0,
            endCol: vrow === end ? m.endCol : dims.cols,
            active: i === this.searchActiveIndex,
          });
          searchRows.add(vrow);
        }
      }
    }
    // Repaint rows that gained/lost highlights since last frame.
    for (const r of this.previousSearchRows) searchRows.add(r);
    this.previousSearchRows = new Set(this.searchSpansByRow.keys());

    const scrollDamage = buffer.getRenderScrollDamage?.() ?? null;
    if (buffer.needsFullRedraw?.() && !scrollDamage) {
      forceAll = true;
      this.trackGlyphBounds = false;
    }

    // A live appearance change (e.g. setStemDarkening) requested a one-shot
    // full repaint. Normal scheduled paints use forceAll=false, so without this
    // the change wouldn't show until new producer output dirtied affected rows.
    if (this.forceNextRender) {
      forceAll = true;
      this.forceNextRender = false;
    }

    // GPU raster bands retain unchanged image composition. Track bitmap identity
    // as well as placement values: animated images can change without a grid frame,
    // and custom state sources may reuse/mutate their placement array.
    // A source may list what is in the scrollback, too: a bitmap is only made for what shows.
    const placements = (buffer.getGraphicsPlacements?.() ?? []).filter(
      (p) => p.row + viewportY < dims.rows && p.row + p.rows + viewportY > 0,
    );
    const hasGraphics = placements.length > 0;
    const drawGraphics = hasGraphics;
    const repaintGraphicsOnCanvas = hasGraphics || this.hadGraphics;
    if (this.accelerator && repaintGraphicsOnCanvas) {
      const snapshot = placements.map((p) => ({
        key: `${p.image_id}/${p.col}/${p.row}/${p.cols}/${p.rows}/${p.z}/${p.src}/${p.off}`,
        image: buffer.getGraphicsImage?.(p.image_id),
      }));
      if (
        snapshot.length !== this.graphicsSnapshot.length ||
        snapshot.some(
          (p, i) =>
            p.key !== this.graphicsSnapshot[i].key || p.image !== this.graphicsSnapshot[i].image,
        )
      )
        forceAll = true;
      this.graphicsSnapshot = snapshot;
    }
    this.hadGraphics = hasGraphics;
    if (hasGraphics && scrollDamage) forceAll = true;

    const canvasWidth = Math.ceil(
      (dims.cols * this.metrics.width + SCROLLBAR_GUTTER) * this.devicePixelRatio,
    );
    const canvasHeight = (rows: number) =>
      Math.ceil(rows * this.metrics.height * this.devicePixelRatio);
    const needsResize =
      this.canvas.width !== canvasWidth || this.canvas.height !== canvasHeight(dims.rows);

    if (needsResize) {
      // Entering or leaving the sub-row strip only resizes the backing canvas;
      // the grid, its presentation and onGridResize are unchanged.
      const overscanToggleOnly =
        this.canvas.width === canvasWidth &&
        this.canvas.height === canvasHeight(sourceDims.rows + this.overscanRows) &&
        this.gridCols === sourceDims.cols &&
        this.gridRows === sourceDims.rows;
      this.overscanRows = overscan;
      if (overscanToggleOnly) this.sizeCanvas(dims.cols, dims.rows);
      else this.resize(sourceDims.cols, sourceDims.rows);
      forceAll = true;
    }

    const previousViewportY = this.lastViewportY;
    const viewportIdentity = scrollbackProvider?.getScrollbackIdentity?.() ?? null;
    const viewportAbsoluteTop = viewportIdentity
      ? viewportIdentity.origin + scrollbackLength - Math.floor(viewportY)
      : undefined;
    if (viewportY !== previousViewportY) {
      // A user scroll changes every displayed row. A producer ring-origin
      // reanchor can change viewportY while preserving the exact absolute top
      // row, so do not turn that bookkeeping shift into a full canvas repaint.
      const preservesDisplayedRows =
        viewportIdentity !== null &&
        this.lastViewportEpoch === viewportIdentity.epoch &&
        this.lastViewportAbsoluteTop === viewportAbsoluteTop;
      if (!preservesDisplayedRows) forceAll = true;
    }
    this.lastViewportY = viewportY;
    this.lastViewportAbsoluteTop = viewportAbsoluteTop;
    this.lastViewportEpoch = viewportIdentity?.epoch;

    const cursorMoved =
      cursor.x !== this.lastCursorPosition.x || cursor.y !== this.lastCursorPosition.y;
    const cursorStyleChanged = cursorStyle !== this.lastCursorStyle;
    const sourceCursorVisibilityChanged = cursor.visible !== this.lastSourceCursorVisible;
    const cursorColorOverride = buffer.getCursorColorOverride?.();
    const cursorColor = cursorColorOverride
      ? (cursorColorOverride.r << 16) | (cursorColorOverride.g << 8) | cursorColorOverride.b
      : -1;
    const cursorColorChanged = cursorColor !== this.lastCursorColor;
    this.lastCursorColor = cursorColor;
    // Focus toggles swap filled↔hollow; the row must repaint to erase the old
    // glyph even on an otherwise-idle (non-forced, non-dirty) frame.
    const focusChanged = this.focused !== this.lastFocused;
    // Don't blink while there's activity: a cursor move (typing/navigating) OR
    // new terminal output (streaming below a fixed prompt, cursor pinned) shows
    // the cursor solid and restarts the blink countdown, so it only resumes
    // blinking after an idle interval. Mirrors Ghostty, whose IO thread resets
    // the render thread's blink on output and whose renderer resets on cursor
    // activity (Thread.zig `reset_cursor_blink`: force visible + reset the
    // timer). Output is the genuine dirty/screen-change signal, NOT forceAll —
    // cosmetic full repaints (theme swap, scroll) must not suppress blink. Must
    // run before blinkVisibilityChanged so this frame repaints + draws the cursor.
    const hadOutput = buffer.hasPendingOutput?.() ?? false;
    if (cursorMoved || hadOutput) {
      this.resetCursorBlinkPhase();
    }
    // Blink only forces a cursor-row repaint on an actual visibility flip, not
    // every frame while blink is enabled (the 530ms timer toggles cursorVisible).
    // Turning blinking off shows a hidden cursor, which is such a flip as well.
    const blinkVisibilityChanged = this.cursorVisible !== this.lastCursorVisible;
    const cursorDamageRows = new Set<number>();
    if (
      cursorMoved ||
      blinkVisibilityChanged ||
      cursorStyleChanged ||
      sourceCursorVisibilityChanged ||
      cursorColorChanged ||
      focusChanged
    ) {
      const currentRow = cursor.y + Math.floor(viewportY);
      if (currentRow >= 0 && currentRow < dims.rows) {
        cursorDamageRows.add(currentRow);
      }
      if (cursorMoved && this.lastCursorPosition.y !== cursor.y) {
        const previousRow = this.lastCursorPosition.y + Math.floor(previousViewportY);
        if (previousRow >= 0 && previousRow < dims.rows) {
          cursorDamageRows.add(previousRow);
        }
      }
    }

    const hasSelection = this.selectionManager && this.selectionManager.hasSelection();
    const selectionRows = new Set<number>();

    this.currentSelectionCoords = hasSelection ? this.selectionManager!.getSelectionCoords() : null;

    // Mark current selection rows for redraw (includes programmatic selections)
    if (this.currentSelectionCoords) {
      const coords = this.currentSelectionCoords;
      for (let row = Math.max(coords.startRow, -this.rowShift); row <= coords.endRow; row++) {
        selectionRows.add(row + this.rowShift);
      }
    }

    // Always mark dirty selection rows for redraw (to clear old overlay)
    if (this.selectionManager) {
      const dirtyRows = this.selectionManager.getDirtySelectionRows();
      if (dirtyRows.size > 0) {
        for (const row of dirtyRows) {
          if (row >= -this.rowShift) selectionRows.add(row + this.rowShift);
        }
        this.selectionManager.clearDirtySelectionRows();
      }
    }

    const hyperlinkRows = new Set<number>();
    const hyperlinkChanged = this.hoveredHyperlinkId !== this.previousHoveredHyperlinkId;
    // This runs in every frame, so it compares fields and allocates nothing.
    const a = this.hoveredLinkRange;
    const b = this.previousHoveredLinkRange;
    const linkRangeChanged =
      a === b
        ? false
        : a === null || b === null
          ? true
          : a.startX !== b.startX ||
            a.startY !== b.startY ||
            a.endX !== b.endX ||
            a.endY !== b.endY;

    if (linkRangeChanged) {
      if (this.previousHoveredLinkRange) {
        for (
          let y = this.previousHoveredLinkRange.startY;
          y <= this.previousHoveredLinkRange.endY;
          y++
        ) {
          hyperlinkRows.add(y + this.rowShift);
        }
      }
      if (this.hoveredLinkRange) {
        for (let y = this.hoveredLinkRange.startY; y <= this.hoveredLinkRange.endY; y++) {
          hyperlinkRows.add(y + this.rowShift);
        }
      }
      this.previousHoveredLinkRange = this.hoveredLinkRange;
    }

    let textBlinkDamage: ReadonlySet<number> | undefined;
    let overlayFree = false;
    const inspectRows = (): void => {
      // Only inspect changed rows. Blink ticks must not scan the grid, and an
      // ordinary idle terminal must not own a text-animation timer.
      if (forceAll || scrollDamage || this.paintedBuffer !== buffer) this.textBlinkRows.clear();
      for (let y = 0; y < dims.rows; y++) {
        const offset = scrollbackOffsetForViewportRow(y, viewportY, scrollbackLength);
        if (
          !forceAll &&
          !scrollDamage &&
          this.paintedBuffer === buffer &&
          !(offset !== null
            ? scrollbackProvider?.isScrollbackRowDirty?.(offset)
            : buffer.isRowDirty(y - Math.floor(viewportY)))
        )
          continue;
        const line = this.resolveViewportLine(
          buffer,
          y,
          viewportY,
          scrollbackProvider,
          scrollbackLength,
        );
        let blinking = false;
        if (line)
          for (let x = 0; x < line.length; x++) {
            const cell = line[x];
            if (
              (cell.flags & (CellFlags.BLINK | CellFlags.INVISIBLE)) === CellFlags.BLINK &&
              cell.width > 0
            ) {
              blinking = true;
              break;
            }
          }
        if (blinking) this.textBlinkRows.add(y);
        else this.textBlinkRows.delete(y);
      }
      this.syncTextBlink();
      textBlinkDamage = this.textBlinkDamage();

      if (hyperlinkChanged) {
        // Must check the correct buffer based on viewportY (scrollback vs screen)
        for (let y = 0; y < dims.rows; y++) {
          let line: TerminalCell[] | null = null;

          // Same floored split as the main render path (see scrollbackOffsetForViewportRow).
          if (viewportY > 0) {
            const sbOffset = scrollbackOffsetForViewportRow(y, viewportY, scrollbackLength);
            if (sbOffset !== null && scrollbackProvider) {
              line = scrollbackProvider.getScrollbackLine(sbOffset);
            } else {
              const screenRow = y - Math.floor(viewportY);
              line = buffer.getLine(screenRow);
            }
          } else {
            line = buffer.getLine(y);
          }

          if (line) {
            for (const cell of line) {
              if (
                (this.hoveredHyperlinkId > 0 && cell.hyperlink_id === this.hoveredHyperlinkId) ||
                (this.previousHoveredHyperlinkId > 0 &&
                  cell.hyperlink_id === this.previousHoveredHyperlinkId)
              ) {
                hyperlinkRows.add(y);
                break;
              }
            }
          }
        }
      }

      // We also include adjacent rows (above and below) for each dirty row to handle glyph
      // overflow: tall glyphs like Devanagari vowel signs can extend into adjacent rows'
      // visual space. The hint is relative to the last paint, not the last received frame.
      // Keep full repaint semantics for history and overlays; their pixels need not move with
      // active-screen cells. Cursor ink is erased at its copied location and repainted at its
      // current location below.
      overlayFree =
        !hasSelection &&
        selectionRows.size === 0 &&
        this.searchMatches.length === 0 &&
        searchRows.size === 0 &&
        this.hoveredHyperlinkId === 0 &&
        this.hoveredLinkRange === null &&
        hyperlinkRows.size === 0 &&
        !hasGraphics;
    };
    const paintRows = (rowsToRender: ReadonlySet<number>): void => {
      // With Kitty graphics visible the per-row bg+text pass is split into GLOBAL passes so the
      // image layers can interleave (backgrounds, z<0 images, text, z>=0 images); without
      // graphics the per-row path is unchanged, keeping the draw-call stream identical for the
      // golden snapshots.
      if (!drawGraphics) {
        for (let y = 0; y < dims.rows; y++) {
          if (!rowsToRender.has(y)) {
            continue;
          }
          const line = this.resolveViewportLine(
            buffer,
            y,
            viewportY,
            scrollbackProvider,
            scrollbackLength,
          );

          if (line) {
            this.renderLine(line, y, dims.cols);
          } else if (viewportY > 0) {
            // Scrolled-up row with no data yet (a scrollback page fetch is still in
            // flight). Clear it so it shows blank for the round-trip rather than
            // leaving stale pixels from a previous frame — otherwise an unpainted
            // history row reads as a "mess" of leftovers.
            this.clearBackgroundRect(
              0,
              y * this.metrics.height,
              dims.cols * this.metrics.width,
              this.metrics.height,
            );
          }
        }
      } else {
        // Resolve contributing rows once, then preserve the global image/text
        // ordering. A GPU repair uploads only its cleared bands; pixels outside
        // those bands are scratch space and are never presented directly.
        const resolved: Array<{ y: number; line: TerminalCell[] | null }> = [];
        for (let y = 0; y < dims.rows; y++) {
          if (!rowsToRender.has(y)) continue;
          resolved.push({
            y,
            line: this.resolveViewportLine(
              buffer,
              y,
              viewportY,
              scrollbackProvider,
              scrollbackLength,
            ),
          });
        }
        for (const { y, line } of resolved) {
          if (line) {
            this.renderLineBackgroundPass(line, y, dims.cols);
          } else {
            // No data for the row — clear it so image alpha composites over a
            // clean background rather than stale pixels.
            this.clearBackgroundRect(
              0,
              y * this.metrics.height,
              dims.cols * this.metrics.width,
              this.metrics.height,
            );
          }
        }
        this.drawGraphicsLayer(buffer, placements, "below", viewportY);
        for (const { y, line } of resolved) {
          if (line) this.renderLineTextPass(line, y);
        }
        this.drawGraphicsLayer(buffer, placements, "above", viewportY);
      }

      // Selection highlighting is integrated into renderCellBackground/renderCellText, so no
      // separate overlay pass is needed. A separate overlay pass causes z-order issues with
      // complex glyphs.

      // When scrolled into scrollback the cursor shifts DOWN by the scrolled line count (the
      // active screen slides below the history rows) and is hidden only once it leaves the
      // viewport — matching Ghostty (the cursor follows its content and vanishes when
      // off-screen), rather than disappearing the instant we scroll. floor() keeps it on the
      // same integer-row split the line-fetch loop uses for smooth scroll. An unchanged cursor
      // is already in the retained image. Re-stamping it accumulates translucent fill and accent
      // ink outside the cleared block.
      if (cursor.visible && this.cursorVisible) {
        const cursorRow = cursor.y + Math.floor(viewportY);
        if (cursorRow >= 0 && cursorRow < dims.rows && rowsToRender.has(cursorRow)) {
          // Draw at the viewport row, but look up cell/grapheme content at the
          // active-screen row (cursor.y) for the accent glyph.
          this.renderCursor(cursor.x, cursorRow, cursorStyle, buffer.getLine(cursor.y), cursor.y);
        }
      }

      if (scrollbackProvider && !isAlternateScreen) {
        this.clearScrollbarGutter(dims.cols, dims.rows);
        if (scrollbarOpacity > 0) {
          this.renderScrollbar(
            scrollbarViewportY,
            scrollbackLength,
            sourceDims.rows,
            scrollbarOpacity,
          );
        }
      } else if (rowsToRender.size > 0) {
        // Alternate screens and standalone renderers reserve the same gutter.
        // Erase glyph overhang here too, so a later scroll cannot copy stale ink.
        this.clearScrollbarGutter(dims.cols, dims.rows);
      }
    };
    if (this.accelerator && this.accelerator.isReady?.() !== false) {
      const rasterContext = rasterDocument(this.canvas.ownerDocument);
      if (
        this.rasterKeyRevision !== this.rasterRevision ||
        this.rasterFontEpoch !== rasterContext.fonts
      ) {
        this.rasterKeyRevision = this.rasterRevision;
        this.rasterFontEpoch = rasterContext.fonts;
        this.rasterKey = JSON.stringify([
          rasterContext.id,
          rasterContext.fonts,
          this.fontFamily,
          this.fontSize,
          this.metrics,
          this.devicePixelRatio,
          this.stemDarkening,
        ]);
      }
      const override = cursorColorOverride;
      const selectionFg = hasSelection ? hexToRgb(this.theme.selectionForeground) : null;
      const selectionBg = hasSelection ? hexToRgb(this.theme.selectionBackground) : null;
      const backgrounds: { x: number; y: number; width: number; color: number }[] = [];
      let overlayColorsSafe = !hasSelection || (!!selectionFg && !!selectionBg);
      for (const [y, spans] of this.searchSpansByRow)
        for (const span of spans) {
          const rgb = hexToRgb(
            span.active ? this.theme.searchActiveMatchBackground : this.theme.searchMatchBackground,
          );
          if (!rgb) {
            overlayColorsSafe = false;
            break;
          }
          backgrounds.push({
            x: span.startCol,
            y,
            width: span.endCol - span.startCol,
            color: (rgb.r << 16) | (rgb.g << 8) | rgb.b,
          });
        }
      // Whole-viewport raster composition is reserved for effects whose
      // blending/ordering cannot be represented by the cell projection.
      const rasterAll =
        hasGraphics ||
        !overlayColorsSafe ||
        this.colorSpace !== "srgb" ||
        !this.acceleratedColorsSafe ||
        !Number.isInteger(this.metrics.height * this.devicePixelRatio);
      const packed =
        !rasterAll && "createRowPacker" in buffer
          ? this.packedProjection(dims.cols, dims.rows, Math.floor(viewportY), !!hasSelection)
          : undefined;
      if (packed) textBlinkDamage = this.textBlinkDamage();
      else inspectRows();
      const projected = viewportY > 0;
      const dirtyRows = new Set([...selectionRows, ...searchRows, ...hyperlinkRows]);
      if (projected && !packed)
        for (let y = 0; y < dims.rows; y++) {
          const offset = scrollbackOffsetForViewportRow(y, viewportY, scrollbackLength);
          if (
            offset !== null
              ? scrollbackProvider?.isScrollbackRowDirty?.(offset)
              : buffer.isRowDirty(y - Math.floor(viewportY))
          )
            dirtyRows.add(y);
        }
      const accelerated = this.accelerator.paint({
        packed,
        rasterAll,
        rasterizeRows: (rows) => {
          if (rows.size === dims.rows) {
            paintRows(rows);
          } else {
            // A later row can extend ink into the band being repaired. Paint
            // its complete strokes too, then upload only the requested bands.
            // Clipping those strokes changes browser antialiasing at the edge.
            const contributing = new Set(rows);
            for (const y of rows) {
              if (y + 1 < dims.rows) contributing.add(y + 1);
              // Global graphics passes allow the preceding row's ink to cross
              // into this band after all backgrounds have been cleared.
              if (drawGraphics && y > 0) contributing.add(y - 1);
            }
            // Chromium's diagonal-hatch AA depends on the full surface's
            // draw batch, even without a clip. Keep its canonical full raster
            // for these two rare sprites; only damaged bands are uploaded.
            const hasHatch = [...contributing].some((y) =>
              this.resolveViewportLine(
                buffer,
                y,
                viewportY,
                scrollbackProvider,
                scrollbackLength,
              )?.some((cell) => cell.codepoint === 0x1fb98 || cell.codepoint === 0x1fb99),
            );
            paintRows(
              hasHatch ? new Set(Array.from({ length: dims.rows }, (_, y) => y)) : contributing,
            );
          }
          return this.canvas;
        },
        source: buffer,
        viewportY,
        dirtyRows,
        textBlinkVisible: this.textBlinkVisible,
        textBlinkDamage,
        backgrounds,
        getLine: projected
          ? (y) =>
              this.resolveViewportLine(buffer, y, viewportY, scrollbackProvider, scrollbackLength)
          : undefined,
        getGraphemeString: projected ? (y, x) => this.viewportGrapheme(y, x) : undefined,
        resolveCell:
          hasSelection || this.hoveredHyperlinkId || this.hoveredLinkRange
            ? (cell, x, y) => {
                let resolved: AcceleratedCell = cell;
                if (hasSelection && this.isInSelection(x, y))
                  resolved = {
                    ...cell,
                    flags: cell.flags & ~CellFlags.INVERSE,
                    fg_r: selectionFg!.r,
                    fg_g: selectionFg!.g,
                    fg_b: selectionFg!.b,
                    bg_r: selectionBg!.r,
                    bg_g: selectionBg!.g,
                    bg_b: selectionBg!.b,
                    bg_is_default: false,
                  };
                const hoverUnderlines = this.hoverUnderlineCount(cell, x, y);
                return hoverUnderlines ? { ...resolved, hoverUnderlines } : resolved;
              }
            : undefined,
        cols: dims.cols,
        rows: dims.rows,
        width: this.canvas.width,
        height: this.canvas.height,
        cellWidth: this.metrics.width * this.devicePixelRatio,
        cellHeight: this.metrics.height * this.devicePixelRatio,
        revision: this.rasterRevision,
        rasterKey: this.rasterKey,
        backgroundColor: (cell) => this.acceleratedBackground(cell),
        forceAll,
        scroll: projected || !overlayFree ? null : scrollDamage,
        cursor: {
          x: cursor.x,
          y: cursor.y + Math.floor(viewportY),
          visible: cursor.visible && this.cursorVisible,
          key: `${cursorStyle}/${this.focused}/${override?.r}/${override?.g}/${override?.b}/${this.theme.cursor}/${this.theme.cursorAccent}`,
        },
        fallbackMs: this.fallbackMs,
        rasterize: (cell, text, x, layer, place) =>
          this.rasterizeCell(cell, text, x, layer, cursorStyle, place),
        tintGrey: (rgb) => this.tintGrey(rgb),
        tintRule: () => this.coverageProbe().classes.ruleNumber,
        gutterKey: `${scrollbarViewportY}/${scrollbackLength}/${isAlternateScreen}/${scrollbarOpacity}`,
        rasterizeGutter: () =>
          this.rasterizeGutter(
            scrollbackLength,
            dims.rows,
            scrollbackProvider && !isAlternateScreen ? scrollbarOpacity : 0,
            scrollbarViewportY,
            sourceDims.rows,
          ),
      });
      if (accelerated) {
        this.acceleratedLastFrame = true;
        this.fallbackMs = 0;
        this.finishRender(buffer, cursor, cursorStyle, false);
        return;
      }
      if (packed) inspectRows();
      this.accelerator.hide();
      if (this.acceleratedLastFrame) forceAll = true;
      this.acceleratedLastFrame = false;
      this.fallbackStart = performance.now();
    } else {
      inspectRows();
      if (this.acceleratedLastFrame) {
        this.accelerator?.hide();
        forceAll = true;
        this.acceleratedLastFrame = false;
      }
    }
    if (repaintGraphicsOnCanvas) forceAll = true;
    let copiedScroll: RenderScrollDamage | null = null;
    const rowPixels = this.metrics.height * this.devicePixelRatio;
    // Measure ink only where scrolling pixels could actually be reused. Full
    // redraws, history, and overlays must not pay for this optimization. The
    // first eligible scroll repaints once to establish a checked baseline.
    if (!overlayFree || viewportY !== 0 || !Number.isInteger(rowPixels)) {
      this.trackGlyphBounds = false;
    } else if (scrollDamage && !this.trackGlyphBounds) {
      this.trackGlyphBounds = true;
      this.scrollPixelsValid = false;
    }
    if (
      scrollDamage &&
      !forceAll &&
      this.scrollPixelsValid &&
      overlayFree &&
      this.paintedBuffer === buffer &&
      viewportY === 0 &&
      previousViewportY === 0 &&
      this.overflowRows.size === 0 &&
      Number.isInteger(rowPixels) &&
      scrollDamage.offset > 0 &&
      scrollDamage.offset < dims.rows
    ) {
      const dy = scrollDamage.offset * rowPixels;
      this.ctx.save();
      this.ctx.setTransform(1, 0, 0, 1, 0, 0);
      this.ctx.globalCompositeOperation = "copy";
      this.ctx.drawImage(
        this.canvas,
        0,
        dy,
        this.canvas.width,
        this.canvas.height - dy,
        0,
        0,
        this.canvas.width,
        this.canvas.height - dy,
      );
      this.ctx.restore();
      copiedScroll = scrollDamage;
      if (this.lastSourceCursorVisible && this.lastCursorVisible) {
        cursorDamageRows.add(this.lastCursorPosition.y - scrollDamage.offset);
      }
      if (cursor.visible) cursorDamageRows.add(cursor.y);
    } else if (scrollDamage) {
      forceAll = true;
    }
    const rowsToRender = new Set<number>();
    const scrolledLines = Math.floor(viewportY);
    for (let y = 0; y < dims.rows; y++) {
      // Dirty rows use active-screen coordinates. When scrolled, active row 0
      // begins at viewport row `scrolledLines`; history rows above it are
      // immutable until a page arrival or another explicit full redraw.
      const activeRow = y - scrolledLines;
      const scrollbackOffset =
        activeRow < 0 ? scrollbackOffsetForViewportRow(y, viewportY, scrollbackLength) : null;
      const needsRender =
        forceAll ||
        (activeRow >= 0 &&
          (copiedScroll ? copiedScroll.dirtyRows.has(activeRow) : buffer.isRowDirty(activeRow))) ||
        (scrollbackOffset !== null &&
          (scrollbackProvider?.isScrollbackRowDirty?.(scrollbackOffset) ?? false)) ||
        cursorDamageRows.has(y) ||
        selectionRows.has(y) ||
        hyperlinkRows.has(y) ||
        searchRows.has(y) ||
        (textBlinkDamage?.has(y) ?? false);

      if (needsRender) {
        rowsToRender.add(y);
        if (y > 0) rowsToRender.add(y - 1);
        if (y < dims.rows - 1) rowsToRender.add(y + 1);
      }
    }

    paintRows(rowsToRender);

    this.finishRender(buffer, cursor, cursorStyle, viewportY === 0 && overlayFree);
    if (this.fallbackStart >= 0) {
      this.fallbackMs = performance.now() - this.fallbackStart;
      this.fallbackStart = -1;
    }
  }

  private finishRender(
    buffer: IRenderable,
    cursor: ReturnType<IRenderable["getCursor"]>,
    cursorStyle: "block" | "underline" | "bar",
    scrollPixelsValid: boolean,
  ): void {
    this.lastCursorPosition = { x: cursor.x, y: cursor.y };
    this.lastCursorStyle = cursorStyle;
    this.lastFocused = this.focused;
    this.lastCursorVisible = this.cursorVisible;
    this.lastSourceCursorVisible = cursor.visible;
    this.paintedBuffer = buffer;
    this.paintedTextBlinkVisible = this.textBlinkVisible;
    this.previousHoveredHyperlinkId = this.hoveredHyperlinkId;
    this.scrollPixelsValid = scrollPixelsValid;
    buffer.clearDirty();
  }

  /** Rows that a change of the text blink phase concerns, or undefined while there is none. */
  private textBlinkDamage(): ReadonlySet<number> | undefined {
    return this.textBlinkVisible !== this.paintedTextBlinkVisible ? this.textBlinkRows : undefined;
  }

  /** What a packer needs to draw the same as `resolveCell` and `acceleratedBackground`. */
  private packedProjection(
    cols: number,
    rows: number,
    scrolled: number,
    hasSelection: boolean,
  ): PackedProjection {
    const packed = (color: RGB | null) => (color ? (color.r << 16) | (color.g << 8) | color.b : -1);
    const pieces: number[] = [];
    // `end` is the last column.
    const add = (y: number, start: number, end: number, kind: number) => {
      if (y >= 0 && y < rows)
        pieces.push(y, Math.max(0, start), Math.max(0, Math.min(cols, end + 1)), kind);
    };
    const selection = hasSelection ? this.currentSelectionCoords : null;
    if (selection) {
      const { startCol, startRow, endCol, endRow, rectangular } = selection;
      for (let y = Math.max(startRow, -this.rowShift); y <= Math.min(endRow, rows); y++)
        add(
          y + this.rowShift,
          rectangular || y === startRow ? startCol : 0,
          rectangular || y === endRow ? endCol : cols,
          0,
        );
    }
    const range = this.hoveredLinkRange;
    if (range)
      for (let y = Math.max(range.startY, -this.rowShift); y <= Math.min(range.endY, rows); y++)
        add(
          y + this.rowShift,
          y === range.startY ? range.startX : 0,
          y === range.endY ? range.endX : cols,
          1,
        );
    return {
      scrolled,
      unpainted: packed(this.transparentBg),
      base: this.allowTransparency ? -1 : this.acceleratedBaseBackground,
      selectedText: selection ? packed(hexToRgb(this.theme.selectionForeground)) : 0,
      selected: selection ? packed(hexToRgb(this.theme.selectionBackground)) : 0,
      hoveredLink: this.hoveredHyperlinkId,
      pieces,
      blinkRows: (blinking) => {
        this.textBlinkRows = new Set(blinking);
        this.syncTextBlink();
      },
    };
  }

  private acceleratedBackground(cell: TerminalCell): number {
    const inverse = (cell.flags & CellFlags.INVERSE) !== 0;
    const r = inverse ? cell.fg_r : cell.bg_r;
    const g = inverse ? cell.fg_g : cell.bg_g;
    const b = inverse ? cell.fg_b : cell.bg_b;
    const t = this.transparentBg;
    if (!inverse && (cell.bg_is_default ?? true) && t && r === t.r && g === t.g && b === t.b) {
      if (this.allowTransparency) return -1;
      return this.acceleratedBaseBackground;
    }
    return (r << 16) | (g << 8) | b;
  }

  /** Rasterize using the same painter as Canvas, including color compositing,
   * sprites and decorations, straight into the atlas slot `place` reserves.
   * Integer tiles retain the original subpixel phase. Reject ink that crosses
   * a tile boundary rather than clipping it; only accepted cells take a slot.
   * With `clipped`, for a picture without a Canvas to fall back to, no cell is rejected. */
  private rasterizeCell(
    cell: AcceleratedCell,
    text: string,
    x: number,
    layer: "text" | "cursor" | "mask" | "tint",
    cursorStyle: "block" | "underline" | "bar",
    place: RasterSlot,
    clipped = false,
  ): { offset: number; monochrome?: boolean } | null {
    const dpr = this.devicePixelRatio;
    // Browser stroke antialiasing for curly underlines differs on a small
    // atlas tile versus the complete Canvas surface. Keep the shared painter
    // until these strokes can be retained without changing their appearance.
    if (
      !clipped &&
      layer !== "cursor" &&
      cell.flags & CellFlags.UNDERLINE &&
      (cell.flags & UL_STYLE_MASK) >> UL_STYLE_SHIFT === UlStyle.CURLY
    )
      return null;
    // Wide accent ink extends beyond the cursor block. Compose its complete
    // row raster instead of clipping the accent to a cursor atlas tile.
    if (layer === "cursor" && cursorStyle === "block" && this.focused && cell.width > 1)
      return null;
    const left = Math.round(x * this.metrics.width * dpr);
    const right = Math.round((x + Math.max(1, cell.width)) * this.metrics.width * dpr);
    // Horizontal overhang is preserved in the text layer, up to a cell each side.
    const padding = Math.ceil(this.metrics.width * dpr);
    // Measured glyphs are padded only by the ink that leaves the cell, plus two
    // pixels of antialiasing: most fit, so a page holds about 2.5× more tiles.
    // Blanks draw inside the cell; sprites and cursors keep the full padding.
    let padLeft = layer === "cursor" ? padding : 2;
    let padRight = padLeft;
    // The cursor paints after every row, so its glyph's descender may cover the
    // row below, as on Canvas. Its tile spans that row too.
    const rows = layer === "cursor" ? 2 : 1;
    const font = `${cell.flags & CellFlags.ITALIC ? "italic " : ""}${cell.flags & CellFlags.BOLD ? "bold " : ""}${this.fontSize}px ${this.fontFamily}`;
    // Classify and measure on a scratch canvas, so a rejected cell costs no slot.
    const probe = (this.rasterCanvas ??= document.createElement("canvas")).getContext("2d")!;
    probe.setTransform(dpr, 0, 0, dpr, padding - left, 0);
    probe.textBaseline = "alphabetic";
    probe.textAlign = "left";
    probe.font = font;
    const sprite =
      cell.grapheme_len === 0 &&
      drawSpriteGlyph(
        probe,
        cell.codepoint,
        x * this.metrics.width,
        0,
        cell.width * this.metrics.width,
        this.metrics.height,
        dpr,
      );
    // Native WebKit's high-DPI wide-font raster differs between the full
    // Canvas painter and an RGBA atlas tile (including CJK). Use a row patch
    // for those font glyphs; procedural sprites retain their atlas path.
    if (!clipped && this.webKitRasterizer && dpr >= 2 && cell.width > 1 && !sprite) return null;
    if (!clipped && sprite && !this.isSpriteCellBounded(cell, x, left, right, padding)) return null;
    if (sprite) padLeft = padRight = padding;
    if (
      layer === "mask" &&
      !sprite &&
      text.trim() &&
      !(cell.flags & CellFlags.INVISIBLE) &&
      cell.codepoint !== KITTY_PLACEHOLDER_CP
    ) {
      // Browser font rasterizers adjust coverage for the paint color. Recoloring
      // a white mask changes text weight; font glyphs use per-class tint tiles.
      return { offset: -padding, monochrome: false };
    }
    if (
      layer === "tint" &&
      !sprite &&
      /[\u0080-\uffff]/.test(text) &&
      this.isColorGlyph(text, font)
    )
      return { offset: -padding, monochrome: false };
    if (
      !sprite &&
      !(cell.flags & CellFlags.INVISIBLE) &&
      cell.codepoint !== KITTY_PLACEHOLDER_CP &&
      text.trim()
    ) {
      const ink = probe.measureText(text);
      const phase = x * this.metrics.width - left / dpr;
      if (
        layer === "cursor" &&
        cursorStyle === "block" &&
        this.focused &&
        (ink.actualBoundingBoxLeft > phase ||
          ink.actualBoundingBoxRight > (right - left) / dpr - phase)
      )
        return null;
      if (
        !clipped &&
        (![
          ink.actualBoundingBoxAscent,
          ink.actualBoundingBoxDescent,
          ink.actualBoundingBoxLeft,
          ink.actualBoundingBoxRight,
        ].every(Number.isFinite) ||
          ink.actualBoundingBoxAscent > this.metrics.baseline - 1 / dpr ||
          // Text ink below the cell may be clipped: the Canvas painter clears it
          // with the next row (or the canvas edge). Cursor ink is not.
          (layer === "cursor" &&
            ink.actualBoundingBoxDescent > rows * this.metrics.height - this.metrics.baseline) ||
          ink.actualBoundingBoxLeft > phase + padding / dpr ||
          ink.actualBoundingBoxRight > (right - left + padding) / dpr - phase)
      )
        return null;
      if (layer !== "cursor") {
        const overLeft = ink.actualBoundingBoxLeft - phase;
        const overRight = ink.actualBoundingBoxRight - ((right - left) / dpr - phase);
        padLeft = Math.min(padding, Math.ceil(Math.max(0, overLeft) * dpr) + 2);
        padRight = Math.min(padding, Math.ceil(Math.max(0, overRight) * dpr) + 2);
      }
    }
    const width = Math.max(1, right - left + padLeft + padRight);
    const height = Math.round(this.metrics.height * dpr) * rows;
    const slot = place(width, height);
    // Drawing in place avoids a scratch canvas per tile: copying one canvas
    // into another forces a GPU flush each time.
    const ctx = slot.ctx;
    const previousContext = this.ctx;
    const previousFont = this.currentFont;
    const previousTracking = this.trackGlyphBounds;
    const previousSelection = this.currentSelectionCoords;
    ctx.save();
    try {
      ctx.beginPath();
      ctx.rect(slot.x, slot.y, width, height);
      ctx.clip();
      ctx.clearRect(slot.x, slot.y, width, height);
      ctx.setTransform(dpr, 0, 0, dpr, slot.x + padLeft - left, slot.y);
      ctx.textBaseline = "alphabetic";
      ctx.textAlign = "left";
      this.currentSelectionCoords = null;
      this.ctx = ctx;
      this.currentFont = "";
      this.trackGlyphBounds = false;
      if (layer === "cursor") {
        const line: TerminalCell[] = [];
        line[x] = cell;
        this.renderCursor(x, 0, cursorStyle, line, 0, text);
      } else {
        this.renderCellText(cell, x, 0, text, cell.hoverUnderlines ?? 0, true);
        if (layer === "tint") {
          // Keep the coverage, drop the class grey: the GPU applies the cell colour.
          ctx.setTransform(1, 0, 0, 1, 0, 0);
          ctx.globalAlpha = 1;
          ctx.globalCompositeOperation = "source-in";
          ctx.fillStyle = "#fff";
          ctx.fillRect(slot.x, slot.y, width, height);
        }
      }
    } finally {
      ctx.restore();
      this.ctx = previousContext;
      this.currentFont = previousFont;
      this.trackGlyphBounds = previousTracking;
      this.currentSelectionCoords = previousSelection;
    }
    return { offset: -padLeft, monochrome: layer === "mask" || layer === "tint" };
  }

  /**
   * The grey whose text coverage equals that of `rgb`, or -1. Browsers adjust
   * glyph coverage for the paint colour, but per luminance class (Chrome 4,
   * WebKit 3 to 5): every colour of a class rasterizes each glyph bit-identically
   * to the class grey. The GPU atlas keeps one white tile per glyph and class
   * and tints it with the cell colour.
   */
  private tintGrey(rgb: number): number {
    return this.coverageProbe().classes.greyOf(rgb, this.coverageSignature);
  }

  /** Classes depend only on the raster key, so panes sharing one share its probes. */
  private coverageProbe(): Coverage {
    let coverage = coverageByKey.get(this.rasterKey);
    if (coverage) return coverage;
    if (coverageByKey.size >= 8) coverageByKey.clear();
    const dpr = this.devicePixelRatio;
    const canvas = this.canvas.ownerDocument.createElement("canvas");
    canvas.width = Math.ceil(this.metrics.width * 4 * dpr);
    canvas.height = Math.ceil(this.metrics.height * dpr);
    // A CPU canvas reads back cheaply and classifies colours like the tile canvas.
    const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.textBaseline = "alphabetic";
    coverage = { ctx, font: "", classes: new CoverageClasses(), colorGlyphs: new Map() };
    coverageByKey.set(this.rasterKey, coverage);
    return coverage;
  }

  /** Hash of the alpha a probe string gets in `rgb`; equal hashes share a class. */
  private readonly coverageSignature = (rgb: number): number => {
    const data = this.drawProbe(
      this.coverageProbe(),
      `${this.fontSize}px ${this.fontFamily}`,
      "@g",
      this.rgbToCSS((rgb >>> 16) & 255, (rgb >>> 8) & 255, rgb & 255),
    );
    let hash = 0x811c9dc5;
    for (let i = 3; i < data.length; i += 4) hash = Math.imul(hash ^ data[i], 0x01000193);
    return hash >>> 0;
  };

  /** Emoji and other colour glyphs ignore the paint colour and cannot be tinted. */
  private isColorGlyph(text: string, font: string): boolean {
    const coverage = this.coverageProbe();
    const key = `${font}\n${text}`;
    let colored = coverage.colorGlyphs.get(key);
    if (colored === undefined) {
      // Drawn in grey, any chroma comes from the glyph itself.
      const data = this.drawProbe(coverage, font, text, "rgb(128, 128, 128)");
      colored = false;
      for (let i = 0; i < data.length && !colored; i += 4)
        colored =
          data[i + 3] > 16 &&
          (Math.abs(data[i] - data[i + 1]) > 8 || Math.abs(data[i + 1] - data[i + 2]) > 8);
      if (coverage.colorGlyphs.size >= 4096) coverage.colorGlyphs.clear();
      coverage.colorGlyphs.set(key, colored);
    }
    return colored;
  }

  private drawProbe(
    coverage: Coverage,
    font: string,
    text: string,
    fillStyle: string,
  ): Uint8ClampedArray {
    const { ctx } = coverage;
    const { width, height } = ctx.canvas;
    ctx.clearRect(0, 0, width, height);
    if (coverage.font !== font) ctx.font = coverage.font = font;
    ctx.fillStyle = fillStyle;
    ctx.fillText(text, this.metrics.width / 2, this.metrics.baseline);
    return ctx.getImageData(0, 0, width, height).data;
  }

  /** Some stroked sprites extend into adjacent rows. Probe only cold sprite
   * shapes on a small CPU canvas; never read the presentation surface back. */
  private isSpriteCellBounded(
    cell: TerminalCell,
    x: number,
    left: number,
    right: number,
    padding: number,
  ): boolean {
    // Diagonal hatching differs between a full Canvas surface and an atlas
    // tile at DPR 1, even with RGBA tiles. Preserve the original stroke painter.
    if (cell.codepoint === 0x1fb98 || cell.codepoint === 0x1fb99) return false;
    const dpr = this.devicePixelRatio;
    const phase = Math.round((x * this.metrics.width * dpr - left) * 1e6);
    const key = `${cell.codepoint}/${cell.width}/${phase}`;
    const cached = this.spriteFits.get(key);
    if (cached !== undefined) return cached;
    const probe = (this.spriteProbe ??= document.createElement("canvas"));
    const verticalPadding = Math.max(4, Math.ceil(2 * dpr));
    const height = Math.round(this.metrics.height * dpr);
    probe.width = right - left + 2 * padding;
    probe.height = height + 2 * verticalPadding;
    const ctx = probe.getContext("2d", { willReadFrequently: true })!;
    ctx.scale(dpr, dpr);
    ctx.translate((padding - left) / dpr, verticalPadding / dpr);
    drawSpriteGlyph(
      ctx,
      cell.codepoint,
      x * this.metrics.width,
      0,
      cell.width * this.metrics.width,
      this.metrics.height,
      dpr,
    );
    const ink = ctx.getImageData(0, 0, probe.width, probe.height).data;
    let fits = true;
    for (let y = 0; y < probe.height && fits; y++) {
      if (y >= verticalPadding && y < verticalPadding + height) continue;
      for (let pixelX = 0; pixelX < probe.width; pixelX++) {
        if (ink[(y * probe.width + pixelX) * 4 + 3] !== 0) {
          fits = false;
          break;
        }
      }
    }
    if (this.spriteFits.size >= 2048) this.spriteFits.clear();
    this.spriteFits.set(key, fits);
    return fits;
  }

  private rasterizeGutter(
    scrollbackLength: number,
    rows: number,
    opacity: number,
    viewportY = 0,
    visibleRows = rows,
  ): HTMLCanvasElement {
    // The accelerator uploads the tile before the next call, so one scratch
    // canvas serves every scroll frame and scrollbar fade step.
    const tile = (this.gutterCanvas ??= document.createElement("canvas"));
    const gridWidth = Math.round(this.gridCols * this.metrics.width * this.devicePixelRatio);
    const width = Math.max(1, this.canvas.width - gridWidth);
    if (tile.width !== width) tile.width = width;
    if (tile.height !== this.canvas.height) tile.height = this.canvas.height;
    const ctx = tile.getContext("2d")!;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, tile.width, tile.height);
    ctx.scale(this.devicePixelRatio, this.devicePixelRatio);
    ctx.translate(-gridWidth / this.devicePixelRatio, 0);
    const previous = this.ctx;
    try {
      this.ctx = ctx;
      this.clearScrollbarGutter(this.gridCols, rows);
      if (opacity > 0) this.renderScrollbar(viewportY, scrollbackLength, visibleRows, opacity);
    } finally {
      this.ctx = previous;
    }
    return tile;
  }

  /**
   * Resolve the cells shown at viewport row `y`: a scrollback row when
   * scrolled up (floored split — see scrollbackOffsetForViewportRow), else
   * the active screen row. Null when the row has no data yet (e.g. a
   * scrollback page fetch still in flight).
   */
  private viewportGrapheme(y: number, x: number): string {
    const offset =
      this.currentViewportY > 0
        ? scrollbackOffsetForViewportRow(y, this.currentViewportY, this.currentScrollbackLength)
        : null;
    if (offset !== null)
      return (
        this.currentScrollbackProvider?.getScrollbackGraphemeString?.(offset, x) ??
        String.fromCodePoint(
          this.currentScrollbackProvider?.getScrollbackLine(offset)?.[x]?.codepoint || 32,
        )
      );
    const row = y - Math.floor(this.currentViewportY);
    return (
      this.currentBuffer?.getGraphemeString?.(row, x) ??
      String.fromCodePoint(this.currentBuffer?.getLine(row)?.[x]?.codepoint || 32)
    );
  }

  private resolveViewportLine(
    buffer: IRenderable,
    y: number,
    viewportY: number,
    scrollbackProvider: IScrollbackProvider | undefined,
    scrollbackLength: number,
  ): TerminalCell[] | null {
    if (viewportY > 0) {
      // Scrolled up — resolve scrollback vs visible screen with a floored
      // split (see scrollbackOffsetForViewportRow) so the boundary row isn't
      // dropped.
      const sbOffset = scrollbackOffsetForViewportRow(y, viewportY, scrollbackLength);
      if (sbOffset !== null && scrollbackProvider) {
        return scrollbackProvider.getScrollbackLine(sbOffset);
      }
      return buffer.getLine(y - Math.floor(viewportY));
    }
    return buffer.getLine(y);
  }

  /**
   * This two-pass approach (all cell backgrounds, then all cell text and decorations) is
   * necessary for proper rendering of complex scripts like Devanagari, where diacritics (like
   * vowel sign ि) can extend LEFT of the base character into the previous cell's visual area.
   * If we draw backgrounds and text in a single pass (cell by cell), the background of cell N
   * would cover any left-extending portions of graphemes from cell N-1.
   *
   * The graphics compositing path runs the two passes GLOBALLY (all rows' backgrounds, then
   * image layers, then all rows' text) via the split methods below; this per-row composition
   * keeps the legacy draw order.
   */
  private renderLine(line: TerminalCell[], y: number, cols: number): void {
    this.renderLineBackgroundPass(line, y, cols);
    this.renderLineTextPass(line, y);
  }

  private renderLineBackgroundPass(line: TerminalCell[], y: number, cols: number): void {
    const lineY = y * this.metrics.height;

    // We clear just the cell area - glyph overflow is handled by also
    // redrawing adjacent rows (see render() method).
    this.clearBackgroundRect(0, lineY, cols * this.metrics.width, this.metrics.height);

    // This ensures all backgrounds are painted before any text, allowing text to "bleed"
    // across cell boundaries without being covered by adjacent backgrounds.
    const selection = this.currentSelectionCoords;
    const contentRow = y - this.rowShift;
    if (selection && contentRow >= selection.startRow && contentRow <= selection.endRow) {
      // Selection colors may contain alpha, so keep per-cell compositing at snapped boundaries
      // for that overlay. Other rows paint the same opaque pixels through the merged runs below.
      for (let x = 0; x < line.length; x++) {
        if (line[x].width !== 0) this.renderCellBackground(line[x], x, y);
      }
    } else {
      let start = 0,
        end = 0,
        r = -1,
        g = -1,
        b = -1;
      const flush = () => {
        if (end <= start) return;
        this.ctx.fillStyle = this.rgbToCSS(r, g, b);
        this.fillRect(
          start * this.metrics.width,
          lineY,
          (end - start) * this.metrics.width,
          this.metrics.height,
        );
      };
      for (let x = 0; x < line.length; x++) {
        const cell = line[x];
        if (cell.width === 0) continue;
        const inverse = (cell.flags & CellFlags.INVERSE) !== 0;
        const cr = inverse ? cell.fg_r : cell.bg_r;
        const cg = inverse ? cell.fg_g : cell.bg_g;
        const cb = inverse ? cell.fg_b : cell.bg_b;
        const t = this.transparentBg;
        if (
          t &&
          (cell.bg_is_default ?? true) &&
          !inverse &&
          cr === t.r &&
          cg === t.g &&
          cb === t.b
        ) {
          flush();
          start = end = x + cell.width;
          r = g = b = -1;
          continue;
        }
        if (x !== end || cr !== r || cg !== g || cb !== b) {
          flush();
          start = x;
          r = cr;
          g = cg;
          b = cb;
        }
        end = x + cell.width;
      }
      flush();
    }

    // SEARCH OVERLAY: draw match backgrounds under the glyphs so text stays
    // readable. Active match uses a distinct color. Drawn after cell
    // backgrounds (PASS 1) and before text (PASS 2).
    const searchSpans = this.searchSpansByRow.get(y);
    if (searchSpans) {
      for (const span of searchSpans) {
        this.ctx.fillStyle = span.active
          ? this.theme.searchActiveMatchBackground
          : this.theme.searchMatchBackground;
        const sx = span.startCol * this.metrics.width;
        const sw = (span.endCol - span.startCol) * this.metrics.width;
        this.fillRect(sx, lineY, sw, this.metrics.height);
      }
    }
  }

  private renderLineTextPass(line: TerminalCell[], y: number): void {
    this.overflowRows.delete(y);
    // Text can safely extend beyond cell boundaries here (for complex scripts).
    for (let x = 0; x < line.length; x++) {
      const cell = line[x];
      if (cell.width === 0) continue; // Skip spacer cells for wide characters
      this.renderCellText(cell, x, y);
    }
  }

  /**
   * Composite Kitty graphics placements for one z layer ("below" = z < 0,
   * drawn between the background and text passes; "above" = z >= 0, drawn
   * after text). Within a layer, placements draw in ascending z, wire order
   * for ties (Array.prototype.sort is stable). Geometry is cell-grid scaled
   * and snapped to device pixels like fillRectSnapped; a negative row yields
   * a negative y and the canvas clips naturally. Placements whose bitmap has
   * not been transmitted yet draw nothing.
   */
  private drawGraphicsLayer(
    buffer: IRenderable,
    placements: readonly GraphicsPlacement[],
    layer: "below" | "above",
    viewportY: number = 0,
  ): void {
    const subset = placements
      .filter((p) => (layer === "below" ? p.z < 0 : p.z >= 0))
      .sort((a, b) => a.z - b.z);
    if (subset.length === 0) return;

    const scale = this.devicePixelRatio || 1;
    const snap = (v: number) => Math.round(v * scale) / scale;
    for (const p of subset) {
      const bitmap = buffer.getGraphicsImage?.(p.image_id);
      if (!bitmap) continue;
      // Active-screen rows render `viewportY` rows lower while scrolled into
      // history — images anchored to them shift identically.
      const row = p.row + viewportY;
      // X=/Y= cell offsets arrive in DEVICE pixels (the producer clamps them
      // against the device-pixel cell size the client reports); convert into
      // the CSS pixel space the context draws in. They shift the destination
      // rect without resizing it.
      const offX = (p.off?.[0] ?? 0) / scale;
      const offY = (p.off?.[1] ?? 0) / scale;
      const x1 = snap(p.col * this.metrics.width + offX);
      const y1 = snap(row * this.metrics.height + offY);
      const x2 = snap((p.col + p.cols) * this.metrics.width + offX);
      const y2 = snap((row + p.rows) * this.metrics.height + offY);
      if (x2 - x1 <= 0 || y2 - y1 <= 0) continue;
      if (p.src) {
        // Crop to the source rect, clamped to the bitmap (out-of-range source
        // rects throw in some canvas implementations); w/h 0 = to the image
        // edge. A rect that clamps to nothing draws nothing.
        const sx = Math.min(p.src[0], bitmap.width);
        const sy = Math.min(p.src[1], bitmap.height);
        const sw = p.src[2] > 0 ? Math.min(p.src[2], bitmap.width - sx) : bitmap.width - sx;
        const sh = p.src[3] > 0 ? Math.min(p.src[3], bitmap.height - sy) : bitmap.height - sy;
        if (sw <= 0 || sh <= 0) continue;
        this.ctx.drawImage(bitmap, sx, sy, sw, sh, x1, y1, x2 - x1, y2 - y1);
      } else {
        this.ctx.drawImage(bitmap, x1, y1, x2 - x1, y2 - y1);
      }
    }
  }

  /**
   * Selection highlighting is integrated here to avoid z-order issues with complex glyphs
   * (like Devanagari) that extend outside their cell bounds.
   */
  private renderCellBackground(cell: TerminalCell, x: number, y: number): void {
    const cellX = x * this.metrics.width;
    const cellY = y * this.metrics.height;
    const cellWidth = this.metrics.width * cell.width;

    const isSelected = this.isInSelection(x, y);

    if (isSelected) {
      this.ctx.fillStyle = this.theme.selectionBackground;
      this.fillRect(cellX, cellY, cellWidth, this.metrics.height);
      return;
    }

    let bg_r = cell.bg_r,
      bg_g = cell.bg_g,
      bg_b = cell.bg_b;

    if (cell.flags & CellFlags.INVERSE) {
      bg_r = cell.fg_r;
      bg_g = cell.fg_g;
      bg_b = cell.fg_b;
    }

    // Skip only true Default backgrounds that match the configured transparent
    // color. Explicit app-painted backgrounds can intentionally equal the theme
    // bg (Codex composer panels do this in some themes), so an RGB-only compare
    // would erase real UI styling.
    const t = this.transparentBg;
    const isTransparent =
      t !== null &&
      (cell.bg_is_default ?? true) &&
      (cell.flags & CellFlags.INVERSE) === 0 &&
      bg_r === t.r &&
      bg_g === t.g &&
      bg_b === t.b;
    if (!isTransparent) {
      this.ctx.fillStyle = this.rgbToCSS(bg_r, bg_g, bg_b);
      this.fillRect(cellX, cellY, cellWidth, this.metrics.height);
    }
  }

  /** Count both providers so overlapping hover preserves Canvas compositing. */
  private hoverUnderlineCount(cell: TerminalCell, x: number, y: number): number {
    y -= this.rowShift;
    const range = this.hoveredLinkRange;
    const inRange =
      range &&
      y >= range.startY &&
      y <= range.endY &&
      (y !== range.startY || x >= range.startX) &&
      (y !== range.endY || x <= range.endX);
    return (
      Number(cell.hyperlink_id > 0 && cell.hyperlink_id === this.hoveredHyperlinkId) +
      Number(!!inRange)
    );
  }

  private renderCellText(
    cell: TerminalCell,
    x: number,
    y: number,
    rasterText?: string,
    hoverUnderlines = this.hoverUnderlineCount(cell, x, y),
    atlas = false,
  ): void {
    const cellX = x * this.metrics.width;
    const cellY = y * this.metrics.height;
    const cellWidth = this.metrics.width * cell.width;

    if (
      cell.flags & CellFlags.INVISIBLE ||
      (!atlas && !this.textBlinkVisible && cell.flags & CellFlags.BLINK)
    ) {
      return;
    }

    // Kitty graphics placeholders draw as images, never as glyphs.
    if (cell.codepoint === KITTY_PLACEHOLDER_CP) {
      return;
    }

    // Empty cells and ordinary spaces have no glyph ink. Decorations and
    // hovered links still need this pass; their background was already drawn.
    if (
      cell.grapheme_len === 0 &&
      (cell.codepoint === 0 || cell.codepoint === 32) &&
      (cell.flags & (CellFlags.UNDERLINE | CellFlags.STRIKETHROUGH | CellFlags.OVERLINE)) === 0 &&
      !hoverUnderlines
    ) {
      return;
    }

    const isSelected = this.isInSelection(x, y);

    // Set text style — only reassign when the font string actually changes
    // (the canvas re-parses the shorthand on every set; most cells are plain).
    const style = (cell.flags & CellFlags.BOLD ? 1 : 0) | (cell.flags & CellFlags.ITALIC ? 2 : 0);
    const font = (this.textFonts[style] ??=
      `${style & 2 ? "italic " : ""}${style & 1 ? "bold " : ""}${this.fontSize}px ${this.fontFamily}`);
    if (font !== this.currentFont) {
      this.ctx.font = font;
      this.currentFont = font;
    }

    if (isSelected) {
      this.ctx.fillStyle = this.theme.selectionForeground;
    } else {
      let fg_r = cell.fg_r,
        fg_g = cell.fg_g,
        fg_b = cell.fg_b;

      if (cell.flags & CellFlags.INVERSE) {
        fg_r = cell.bg_r;
        fg_g = cell.bg_g;
        fg_b = cell.bg_b;
      }

      this.ctx.fillStyle = this.rgbToCSS(fg_r, fg_g, fg_b);
    }

    if (cell.flags & CellFlags.FAINT) {
      this.ctx.globalAlpha = 0.5;
    }

    const textX = cellX;
    const textY = cellY + this.metrics.baseline;

    let char: string;
    if (rasterText !== undefined) {
      char = rasterText;
    } else if (cell.grapheme_len > 0) {
      char = this.viewportGrapheme(y, x);
    } else {
      char = String.fromCodePoint(cell.codepoint || 32);
    }
    // The font draws a character with combining marks.
    const handledBySprite =
      cell.grapheme_len === 0 &&
      drawSpriteGlyph(
        this.ctx,
        cell.codepoint,
        cellX,
        cellY,
        cellWidth,
        this.metrics.height,
        this.devicePixelRatio,
      );
    if (!handledBySprite) {
      // Pixel copying must not preserve ink clipped at an old viewport edge,
      // or double-composite glyph overhang when repairing exposed rows. Cache
      // actual ink bounds, including fallback fonts and combining clusters.
      // Missing metrics conservatively disable copying, never clip the glyph.
      if (this.trackGlyphBounds) {
        if (font !== this.measuredFont) {
          this.measuredFont = font;
          this.measuredGlyphs = this.glyphBounds.get(font) ?? new Map();
          this.glyphBounds.set(font, this.measuredGlyphs);
        }
        const bounds = this.measuredGlyphs;
        let fits = bounds.get(char);
        if (fits === undefined) {
          const ink = this.ctx.measureText(char);
          fits =
            Number.isFinite(ink.actualBoundingBoxAscent) &&
            Number.isFinite(ink.actualBoundingBoxDescent) &&
            ink.actualBoundingBoxAscent <= this.metrics.baseline - 1 / this.devicePixelRatio &&
            ink.actualBoundingBoxDescent <=
              this.metrics.height - this.metrics.baseline - 1 / this.devicePixelRatio;
          if (bounds.size >= 2048) bounds.clear();
          bounds.set(char, fits);
        }
        if (!fits) this.overflowRows.add(y);
      }
      this.ctx.fillText(char, textX, textY);
      // Stem darkening: re-draw the glyph at a fraction of its alpha to boost
      // partial-coverage edge pixels (heavier weight, no geometry change),
      // emulating macOS font smoothing. Sprites are solid fills — skip them.
      if (this.stemDarkening > 0) {
        const baseAlpha = this.ctx.globalAlpha;
        this.ctx.globalAlpha = baseAlpha * this.stemDarkening;
        this.ctx.fillText(char, textX, textY);
        this.ctx.globalAlpha = baseAlpha;
      }
    }

    if (cell.flags & CellFlags.FAINT) {
      this.ctx.globalAlpha = 1.0;
    }

    // Draw underline (style packed in flags bits 8-10; see UlStyle)
    if (cell.flags & CellFlags.UNDERLINE) {
      const thickness = lineThickness(this.metrics.height, this.devicePixelRatio);
      const underlineY = Math.min(
        cellY + this.metrics.height - thickness,
        cellY + this.metrics.baseline + thickness * 2,
      );
      this.drawStyledUnderline(cell, cellX, cellY, cellWidth, underlineY, thickness);
    }

    if (cell.flags & CellFlags.STRIKETHROUGH) {
      const thickness = lineThickness(this.metrics.height, this.devicePixelRatio);
      const strikeY = cellY + this.metrics.height / 2;
      this.drawDecorationLine(cellX, strikeY, cellWidth, thickness);
    }

    if (cell.flags & CellFlags.OVERLINE) {
      const thickness = lineThickness(this.metrics.height, this.devicePixelRatio);
      this.drawDecorationLine(cellX, cellY, cellWidth, thickness);
    }

    // Preserve the Canvas paint order, including overlapping OSC 8/regex hover.
    for (let i = 0; i < hoverUnderlines; i++) {
      const thickness = lineThickness(this.metrics.height, this.devicePixelRatio);
      const underlineY = Math.min(
        cellY + this.metrics.height - thickness,
        cellY + this.metrics.baseline + thickness * 2,
      );
      this.ctx.fillStyle = "#4A90E2";
      this.drawDecorationLine(cellX, underlineY, cellWidth, thickness);
    }
  }

  private renderCursor(
    x: number,
    y: number,
    style: "block" | "underline" | "bar",
    line: TerminalCell[] | null,
    // Active-screen row backing this cursor cell, used only for the accent-glyph
    // grapheme lookup. Differs from the draw row `y` when scrolled into scrollback;
    // defaults to `y` for the unscrolled case.
    contentRow: number = y,
    rasterText?: string,
  ): void {
    // A cursor on a wide glyph covers both of its cells, as in Ghostty.
    x = leadingColumn(line, x);
    const cursorX = x * this.metrics.width;
    const cursorY = y * this.metrics.height;
    const cursorWidth = this.metrics.width * Math.max(1, line?.[x]?.width ?? 1);

    // OSC 12 cursor color override (from the state source) outranks the theme
    // cursor; null/absent falls back. The accent glyph keeps theme.cursorAccent
    // (OSC 12 only redefines the cursor color itself, matching Ghostty).
    const override = this.currentBuffer?.getCursorColorOverride?.();
    this.ctx.fillStyle = override
      ? this.rgbToCSS(override.r, override.g, override.b)
      : this.theme.cursor;

    // Unfocused panes draw a hollow outline box for every cursor style, matching
    // Ghostty's renderer (ghostty/src/renderer/cursor.zig). Drawn as four snapped
    // edge rects (reuses fillRect's pixel snapping; crisp at any DPR).
    if (!this.focused) {
      const w = cursorWidth;
      const h = this.metrics.height;
      const b = 1; // 1px outline in CSS px
      this.fillRect(cursorX, cursorY, w, b);
      this.fillRect(cursorX, cursorY + h - b, w, b);
      this.fillRect(cursorX, cursorY, b, h);
      this.fillRect(cursorX + w - b, cursorY, b, h);
      return;
    }

    switch (style) {
      case "block": {
        // Full cell block — opaque theme.cursor over the (already-painted) glyph.
        this.fillRect(cursorX, cursorY, cursorWidth, this.metrics.height);
        // The block hides the character; re-stamp it in cursorAccent so the cell
        // stays legible (matches Ghostty's inverted-cursor text color). Focused
        // block only — bar/underline don't cover the glyph.
        this.drawCursorAccentGlyph(x, y, line, contentRow, rasterText);
        break;
      }

      case "underline": {
        const underlineHeight = Math.max(2, Math.floor(this.metrics.height * 0.15));
        this.fillRect(
          cursorX,
          cursorY + this.metrics.height - underlineHeight,
          cursorWidth,
          underlineHeight,
        );
        break;
      }

      case "bar": {
        const barWidth = Math.max(2, Math.floor(this.metrics.width * 0.15));
        this.fillRect(cursorX, cursorY, barWidth, this.metrics.height);
        break;
      }
    }
  }

  /**
   * Re-draw the glyph at the focused block cursor in theme.cursorAccent so the
   * opaque cursor fill doesn't blank the character. Mirrors renderCellText's
   * grapheme + sprite lookup; only the fill color differs.
   */
  private drawCursorAccentGlyph(
    x: number,
    y: number,
    line: TerminalCell[] | null,
    // Active-screen row for the grapheme lookup; differs from the draw row `y`
    // while scrolled. Defaults to `y`.
    contentRow: number = y,
    rasterText?: string,
  ): void {
    const cell = line?.[x];
    if (!cell || cell.width === 0) return; // empty cell / wide-char spacer
    if (cell.flags & CellFlags.INVISIBLE) return;
    // Kitty graphics placeholders never paint a glyph (see renderCellText).
    if (cell.codepoint === KITTY_PLACEHOLDER_CP) return;
    // A blank/space cell has no glyph hidden under the block cursor, so there is
    // nothing to re-reveal in cursorAccent — skip the no-op fillText.
    if (cell.grapheme_len === 0 && (cell.codepoint === 0 || cell.codepoint === 32)) return;

    const cellX = x * this.metrics.width;
    const cellY = y * this.metrics.height;
    const cellWidth = this.metrics.width * cell.width;

    const style = (cell.flags & CellFlags.BOLD ? 1 : 0) | (cell.flags & CellFlags.ITALIC ? 2 : 0);
    const font = (this.textFonts[style] ??=
      `${style & 2 ? "italic " : ""}${style & 1 ? "bold " : ""}${this.fontSize}px ${this.fontFamily}`);
    if (font !== this.currentFont) {
      this.ctx.font = font;
      this.currentFont = font;
    }

    this.ctx.fillStyle = this.theme.cursorAccent;

    const handledBySprite =
      cell.grapheme_len === 0 &&
      drawSpriteGlyph(
        this.ctx,
        cell.codepoint,
        cellX,
        cellY,
        cellWidth,
        this.metrics.height,
        this.devicePixelRatio,
      );
    if (handledBySprite) return;

    let char: string;
    if (rasterText !== undefined) {
      char = rasterText;
    } else if (cell.grapheme_len > 0 && this.currentBuffer?.getGraphemeString) {
      char = this.currentBuffer.getGraphemeString(contentRow, x);
    } else {
      char = String.fromCodePoint(cell.codepoint || 32);
    }
    this.ctx.fillText(char, cellX, cellY + this.metrics.baseline);
  }

  /** Text blink is pane-local; hidden panes and grids without blink have no timer. */
  private syncTextBlink(): void {
    if (this.renderVisible && this.textBlinkRows.size) {
      if (this.textBlinkInterval === undefined)
        this.textBlinkInterval = window.setInterval(() => {
          this.textBlinkVisible = !this.textBlinkVisible;
          this.requestRender();
        }, 530);
    } else {
      if (this.textBlinkInterval !== undefined) clearInterval(this.textBlinkInterval);
      this.textBlinkInterval = undefined;
      this.textBlinkVisible = true;
    }
  }

  private syncCursorBlink(shouldBlink: boolean): void {
    if (shouldBlink && this.cursorBlinkInterval === undefined) {
      this.startCursorBlink();
    } else if (!shouldBlink && this.cursorBlinkInterval !== undefined) {
      this.stopCursorBlink();
    }
  }

  private startCursorBlink(): void {
    if (this.cursorBlinkInterval !== undefined) return;
    // xterm.js uses ~530ms blink interval
    this.cursorBlinkInterval = window.setInterval(() => {
      this.cursorVisible = !this.cursorVisible;
      this.requestRender();
    }, 530);
  }

  private stopCursorBlink(): void {
    if (this.cursorBlinkInterval !== undefined) {
      clearInterval(this.cursorBlinkInterval);
      this.cursorBlinkInterval = undefined;
    }
    this.cursorVisible = true;
  }

  /**
   * Show the cursor solid and restart the blink countdown from "now". Called on
   * activity (cursor movement) so the cursor stays solid while typing/navigating
   * and only resumes blinking after a full idle interval. No-op when blink is not
   * currently running (disabled or unfocused).
   */
  private resetCursorBlinkPhase(): void {
    this.cursorVisible = true;
    if (this.cursorBlinkInterval !== undefined) {
      clearInterval(this.cursorBlinkInterval);
      this.cursorBlinkInterval = undefined;
      this.startCursorBlink();
    }
  }

  private updateAcceleratedColorSupport(): void {
    const base = hexToRgb(this.theme.background);
    this.acceleratedBaseBackground = base ? (base.r << 16) | (base.g << 8) | base.b : 0;
    this.acceleratedColorsSafe =
      !!hexToRgb(this.theme.cursor) &&
      !!hexToRgb(this.theme.cursorAccent) &&
      (this.allowTransparency || !!base);
  }

  /** Applies the colors of a theme. */
  public setTheme(theme: ITheme): void {
    this.rasterRevision++;
    this.theme = { ...DEFAULT_THEME, ...theme };
    this.updateAcceleratedColorSupport();
    // Re-resolve the transparent bg so an unconfigured value tracks the new
    // theme background (a value set explicitly via options stays fixed).
    this.transparentBg = hexToRgb(this.transparentBackgroundOption ?? this.theme.background);
    // Normal scheduled paints use forceAll=false and only repaint dirty rows, so a theme swap
    // would not recolor idle content without this one-shot full repaint.
    this.forceNextRender = true;
    this.requestRender();
  }

  /** Sets whether the background is erased to transparent, and repaints everything. */
  public setAllowTransparency(allow: boolean): void {
    if (allow === this.allowTransparency) return;
    this.allowTransparency = allow;
    this.updateAcceleratedColorSupport();
    this.rasterRevision++;
    this.forceNextRender = true;
    this.requestRender();
  }

  /** Sets the font size and measures the cells again. */
  public setFontSize(size: number): void {
    const fontSize = validateFontSize(size, "CanvasRenderer.fontSize");
    const metrics = this.measureFont(fontSize);
    this.calculateCanvasDimensions(this.gridCols, this.gridRows, metrics);
    this.fontSize = fontSize;
    this.metrics = metrics;
    this.invalidatePixelGeometry();
    this.requestRender();
  }

  /**
   * Adopts a new device pixel ratio, as after the window moves to a display
   * with another scale or the page zooms. Cell metrics are CSS pixels and
   * stay; the backing store, pixel snapping and glyph rasters follow.
   */
  public setDevicePixelRatio(ratio: number): void {
    const devicePixelRatio = validateDevicePixelRatio(ratio, "CanvasRenderer.devicePixelRatio");
    if (devicePixelRatio === this.devicePixelRatio) return;
    // A backing store over the canvas budget rejects the ratio before any
    // state changes, overscan Rows included.
    this.calculateCanvasDimensions(
      this.gridCols,
      this.gridRows + this.overscanRows,
      this.metrics,
      devicePixelRatio,
    );
    this.devicePixelRatio = devicePixelRatio;
    this.invalidatePixelGeometry();
    this.accelerator?.invalidate();
    this.resize(this.gridCols, this.gridRows);
  }

  /**
   * Sets the font family and measures the cells again. Setting the same string again does nothing.
   */
  public setFontFamily(family: string): void {
    // Exact unit metrics belong to the previous face; measure the new one
    // until the host supplies its metrics.
    const metrics = this.measureFont(this.fontSize, family, null);
    this.calculateCanvasDimensions(this.gridCols, this.gridRows, metrics);
    this.fontFamily = family;
    this.fontMetrics = undefined;
    this.metrics = metrics;
    this.invalidatePixelGeometry();
    this.requestRender();
  }

  /**
   * Live-update glyph stem darkening (0..1). Lower = lighter/"faded", closer to
   * Ghostty. Normal scheduled paints only repaint dirty rows, so we force a
   * one-shot full repaint — otherwise the change would not show on idle content
   * until new producer output happened to dirty the affected rows.
   */
  public setStemDarkening(value: number): void {
    validateStemDarkening(value, "CanvasRenderer.stemDarkening");
    if (value === this.stemDarkening) return;
    this.stemDarkening = value;
    this.rasterRevision++;
    this.forceNextRender = true;
    this.requestRender();
  }

  /**
   * Set (or clear) exact font metrics and remeasure. Pass undefined to fall
   * back to canvas measurement (e.g. when the resolved font can't be verified).
   */
  public setFontMetrics(metrics?: FontUnitMetrics): void {
    if (metrics !== undefined) {
      validateFontMetrics(metrics, "CanvasRenderer.fontMetrics");
    }
    const cellMetrics = this.measureFont(this.fontSize, this.fontFamily, metrics ?? null);
    this.calculateCanvasDimensions(this.gridCols, this.gridRows, cellMetrics);
    this.fontMetrics = metrics;
    this.metrics = cellMetrics;
    this.invalidatePixelGeometry();
    this.requestRender();
  }

  /** Sets the line height and measures the cells again. */
  public setLineHeight(lineHeight: number): void {
    const validated = validateLineHeight(lineHeight, "CanvasRenderer.lineHeight");
    const metrics = this.measureFont(this.fontSize, this.fontFamily, this.fontMetrics, validated);
    this.calculateCanvasDimensions(this.gridCols, this.gridRows, metrics);
    this.lineHeight = validated;
    this.metrics = metrics;
    this.invalidatePixelGeometry();
    this.requestRender();
  }

  /** Sets the shape of the cursor. */
  public setCursorStyle(style: "block" | "underline" | "bar"): void {
    if (style === this.cursorStyle) return;
    this.cursorStyle = style;
    this.requestRender();
  }

  /**
   * Set pane focus. Unfocused panes render a hollow cursor and stop blinking.
   * Requesting a paint here lets the focusChanged check in render() repaint the
   * cursor row immediately, even when the terminal is otherwise idle.
   */
  public setFocused(focused: boolean): void {
    if (focused === this.focused) return;
    this.focused = focused;
    this.accelerator?.setFocused?.(focused);
    this.requestRender();
  }

  /** Enables or disables cursor blinking. */
  public setCursorBlink(enabled: boolean): void {
    if (enabled === this.cursorBlink) return;
    if (enabled && !this.cursorBlink) {
      this.cursorBlink = true;
      this.startCursorBlink();
    } else if (!enabled && this.cursorBlink) {
      this.cursorBlink = false;
      this.stopCursorBlink();
    }
    this.requestRender();
  }

  /**
   * @param opacity Opacity level (0-1) for fade in/out effect
   */
  private renderScrollbar(
    viewportY: number,
    scrollbackLength: number,
    visibleRows: number,
    opacity: number = 1,
  ): void {
    const ctx = this.ctx;
    // In the sub-row strip the visible window starts where the host's
    // translation puts row 0, so the bar stays fixed while content moves.
    const windowTop = -this.pixelScrollOffsetPx;
    const canvasHeight =
      this.canvas.height / this.devicePixelRatio - this.rowShift * this.metrics.height;
    const canvasWidth = this.canvas.width / this.devicePixelRatio;

    const scrollbarWidth = SCROLLBAR_WIDTH;
    const scrollbarX = canvasWidth - scrollbarWidth;
    const scrollbarPadding = 4;
    const scrollbarTrackHeight = canvasHeight - scrollbarPadding * 2;

    if (opacity <= 0 || scrollbackLength === 0) return;

    const totalLines = scrollbackLength + visibleRows;
    const thumbHeight = Math.max(20, (visibleRows / totalLines) * scrollbarTrackHeight);

    // Position: 0 = at bottom, scrollbackLength = at top
    const scrollPosition = viewportY / scrollbackLength; // 0 to 1
    const thumbY =
      windowTop + scrollbarPadding + (scrollbarTrackHeight - thumbHeight) * (1 - scrollPosition);

    ctx.fillStyle = `rgba(128, 128, 128, ${0.1 * opacity})`;
    this.fillRect(scrollbarX, windowTop + scrollbarPadding, scrollbarWidth, scrollbarTrackHeight);

    const isScrolled = viewportY > 0;
    const baseOpacity = isScrolled ? 0.5 : 0.3;
    ctx.fillStyle = `rgba(128, 128, 128, ${baseOpacity * opacity})`;
    this.fillRect(scrollbarX, thumbY, scrollbarWidth, thumbHeight);
  }
  /** Cell size and font metrics, in CSS pixels. */
  public getMetrics(): FontMetrics {
    return { ...this.metrics };
  }

  /**
   * Return a snapshot of font and renderer state for diagnostic logging.
   *
   * Enumerates the document.fonts set to report loaded-status for any face
   * that matches the resolved font family.
   */
  public getDiagnostics(): {
    fontFamily: string;
    fontSize: number;
    cellWidth: number;
    cellHeight: number;
    baseline: number;
    devicePixelRatio: number;
    loadedFaces: Array<{ family: string; style: string; weight: string; status: string }>;
  } {
    const loadedFaces: Array<{ family: string; style: string; weight: string; status: string }> =
      [];
    if (typeof document !== "undefined" && document.fonts) {
      document.fonts.forEach((face) => {
        if (
          face.family.toLowerCase().includes(this.fontFamily.split(",")[0].trim().toLowerCase())
        ) {
          loadedFaces.push({
            family: face.family,
            style: face.style,
            weight: face.weight,
            status: face.status,
          });
        }
      });
    }
    return {
      fontFamily: this.fontFamily,
      fontSize: this.fontSize,
      cellWidth: this.metrics.width,
      cellHeight: this.metrics.height,
      baseline: this.metrics.baseline,
      devicePixelRatio: this.devicePixelRatio,
      loadedFaces,
    };
  }

  /**
   * Get canvas element (needed by SelectionManager)
   */
  public getCanvas(): HTMLCanvasElement {
    return this.canvas;
  }

  /** Sets the selection that the renderer paints. */
  public setSelectionManager(manager: SelectionManager): void {
    this.selectionManager = manager;
    this.requestRender();
  }

  /**
   * Set search match highlights (ABSOLUTE buffer coords) and the active match
   * index. Clearing = setSearchHighlights([], -1). Schedules a coalesced paint.
   */
  public setSearchHighlights(matches: SearchMatch[], activeIndex: number): void {
    this.searchMatches = matches;
    this.searchActiveIndex = activeIndex;
    this.requestRender();
  }

  private isInSelection(x: number, y: number): boolean {
    const sel = this.currentSelectionCoords;
    if (!sel) return false;
    y -= this.rowShift;

    const { startCol, startRow, endCol, endRow } = sel;

    // Block/column selection: a plain rectangle, same column band every row.
    if (sel.rectangular) {
      return y >= startRow && y <= endRow && x >= startCol && x <= endCol;
    }

    if (startRow === endRow) {
      return y === startRow && x >= startCol && x <= endCol;
    }

    if (y === startRow) {
      return x >= startCol;
    } else if (y === endRow) {
      return x <= endCol;
    } else if (y > startRow && y < endRow) {
      return true;
    }

    return false;
  }

  /** Sets the OSC 8 hyperlink id under the pointer, which is drawn highlighted. */
  public setHoveredHyperlinkId(hyperlinkId: number): void {
    if (hyperlinkId === this.hoveredHyperlinkId) return;
    this.hoveredHyperlinkId = hyperlinkId;
    this.requestRender();
  }

  /**
   * Used for regex-detected URLs. Pass null to clear the hover state.
   */
  public setHoveredLinkRange(
    range: {
      startX: number;
      startY: number;
      endX: number;
      endY: number;
    } | null,
  ): void {
    if (
      range === this.hoveredLinkRange ||
      (range !== null &&
        this.hoveredLinkRange !== null &&
        range.startX === this.hoveredLinkRange.startX &&
        range.startY === this.hoveredLinkRange.startY &&
        range.endX === this.hoveredLinkRange.endX &&
        range.endY === this.hoveredLinkRange.endY)
    ) {
      return;
    }
    this.hoveredLinkRange = range;
    this.requestRender();
  }

  /** Cell width in CSS pixels. */
  public get charWidth(): number {
    return this.metrics.width;
  }

  /** Cell height in CSS pixels. */
  public get charHeight(): number {
    return this.metrics.height;
  }

  /** Clears the canvas and schedules a repaint. */
  public clear(): void {
    this.accelerator?.invalidate();
    this.accelerator?.hide();
    this.acceleratedLastFrame = false;
    this.scrollPixelsValid = false;
    this.clearBackgroundRect(
      0,
      0,
      this.canvas.width / this.devicePixelRatio,
      this.canvas.height / this.devicePixelRatio,
    );
    this.requestRender();
  }

  /** Releases the resources of the renderer. */
  public dispose(): void {
    this.renderVisible = false;
    this.syncTextBlink();
    this.textBlinkRows.clear();
    this.fonts?.removeEventListener("loadingdone", this.onFontsLoaded);
    this.accelerator?.dispose();
    this.rasterCanvas = undefined;
    this.spriteProbe = undefined;
    this.spriteFits.clear();
    this.stopCursorBlink();
    this.glyphBounds.clear();
    this.measuredGlyphs.clear();
    this.overflowRows.clear();
    this.paintedBuffer = null;
    this.currentBuffer = null;
    this.currentScrollbackProvider = undefined;
  }
}
