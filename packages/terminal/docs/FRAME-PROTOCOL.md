# Frame protocol

The producer-agnostic contract between any external frame producer (for example a
native host, worker, or remote server running a VT engine) and
`FrameStateSource`. Implement it and `@termsplit/terminal` renders your terminal
with **zero WASM** shipped to the browser.

All frame-protocol exports live on the dedicated **`@termsplit/terminal/frames`**
subpath (`FrameStateSource`, `ModeBits`, `decodeFrameUpdate`, resource decoders,
`FRAME_SCHEMA_VERSION`, `BINARY_CELL_WORDS`, `BINARY_ROW_META_WORDS`, and the
wire types). Bit positions are listed in [`docs/bit-layout.json`](./bit-layout.json).

## The loop

```
producer                               FrameStateSource                Terminal / renderer
   │                                          │                              │
   │── FrameUpdate (seq N) ───────▶ onFrame() │                              │
   │                                          │── applyFrame() ──▶ state     │
   │                                          │           onRenderInvalidated ─▶ render()
   │◀── onResyncRequest() ─── (on seq gap) ───│                              │
   │── FrameUpdate (Full) ────────▶ onFrame() │  (recovery)                  │
```

1. Call `state.beginFrameStream()` once before attaching or reconnecting a transport.
2. Call `state.onFrame(update)` for each received `FrameUpdate`.
3. `FrameStateSource` validates the update atomically before mutating state, updates its viewport buffer, and notifies `onRenderInvalidated` listeners. Reads before the first `Full` frame return empty/default state.

## `FrameUpdate`

```text
interface FrameUpdate {
  schema_version?: number; // FRAME_SCHEMA_VERSION (1); absent = version 0, without identity
  session_id?: string; // logical PTY identity (required non-empty when schema_version === 1)
  stream_epoch?: string; // producer incarnation; scopes `sequence` (required non-empty when schema_version === 1)
  sequence: number; // monotonic within (session_id, stream_epoch)
  payload: FramePayload; // Full, Incremental, Scroll, or Binary
  cursor: FrameCursor;
  modes: number; // ModeBits bitfield (see below)
  hyperlinks: HyperlinkEntry[]; // delta entries for this frame
  scrollback_total?: number; // ring length (scrollbar extent); 0 if absent
  scrollback_revision?: number; // bumps when cached page offsets shift
  scrollback_origin?: number; // absolute identity of oldest retained row
  scrollback_epoch?: number; // bumps when reflow/reset invalidates absolute row space
  graphemes?: string[]; // per-frame cluster table, indexed by WireCell.grapheme_idx
  color_overrides?: ColorOverrides; // OSC 4/10/11/12 state (replace-whole-table)
  graphics?: GraphicsPlacement[]; // Kitty placements (replace-whole-list)
  title?: string; // OSC 0/2 title; absent = unchanged on Incremental, "" on Full
}
```

### Cursor appearance

`cursor` carries `x`, `y`, `visible`, `blinking`, and `shape` (`"Block" | "Bar" | "Underline"`).
Optional `follows_defaults` distinguishes host preferences from explicit VT requests:

- `true`: use the host's default cursor shape and blink preference.
- `false`: honor the reported shape and blink (including an explicitly steady cursor).
- absent: the shape and blink the frame reports win; a reported blink or the host blink option enables blinking.

### Full, Incremental, Scroll, and Binary payloads

`payload` is the single source of truth for redraw kind:

```text
type FramePayload =
  | { Full: FrameRow[] }
  | { Incremental: DirtyRow[] }
  | { Scroll: { base_sequence: number; offset: number; rows: DirtyRow[] } }
  | { Binary: BinaryFramePayload };
```

