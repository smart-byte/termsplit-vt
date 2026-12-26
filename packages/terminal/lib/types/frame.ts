/**
 * Protocol-mirroring types for the producer FrameUpdate wire format.
 *
 * These mirror the producer wire definitions; keep
 * them in sync when the wire format changes (see docs/FRAME-PROTOCOL.md).
 */

import type { TerminalCell, GraphicsPlacement } from "../types";

/** Version of the frame schema. A frame without `schema_version` counts as version 0. */
export const FRAME_SCHEMA_VERSION = 1;

// `Cell` is the renderer-facing cell shape (flat RGB). The producer does NOT send
// this shape on the wire — it sends `WireCell` (below), which the
// FrameStateSource converts to TerminalCell. Kept as an alias for any
// renderer-side consumer that wants the resolved shape.
/** A cell of a frame. It has the same shape as the cells of the terminal state. */
export type Cell = TerminalCell;

/**
 * A color as it is sent: the default color, an entry of the palette, or an RGB value.
 */
export type CellColor = "Default" | { Palette: number } | { Rgb: [number, number, number] };

/**
 * A cell exactly as the producer serializes it. The renderer cannot consume this
 * directly — FrameStateSource.toTerminalCell() resolves the tagged colors
 * to the flat fg_r/fg_g/fg_b form of TerminalCell.
 */
export interface WireCell {
  /** Unicode code point of the cell. */
  codepoint: number;
  /** Foreground color. */
  fg: CellColor;
  /** Background color. */
  bg: CellColor;
  /** u16: bits 0-7 are CellFlags, bits 8-10 the packed underline style. */
  flags: number;
  /**
   * 0 for the spacer after a wide character, 1 for a narrow cell, 2 for the first cell of a wide
   * character.
   */
  width: number;
  /** 0 for no hyperlink; otherwise an id of the frame's hyperlink table. */
  hyperlink_id: number;
  /** 0 for a single code point; otherwise an index into the frame's grapheme table. */
  grapheme_idx: number;
  /**
   * Underline color (SGR 58/59). Absent or "Default" = the underline uses the
   * cell fg; the producer skips Default on the wire so ordinary cells pay nothing.
   */
  ul?: CellColor;
}

/**
 * Program-driven color redefinitions, intercepted by the producer from
 * OSC 4/104 (palette) and OSC 10/110, 11/111 (default fg/bg).
 *
 * Always a FULL table, not a delta: when a frame carries this field the client
 * replaces its whole override state with it. Omission means unchanged on an
 * Incremental frame and an empty/reset table on a Full frame.
 */
export interface ColorOverrides {
  /** Redefined 256-color palette entries: [index, [r, g, b]] pairs. */
  palette: Array<[number, [number, number, number]]>;
  /** Default foreground override, or null when not overridden. */
  fg: [number, number, number] | null;
  /** Default background override, or null when not overridden. */
  bg: [number, number, number] | null;
  /**
   * Cursor color override (OSC 12), or null when not overridden. Same
   * replace-whole-table semantics as fg/bg/palette: every table replaces the
   * previous cursor override too, so a table without it clears it.
   */
  cursor?: [number, number, number] | null;
}

/** A hyperlink entry carried in a FrameUpdate. */
export interface HyperlinkEntry {
  /** Numeric ID matching TerminalCell.hyperlink_id. */
  id: number;
  /** The URI of the OSC 8 link. */
  uri: string;
}

/** A full viewport row (used in full-redraw frames). */
export interface FrameRow {
  /** The cells of the row, left to right. */
  cells: WireCell[];
  /**
   * True when this row is a soft-wrap continuation of the previous row (libghostty sets the wrap
   * bit on the continuation row, not the row that overflowed).
   */
  wrapped: boolean;
  /** OSC 133 semantic mark: 0/absent = none, 1 = prompt, 2 = prompt continuation. */
  semantic?: number;
}

/** A dirty (changed) viewport row (used in partial-update frames). */
export interface DirtyRow {
  /** 0-based row index in the active screen. */
  y: number;
  /** The cells of the row, left to right. */
  cells: WireCell[];
  /**
   * True when this row is a soft-wrap continuation of the previous row (libghostty sets the wrap
   * bit on the continuation row, not the row that overflowed).
   */
  wrapped: boolean;
  /** OSC 133 semantic mark: 0/absent = none, 1 = prompt, 2 = prompt continuation. */
  semantic?: number;
}

