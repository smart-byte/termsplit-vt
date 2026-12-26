import type { IRenderable } from "../renderer";
import type { TerminalCell } from "../types";
import type { RenderScrollDamage } from "../state-source";

/** Viewport-only decorations; never stored in VT or wire cells. */
export interface AcceleratedCell extends TerminalCell {
  hoverUnderlines?: number;
}

/** Reserves a tile of `width` × `height` device pixels and says where to draw it. */
export type RasterSlot = (
  width: number,
  height: number,
) => { ctx: CanvasRenderingContext2D; x: number; y: number };

/** What `RowPacker.pack` found, as views that the next call overwrites. */
export interface PackedRows {
  /** Words of requests to answer before anything is packed, or `REQUESTS_FULL`. */
  requests: number;
  /** Where the first row of the picture is in the buffer; the others follow in a ring. */
  first: number;
  /** `ROW_BLINK` and `ROW_RASTER` for each row of the picture. */
  flags: Uint32Array;
  /** Places in the buffer of the rows that changed, and their cells. */
  places: Uint32Array;
  cells: Uint32Array;
}
/** There is no room for another tile until the next picture. */
export const REQUESTS_FULL = 0xffffffff;
export const ROW_BLINK = 1;
export const ROW_RASTER = 2;

/** Packs the rows of a terminal in the page into cells for the GPU, without an object for each cell. */
export interface RowPacker {
  pack(picture: Uint32Array): PackedRows;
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
  /** Forgets the tiles of a page of the glyph atlas, for all packers and also after `free`. */
  readonly dropTilePage: (page: number) => void;
  free(): void;
}

/** A source whose terminal runs in the page. */
export interface PackedSource extends IRenderable {
  createRowPacker(): RowPacker;
  /** Cells of row `y` of the screen, wherever the picture is in the scrollback. */
  readRow(y: number): TerminalCell[] | null;
}

/** What a `RowPacker` needs to know besides the terminal. */
export interface PackedProjection {
  /** Rows of the scrollback above the screen. */
  scrolled: number;
  /** A default background that is not painted, and what is there in its place, or -1 for nothing. */
  unpainted: number;
  base: number;
  selectedText: number;
  selected: number;
  hoveredLink: number;
  /** Row, first column, end and kind (0 for selected, 1 for a link that is pointed at) of each piece. */
  pieces: readonly number[];
  /** Called with the rows of the picture that have blinking text. */
  blinkRows(rows: Iterable<number>): void;
}

/** Internal synchronous paint seam. A rejected frame is painted by Canvas. */
export interface AcceleratedFrame {
  source: IRenderable;
  /** Set when `source` is a `PackedSource`, whose rows are not read cell by cell then. */
  packed?: PackedProjection;
  cols: number;
  rows: number;
  width: number;
  height: number;
  cellWidth: number;
  cellHeight: number;
  revision: number;
  rasterKey: string;
  /** Packed opaque RGB, or -1 for a transparent background. */
  backgroundColor(cell: TerminalCell): number;
  /** Viewport projection; source identity and dirty acknowledgement stay upstream. */
  getLine?(row: number): TerminalCell[] | null;
  getGraphemeString?(row: number, col: number): string;
  resolveCell?(cell: TerminalCell, x: number, y: number): AcceleratedCell;
  dirtyRows?: ReadonlySet<number>;
  /** Text phase is independent of cursor blink and never changes atlas pixels. */
  textBlinkVisible?: boolean;
  textBlinkDamage?: ReadonlySet<number>;
  viewportY?: number;
  backgrounds?: readonly { x: number; y: number; width: number; color: number }[];
  /** Main-thread time of the last Canvas fallback paint. Glyph warm-up may
   * spend about as much per frame: a rejected frame pays it anyway. */
  fallbackMs?: number;
  /** Compose complex content as retained raster patches on the GPU. */
  rasterAll?: boolean;
  rasterizeRows?(rows: ReadonlySet<number>): HTMLCanvasElement;
  forceAll: boolean;
  scroll: RenderScrollDamage | null;
  cursor: { x: number; y: number; visible: boolean; key: string };
  /** Draws the cell into the tile `place` reserves, or returns null when the
   * GPU could not reproduce the Canvas pixels. For "mask" and "tint",
   * `monochrome: false` asks for a coloured tile instead; nothing was drawn. */
  rasterize(
    cell: AcceleratedCell,
    text: string,
    x: number,
    layer: "text" | "cursor" | "mask" | "tint",
    place: RasterSlot,
  ): { offset: number; monochrome?: boolean } | null;
  /** Grey that rasterizes text with the same coverage as `rgb`, or -1. "tint"
   * tiles drawn in it are shared by every colour of its class. */
  tintGrey?(rgb: number): number;
  /** The rule by which `tintGrey` groups colors, or 0 while it is not known. */
  tintRule?(): number;
  gutterKey: string;
  rasterizeGutter(): HTMLCanvasElement;
}

export interface FrameAccelerator {
  isReady?(): boolean;
  paint(frame: AcceleratedFrame): boolean;
  hide(reason?: string): void;
  invalidate(): void;
  setVisible?(visible: boolean): void;
  /** The host is about to change the fallback canvas box. Keep presenting the previous
   * box until the next paint reallocates the surface: a stale bitmap in a larger box
   * reads as a stretch. */
  holdPresentation?(): void;
  setFocused?(focused: boolean): void;
  dispose(): void;
}