- **`Full`**: replaces the entire active viewport and establishes or recovers a stream. Every frame, a `Full` included, takes the next `sequence` number. Within an epoch a `Full` may jump forward over dropped frames, but a `Full` that is not newer than the frames received so far is ignored. Omitted sticky fields (`color_overrides`, `graphics`, `title`) reset to authoritative defaults. A `Full` with another size is painted at that size, but the terminal keeps its `cols` and `rows` and `onResize` does not fire. When the producer changes its size, the page calls `term.resize(cols, rows)`.
- **`Incremental`**: patches only the rows listed by `y` and must arrive strictly in order (`sequence === last + 1`). Requires an established `Full` baseline (incrementals before the first `Full` are ignored and trigger `onResyncRequest()`). Omitted sticky fields mean "unchanged".
- **`Scroll`**: moves retained rows `y + offset -> y` (`0 < offset < rows`) and replaces every newly exposed bottom row (plus any modified surviving rows). Requires an established same-epoch baseline matching `base_sequence === last_applied_sequence` with unchanged `modes` and `color_overrides` (otherwise rejected and triggers a resync). Sticky metadata has `Full` semantics.
- **`Binary`**: zero-copy flat `Uint32Array` view over a binary frame buffer with `kind` (`0 = Full`, `1 = Incremental`, `2 = Scroll`), `row_meta` (`BINARY_ROW_META_WORDS = 2` words per row: `[y | (cols << 16), wrapped | (semantic << 8)]`), and `cells` (`BINARY_CELL_WORDS = 7` words per cell: `[codepoint, packedFg, packedBg, packedUl, flags | (width << 16), hyperlinkId, graphemeIdx]`).

The widget takes this object, with `row_meta` and `cells` as `Uint32Array`s, not the encoded bytes. Packed colors are `Default` = 0, a palette color `0x01000000 | n`, and an RGB color `0x02RRGGBB`. In a `Full`, the row at position `i` has `y` equal to `i`.

### Stream identity, ordering, and gaps

`session_id` identifies the logical session; `stream_epoch` identifies one producer incarnation. Sequence numbers are scoped to `(session_id, stream_epoch)`.

Calling `beginFrameStream()` keeps existing text visible while holding incoming `Incremental` frames until the new subscription's first `Full` frame arrives. Decoded Kitty image bitmaps are released immediately on `beginFrameStream()` so image IDs from a retired producer cannot alias stale pixels; producers with live images must retransmit image data before the forced `Full`.

On an incremental sequence gap, `FrameStateSource` triggers `onResyncRequest()` (throttled) so the producer sends a fresh `Full` frame.

## `WireCell`, widths, and colors

```ts
interface WireCell {
  codepoint: number;
  fg: CellColor;
  bg: CellColor;
  flags: number; // u16 CellFlags; bits 8-10 pack underline style, bit 11 is overline
  width: number; // 0 = wide-character continuation spacer, 1 = narrow, 2 = wide lead cell
  hyperlink_id: number; // 0 = none; resolve via hyperlink table
  grapheme_idx: number; // 0 = single codepoint; >0 indexes graphemes[grapheme_idx] (slot 0 is reserved)
  ul?: CellColor; // SGR 58/59 underline color; absent or "Default" = use cell fg
}

type CellColor = "Default" | { Palette: number } | { Rgb: [number, number, number] };
```

The underline style is in bits 8-10: 1 single, 2 double, 3 curly, 4 dotted and 5
dashed. A style is drawn only together with the UNDERLINE flag (bit 2, value 4).
The continuation cell after a wide character (`width` 0) carries codepoint 0.

`FrameStateSource` resolves `WireCell` to flat RGB `TerminalCell` client-side while retaining sparse palette indices per row so both:

- incremental `color_overrides.palette` updates (OSC 4/104), and
- client theme swaps (`state.setTheme(foreground, background, ansi?)`)

rebake palette-indexed foreground, background, and underline colors in place without requiring a full frame resend.

## `modes` bitfield

Bit positions (`ModeBits`, exported from `@termsplit/terminal/frames` and pinned in [`docs/bit-layout.json`](./bit-layout.json)):