/** A scrollback row from a scrollback window. */
export interface ScrollbackRow {
  /** The cells of the row, left to right. */
  cells: WireCell[];
  /**
   * True when this row is a soft-wrap continuation of the previous row (libghostty sets the wrap
   * bit on the continuation row, not the row that overflowed).
   */
  wrapped?: boolean;
  /** OSC 133 semantic mark: 0/absent = none, 1 = prompt, 2 = prompt continuation. */
  semantic?: number;
}

/**
 * Cursor as serialized on the wire. Note `shape` is capitalized ("Block", "Bar",
 * "Underline"); FrameStateSource maps it to the lowercase `style` that the
 * renderer's IStateSource expects.
 */
export interface FrameCursor {
  /** Column, 0-based. */
  x: number;
  /** Row, 0-based. */
  y: number;
  /** Whether the cursor is shown. */
  visible: boolean;
  /** Whether the cursor blinks. */
  blinking: boolean;
  /** True: use the defaults of the host. False or absent: use `shape` and `blinking`. */
  follows_defaults?: boolean;
  /** Cursor shape, as the producer names it. */
  shape: "Block" | "Bar" | "Underline";
}

/**
 * 32-bit words per row in {@link BinaryFramePayload.row_meta}: `[y | (cols << 16), wrapped |
 * (semantic << 8)]`.
 */
export const BINARY_ROW_META_WORDS = 2;

/**
 * 32-bit words per cell in {@link BinaryFramePayload.cells}:
 * `[codepoint, packedFg, packedBg, packedUl, flags | (width << 16), hyperlinkId, graphemeIdx]`.
 */
export const BINARY_CELL_WORDS = 7;

/**
 * Zero-copy flat binary cell payload produced by the binary frame encoder.
 * `row_meta` and `cells` are direct `Uint32Array` views over the incoming
 * `ArrayBuffer`, avoiding per-cell JS object allocation during transport decode.
 */
export interface BinaryFramePayload {
  /** 0 = Full, 1 = Incremental, 2 = Scroll. */
  kind: 0 | 1 | 2;
  /** Baseline sequence for Scroll payloads (`kind === 2`). */
  base_sequence?: number;
  /** Positive scroll offset for Scroll payloads (`kind === 2`). */
  offset?: number;
  /** Number of rows in `row_meta`. */
  row_count: number;
  /** Number of cells in `cells`. */
  total_cells: number;
  /** Per row: {@link BINARY_ROW_META_WORDS} words. */
  row_meta: Uint32Array;
  /** Per cell: {@link BINARY_CELL_WORDS} words. */
  cells: Uint32Array;
}

/**
 * The row payload of a FrameUpdate. `Scroll` has the metadata semantics of `Full`,
 * but it needs the grid of the frame before. `Binary` carries the same semantics
 * in flat `Uint32Array` views over a binary frame buffer.
 */
export type FramePayload =
  | { Full: FrameRow[] }
  | { Incremental: DirtyRow[] }
  | { Scroll: { base_sequence: number; offset: number; rows: DirtyRow[] } }
  | { Binary: BinaryFramePayload };

/**
 * A single frame of a producer.
 *
 * `payload` is either a `Full` viewport snapshot (discard the active buffer and
 * rebuild from it) or an `Incremental` set of changed rows. A `Full` frame may
 * jump forward to recover from dropped updates, but must never roll the same
 * stream epoch backward. An `Incremental` frame must be applied in order.
 */
export interface FrameUpdate {
  /**
   * Version of the frame schema: {@link FRAME_SCHEMA_VERSION}, or absent for version 0,
   * which needs neither `session_id` nor `stream_epoch`.
   */
  schema_version?: number;

  /**
   * Logical PTY session identity. Required from version 1 on. Frames without it
   * belong to one stream.
   */
  session_id?: string;

  /**
   * Stable identity for one frame-producer incarnation. Changes when a
   * session is recreated, even when `session_id` is reused. Sequence numbers
   * are ordered only within this epoch. Required from version 1 on; without it
   * the frames of two incarnations cannot be told apart.
   */
  stream_epoch?: string;

  /** Monotonically increasing sequence number. Gaps indicate a drop. */
  sequence: number;