| Bit   | Name                        | Meaning                                                  |
| ----- | --------------------------- | -------------------------------------------------------- |
| 0     | `ALT_SCREEN`                | Alternate screen active                                  |
| 1     | `BRACKETED_PASTE`           | DECSET 2004                                              |
| 2     | `FOCUS_EVENTS`              | DECSET 1004                                              |
| 3     | `MOUSE_X10`                 | X10 mouse (press only)                                   |
| 4     | `MOUSE_VT200`               | Normal mouse (1000)                                      |
| 5     | `MOUSE_BTN_EVENT`           | Button-motion (1002)                                     |
| 6     | `MOUSE_ANY_EVENT`           | Any-motion (1003)                                        |
| 7     | `MOUSE_SGR`                 | SGR encoding (1006)                                      |
| 8     | `MOUSE_SGR_PIXEL`           | SGR-pixel encoding (1016)                                |
| 9     | `CURSOR_KEY_APP`            | DECCKM                                                   |
| 10    | `KEYPAD_APP`                | Application keypad                                       |
| 11–15 | `KITTY_KBD_1..5`            | Kitty keyboard protocol flags                            |
| 16    | `ORIGIN_MODE`               | DECOM                                                    |
| 17    | `AUTOWRAP`                  | DECAWM                                                   |
| 18    | `SYNC_OUTPUT`               | Mode 2026 (producer gates emission on it)                |
| 19    | `REVERSE_COLORS`            | DECSCNM (mode 5) — swaps Default fg/bg                   |
| 20    | `MOUSE_ALT_SCROLL_DISABLED` | DEC 1007 alternate-scroll disabled; absent means enabled |

## Hyperlinks (OSC 8) and pruning contract

`FrameUpdate.hyperlinks` is a delta carrying new or updated `{ id, uri }` pairs. On `Full` frames, the live hyperlink map is rebuilt from the frame's table.

To bound memory during long-running sessions, when the live hyperlink table exceeds 256 entries on an `Incremental` frame, `FrameStateSource` prunes entries not currently referenced by any cell in the active viewport. **Producer requirement:** if a hyperlink ID that scrolled off the active viewport is later reused on a new visible cell, the producer must re-include its `{ id, uri }` entry in `FrameUpdate.hyperlinks`.

## Scrollback (pull model)

History is pulled lazily via `state.onScrollbackRequest(offset, len)` (`offset = 0` is the oldest retained row). Four frame fields coordinate cache validity:

- `scrollback_total` — retained history line count.
- `scrollback_revision` — increments whenever cached page offsets shift (for example on eviction at ring capacity). A change alone invalidates cached pages only when `scrollback_origin` or `scrollback_epoch` is absent.
- `scrollback_origin` — absolute row identity of offset 0.
- `scrollback_epoch` — changes when reflow or reset invalidates the absolute row space. With `scrollback_origin` and `scrollback_epoch` both present, rows keep their text within an epoch.

Returned pages are validated against the latest frame's `(session_id, scrollback_origin, scrollback_epoch)` so an in-flight fetch never commits stale rows across eviction or resize. When a page lands, `onScrollbackPageLoaded(startOffset, endOffset)` fires so row-keyed caches (such as link detection) invalidate.

## Validation, rejections, and resource budgets

All untrusted frame and resource inputs are validated by `decodeFrameUpdate`, `decodeScrollbackPage`, `decodeImageTransmission`, and `decodeImageDropIds` against `FRAME_DECODE_LIMITS` and `TERMINAL_RESOURCE_LIMITS` before any state mutation occurs. Rejected frames increment `frameRejectionCount`, notify `onProtocolError`, and request a `Full` resync; LRU eviction of cached scrollback pages or Kitty images notifies `onResourceEviction`.

## Minimum producer checklist

- Emit `schema_version: FRAME_SCHEMA_VERSION` and monotonic `sequence`.
- Supply stable `session_id` and `stream_epoch` (new epoch per producer incarnation).
- Send `Full` first and on every resync; send `Incremental` in sequence order.
- Populate `cursor` and `modes` on every frame.
- Send `hyperlinks` entries whenever a new or previously off-screen ID appears on the viewport.
- Include authoritative `color_overrides`, `graphics`, and `title` on every `Full` frame.
- Answer `onScrollbackRequest` windows with matching `scrollbackOrigin`/`scrollbackEpoch`.