  /** Row data: a full snapshot (`Full`) or an incremental diff (`Incremental`). */
  payload: FramePayload;

  /**
   * Rows currently in the session's scrollback ring — the scrollback length /
   * scrollbar extent. The visible window is fetched lazily by a scrollback request
   * rather than streamed. Absent counts as 0.
   *
   * Pairs with `scrollback_revision`: `total` answers "how far can I scroll",
   * `revision` answers "did my cached pages just become stale".
   */
  scrollback_total?: number;

  /**
   * Monotonic revision of scrollback *contents*.
   *
   * Client contract: when this changes between frames, the absolute offsets of
   * cached scrollback pages may have shifted, so the client must
   * invalidate (refetch) them. `scrollback_total` alone is insufficient — once
   * the ring is at capacity, appending evicts the oldest line and `total` stays
   * constant even though every cached offset is now one line off. `revision`
   * increments on that capped-ring rotation (and on growth), so it is the
   * precise "history moved" signal.
   */
  scrollback_revision?: number;

  /** Absolute identity of the oldest retained history row. */
  scrollback_origin?: number;

  /** Changes when reflow/reset/clear invalidates absolute row identity. */
  scrollback_epoch?: number;

  /** Hyperlink table delta: new or updated entries since last frame. */
  hyperlinks: HyperlinkEntry[];

  /** Cursor state after this frame. */
  cursor: FrameCursor;

  /**
   * Terminal mode bitfield — bit positions defined by ModeBits in lib/sources/frame-source.ts.
   * Encodes alt-screen, bracketed-paste, focus-events, and mouse-tracking flags.
   */
  modes: number;

  /**
   * Per-frame grapheme cluster strings indexed by WireCell.grapheme_idx
   * (index 0 = "not a grapheme").
   */
  graphemes?: string[];

  /**
   * Program-driven color state (OSC 4/10/11 SET). Attached by the producer when
   * it changed since the last emitted frame and on every full redraw. When
   * present it REPLACES the client's whole override table. On Incremental,
   * absent means unchanged; on Full, absent explicitly resets all overrides.
   * The producer always sends a full frame when the overrides change, so applying
   * the table before ingesting this frame's rows is sufficient.
   */
  color_overrides?: ColorOverrides;

  /**
   * Kitty graphics placements on the active viewport. When present it REPLACES
   * the whole placement list (empty array = clear). On Incremental, absent
   * means unchanged; on Full, absent resets to an empty list. Image pixels
   * arrive separately (FrameStateSource.ingestImage), never in frames.
   */
  graphics?: GraphicsPlacement[];

  /**
   * Program-set terminal title (OSC 0/2). Attached by the producer when it
   * changed since the last frame and on every full redraw. On Incremental,
   * absent means unchanged; on Full, absent resets to an empty title. An empty
   * string is a real value (the program cleared the title).
   */
  title?: string;

  /** Optional input latency trace id attached to the first frame after input. */
  input_trace_id?: string;

  /** Producer-side milliseconds from PTY write start to first child output. */
  input_to_output_ms?: number;

  /** Producer-side milliseconds from PTY write start to emitted frame. */
  input_to_frame_ms?: number;
}

/**
 * A window of live scrollback rows returned for a scrollback request.
 *
 * Mirrors the `ScrollbackWindow` wire type.
 */
export interface ScrollbackWindow {
  /** Session the rows belong to. */
  sessionId: string;
  /** Offset from the top of the scrollback buffer (0 = oldest line). */
  offset: number;
  /** The requested rows (may be fewer than `len` if near the end). */
  rows: ScrollbackRow[];
  /** Number of scrollback rows the producer holds. */
  totalRows: number;
  /**
   * Hyperlink id → URI table for OSC 8 links referenced by `rows`. Ids are
   * local to this window; resolve scrollback cell `hyperlink_id`s against it
   * (independent of the live-frame hyperlink table).
   */
  hyperlinks?: HyperlinkEntry[];
  /**
   * Grapheme cluster strings indexed by `WireCell.grapheme_idx` (index 0
   * unused). Resolves history clusters (ZWJ emoji, flags, combining marks).
   */
  graphemes?: string[];
  /** Absolute history identity observed while the producer built this page. */
  scrollbackOrigin?: number;
  /** Epoch observed while the producer built this page; see `scrollbackOrigin`. */
  scrollbackEpoch?: number;
}
