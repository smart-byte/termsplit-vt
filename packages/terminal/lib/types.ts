/**
 * TypeScript type definitions for the VT WASM API.
 * The numeric contracts retain libghostty-vt compatibility.
 */

import type { ITerminalNotification, IUnknownSequence } from "./interfaces";

/**
 * Kitty keyboard protocol flags. From include/ghostty/vt/key/encoder.h
 */
export enum KittyKeyFlags {
  DISABLED = 0,
  DISAMBIGUATE = 1 << 0,
  REPORT_EVENTS = 1 << 1,
  REPORT_ALTERNATES = 1 << 2,
  REPORT_ALL = 1 << 3,
  REPORT_ASSOCIATED = 1 << 4,
  ALL = 0x1f,
}

/** Terminal settings that the key encoder reads. */
export enum KeyEncoderOption {
  CURSOR_KEY_APPLICATION = 0, // DEC mode 1
  KEYPAD_KEY_APPLICATION = 1, // DEC mode 66
  IGNORE_KEYPAD_WITH_NUMLOCK = 2, // DEC mode 1035
  ALT_ESC_PREFIX = 3, // DEC mode 1036
  MODIFY_OTHER_KEYS_STATE_2 = 4, // xterm modifyOtherKeys
  KITTY_KEYBOARD_FLAGS = 5,
  BACKARROW_KEY_MODE = 6, // DEC mode 67
  WIN32_INPUT = 7, // mode 9001, with VtTerminal.setWindowsPty()
}

/** Whether a key event is a press, a release or an auto-repeat. */
export enum KeyAction {
  RELEASE = 0,
  PRESS = 1,
  REPEAT = 2,
}

/**
 * Physical key codes matching Ghostty's internal Key enum.
 * These values are used by the engine's key encoder to produce correct escape sequences.
 * Reference: ghostty/src/input/key.zig
 */
export enum Key {
  UNIDENTIFIED = 0,

  GRAVE = 1,
  BACKSLASH = 2,
  BRACKET_LEFT = 3,
  BRACKET_RIGHT = 4,
  COMMA = 5,
  ZERO = 6,
  ONE = 7,
  TWO = 8,
  THREE = 9,
  FOUR = 10,
  FIVE = 11,
  SIX = 12,
  SEVEN = 13,
  EIGHT = 14,
  NINE = 15,
  EQUAL = 16,
  INTL_BACKSLASH = 17,
  INTL_RO = 18,
  INTL_YEN = 19,
  A = 20,
  B = 21,
  C = 22,
  D = 23,
  E = 24,
  F = 25,
  G = 26,
  H = 27,
  I = 28,
  J = 29,
  K = 30,
  L = 31,
  M = 32,
  N = 33,
  O = 34,
  P = 35,
  Q = 36,
  R = 37,
  S = 38,
  T = 39,
  U = 40,
  V = 41,
  W = 42,
  X = 43,
  Y = 44,
  Z = 45,
  MINUS = 46,
  PERIOD = 47,
  QUOTE = 48,
  SEMICOLON = 49,
  SLASH = 50,

  ALT_LEFT = 51,
  ALT_RIGHT = 52,
  BACKSPACE = 53,
  CAPS_LOCK = 54,
  CONTEXT_MENU = 55,
  CONTROL_LEFT = 56,
  CONTROL_RIGHT = 57,
  ENTER = 58,
  META_LEFT = 59,
  META_RIGHT = 60,
  SHIFT_LEFT = 61,
  SHIFT_RIGHT = 62,
  SPACE = 63,
  TAB = 64,
  CONVERT = 65,
  KANA_MODE = 66,
  NON_CONVERT = 67,

  DELETE = 68,
  END = 69,
  HELP = 70,
  HOME = 71,
  INSERT = 72,
  PAGE_DOWN = 73,
  PAGE_UP = 74,

  DOWN = 75,
  LEFT = 76,
  RIGHT = 77,
  UP = 78,

  NUM_LOCK = 79,
  KP_0 = 80,
  KP_1 = 81,
  KP_2 = 82,
  KP_3 = 83,
  KP_4 = 84,
  KP_5 = 85,
  KP_6 = 86,
  KP_7 = 87,
  KP_8 = 88,
  KP_9 = 89,
  KP_PLUS = 90,
  KP_BACKSPACE = 91,
  KP_CLEAR = 92,
  KP_CLEAR_ENTRY = 93,
  KP_COMMA = 94,
  KP_PERIOD = 95,
  KP_DIVIDE = 96,
  KP_ENTER = 97,
  KP_EQUAL = 98,
  KP_MEMORY_ADD = 99,
  KP_MEMORY_CLEAR = 100,
  KP_MEMORY_RECALL = 101,
  KP_MEMORY_STORE = 102,
  KP_MEMORY_SUBTRACT = 103,
  KP_MULTIPLY = 104,
  KP_PAREN_LEFT = 105,
  KP_PAREN_RIGHT = 106,
  KP_MINUS = 107,
  KP_SEPARATOR = 108,
  NUMPAD_UP = 109,
  NUMPAD_DOWN = 110,
  NUMPAD_RIGHT = 111,
  NUMPAD_LEFT = 112,
  NUMPAD_BEGIN = 113,
  NUMPAD_HOME = 114,
  NUMPAD_END = 115,
  NUMPAD_INSERT = 116,
  NUMPAD_DELETE = 117,
  NUMPAD_PAGE_UP = 118,
  NUMPAD_PAGE_DOWN = 119,

  ESCAPE = 120,
  F1 = 121,
  F2 = 122,
  F3 = 123,
  F4 = 124,
  F5 = 125,
  F6 = 126,
  F7 = 127,
  F8 = 128,
  F9 = 129,
  F10 = 130,
  F11 = 131,
  F12 = 132,
  F13 = 133,
  F14 = 134,
  F15 = 135,
  F16 = 136,
  F17 = 137,
  F18 = 138,
  F19 = 139,
  F20 = 140,
  F21 = 141,
  F22 = 142,
  F23 = 143,
  F24 = 144,
  F25 = 145,
  // NOTE: `FN = 146` must stay aligned with the libghostty key codes. These numeric
  // values are sent as raw 32-bit integers over the producer wire and into the WASM KeyEncoder;
  // a gap here silently mis-encodes every key >= 146. See key-enum-parity.test.ts.
  FN = 146,
  FN_LOCK = 147,
  PRINT_SCREEN = 148,
  SCROLL_LOCK = 149,
  PAUSE = 150,

  BROWSER_BACK = 151,
  BROWSER_FAVORITES = 152,
  BROWSER_FORWARD = 153,
  BROWSER_HOME = 154,
  BROWSER_REFRESH = 155,
  BROWSER_SEARCH = 156,
  BROWSER_STOP = 157,
  EJECT = 158,
  LAUNCH_APP_1 = 159,
  LAUNCH_APP_2 = 160,
  LAUNCH_MAIL = 161,
  MEDIA_PLAY_PAUSE = 162,
  MEDIA_SELECT = 163,
  MEDIA_STOP = 164,
  MEDIA_TRACK_NEXT = 165,
  MEDIA_TRACK_PREVIOUS = 166,
  POWER = 167,
  SLEEP = 168,
  AUDIO_VOLUME_DOWN = 169,
  AUDIO_VOLUME_MUTE = 170,
  AUDIO_VOLUME_UP = 171,
  WAKE_UP = 172,

  COPY = 173,
  CUT = 174,
  PASTE = 175,
}

/** Modifier bits of a key event. Combine them with `|`; `NONE` is zero. */
export enum Mods {
  NONE = 0,
  SHIFT = 1 << 0,
  CTRL = 1 << 1,
  ALT = 1 << 2,
  SUPER = 1 << 3, // Windows/Command key
  CAPSLOCK = 1 << 4,
  NUMLOCK = 1 << 5,
}

/** A key event for the key encoder, with the modifiers that it carries. */
export interface KeyEvent {
  /** Press, repeat or release. */
  action: KeyAction;
  /** Physical key. */
  key: Key;
  /** Modifiers held with the key. */
  mods: Mods;
  /** Modifiers the keyboard layout consumed to make `utf8`. */
  consumedMods?: Mods;
  /** True while an input method composition is in progress. */
  composing?: boolean;
  /** Text the key produces, in UTF-8. */
  utf8?: string;
  /** Codepoint of the key without Shift in the current layout; undefined for named keys. */
  unshiftedCodepoint?: number;
}

/**
 * Structured key event the {@link InputHandler} emits when it has no local
 * encoder (frame backend). The embedder forwards it to whatever encodes keys
 * where the engine runs. The integer fields are libghostty-compatible enum values — see
 * `key-enum-parity.test.ts`.
 */
export interface TerminalKeyInput {
  /** Press, repeat or release. */
  action: KeyAction;
  /** Physical key. */
  key: Key;
  /** Modifiers held with the key. */
  mods: Mods;
  /** Text the key produces, in UTF-8. */
  utf8?: string;
  /** Modifiers the layout consumed to produce `utf8` (Kitty alternate-key
   *  reporting). Set only for Shift when it actually altered the produced char. */
  consumedMods?: Mods;
  /** Current-layout unshifted Unicode codepoint for the key (Kitty CSI-u key
   *  number). Undefined for named keys (Enter, arrows, …); the physical `key`
   *  still carries the PC-101 identity for base-layout alternate reporting. */
  unshiftedCodepoint?: number;
}

/**
 * Dirty state from RenderState
 */
export enum DirtyState {
  NONE = 0,
  PARTIAL = 1,
  FULL = 2,
}

/**
 * Renderer-facing cursor state from the WASM facade.
 */
export interface RenderStateCursor {
  /** Column on the screen. */
  x: number;
  /** Row on the screen. */
  y: number;
  /** Column in the viewport; -1 when the cursor is not in the viewport. */
  viewportX: number;
  /** Row in the viewport. */
  viewportY: number;
  /** Whether the cursor is shown. */
  visible: boolean;
  /** Whether the cursor blinks. */
  blinking: boolean;
  /** True while the cursor color follows the theme, that is, no program set it. */
  followsDefaults?: boolean;
  /** Cursor shape. */
  style: "block" | "underline" | "bar";
}

/**
 * Colors from RenderState (12 bytes packed)
 */
export interface RenderStateColors {
  /** Default background color. */
  background: RGB;
  /** Default text color. */
  foreground: RGB;
  /** Cursor color; null when none is set. */
  cursor: RGB | null;
}

/**
 * Default colors of a terminal, which programs can replace. All values use 0xRRGGBB format
 * (`0x000000` is explicit black). Omitted or `undefined` entries stand for the built-in color.
 */
export interface VtTerminalColors {
  /** Default foreground color. */
  fgColor?: number;
  /** Default background color. */
  bgColor?: number;
  /** Cursor color. */
  cursorColor?: number;
  /** Colors 0 to 15 of the palette; `undefined` keeps the default of an entry. */
  palette?: (number | undefined)[];
}

/** Terminal configuration passed to `VtEngine.createTerminal`. */
export interface VtTerminalConfig extends VtTerminalColors {
  /** Lines of history to keep. Defaults to 10,000. */
  scrollbackLimit?: number;
  /**
   * Bytes of images (Kitty graphics) that each of the two screens keeps, at most 160,000,000; the
   * oldest go first. Defaults to 0: image commands are ignored. Terminals of a group keep no images.
   */
  imageStorageLimit?: number;
}

/** A question of the program for the clipboard (OSC 52). `code` and `end` belong to the answer. */
export interface VtClipboardRead {
  type: "clipboard-read";
  /** "c" for the clipboard, "p" for the primary selection, "s" for the selection. */
  selection: "c" | "p" | "s";
  /** The selection as the program wrote it. */
  code: number;
  /** How the program ended the question; the reply ends in the same way. */
  end: number;
}

/**
 * What the program told the terminal, as `VtTerminal.takeEvent()` returns it.
 *
 * - `notification`: a message for the user (OSC 9 and OSC 777, and with `kitty` OSC 99).
 * - `notification-close`: the program takes the notification with this id back (OSC 99).
 * - `unknown-sequence`: an OSC or APC sequence that the engine doesn't handle.
 * - `progress`: OSC 9;4. `state` is 0 ended, 1 running, 2 failed, 3 running without a known end or
 *   4 paused, and `value` a percentage. State 0 also comes with every reset (RIS).
 * - `directory`: the URI of the working directory (OSC 7).
 * - `clipboard-write`: a text for the clipboard (OSC 52).
 * - `clipboard-read`: a question for the clipboard. Answer with `VtTerminal.answerClipboard()`.
 */
export type VtTerminalEvent =
  | ({ type: "notification" } & ITerminalNotification)
  | { type: "notification-close"; id: string }
  | ({ type: "unknown-sequence" } & IUnknownSequence)
  | { type: "progress"; state: number; value: number | null }
  | { type: "directory"; uri: string }
  | { type: "clipboard-write"; selection: "c" | "p" | "s"; text: string }
  | VtClipboardRead;

/**
 * A decoded cell of the 24-byte packed-cell layout of the VT engine, plus optional
 * renderer metadata carried by non-WASM state sources.
 */
export interface TerminalCell {
  /** First codepoint of the cell's grapheme. */
  codepoint: number;
  /** Foreground color, red channel, 0 to 255. */
  fg_r: number;
  /** Foreground color, green channel, 0 to 255. */
  fg_g: number;
  /** Foreground color, blue channel, 0 to 255. */
  fg_b: number;
  /** Background color, red channel, 0 to 255. */
  bg_r: number;
  /** Background color, green channel, 0 to 255. */
  bg_g: number;
  /** Background color, blue channel, 0 to 255. */
  bg_b: number;
  /** True when the foreground is the terminal default, not an explicit SGR color. */
  fg_is_default?: boolean;
  /** True when the background is the terminal default, not an explicit SGR color. */
  bg_is_default?: boolean;
  /** Style bits. Bits 8 to 10 hold the underline style. */
  flags: number;
  /** Display width: 1 for a narrow cell, 2 for a wide one. */
  width: number;
  /** Hyperlink id of the OSC 8 link in the cell; 0 for none. */
  hyperlink_id: number;
  /** Number of codepoints after `codepoint` in the grapheme. */
  grapheme_len: number;
  /** Underline color, red channel. Read it only when `ul_colored` is true. */
  ul_r?: number;
  /** Underline color, green channel. Read it only when `ul_colored` is true. */
  ul_g?: number;
  /** Underline color, blue channel. Read it only when `ul_colored` is true. */
  ul_b?: number;
  /**
   * True when the cell has an explicit underline color. Without one the underline takes the
   * foreground at draw time, so the inverse and selection swaps reach the underline too.
   */
  ul_colored?: boolean;
}

/** A color with 8-bit channels. */
export interface RGB {
  /** Red channel, 0 to 255. */
  r: number;
  /** Green channel, 0 to 255. */
  g: number;
  /** Blue channel, 0 to 255. */
  b: number;
}

/**
 * A Kitty graphics placement: an image positioned on the cell grid.
 *
 * Mirrors the producer's wire shape (snake_case `image_id`) — the renderer
 * consumes it as-is, scaled to cell metrics (x = col*cellW, y = row*cellH,
 * w = cols*cellW, h = rows*cellH). `row` may be negative when the placement is
 * partially scrolled off the top of the viewport; the canvas clips naturally.
 * `z < 0` composites under text (after backgrounds), `z >= 0` over text.
 */
export interface GraphicsPlacement {
  /** Id of the transmitted image (see FrameStateSource.ingestImage). */
  image_id: number;
  /** Top cell row of the placement (may be negative). */
  row: number;
  /** Left cell column of the placement. */
  col: number;
  /** Width in cells. */
  cols: number;
  /** Height in cells. */
  rows: number;
  /** Z layer: < 0 draws under text, >= 0 over text; ascending within a layer. */
  z: number;
  /**
   * Source rectangle [x, y, w, h] in image pixels (kitty `x=,y=,w=,h=`),
   * clamped to the image by the producer; absent = draw the whole image.
   * w/h of 0 mean "to the image edge".
   */
  src?: [number, number, number, number];
  /**
   * Pixel offset [x, y] of the image's top-left inside the anchor cell
   * (kitty `X=,Y=`). DEVICE pixels — the same scale as the cell_pixel_size
   * the client reports to the producer; absent = no offset.
   */
  off?: [number, number];
}

/**
 * Cell style flags (bitfield, 16 bits on the wire)
 *
 * Bits 8-10 (UL_STYLE_B0..B2) are NOT independent flags: together they hold
 * the packed underline-style VALUE (see {@link UlStyle}). The plain UNDERLINE
 * bit is still set whenever the style is non-NONE, so code that only knows the
 * single bit keeps drawing a plain underline.
 */
export enum CellFlags {
  BOLD = 1 << 0,
  ITALIC = 1 << 1,
  UNDERLINE = 1 << 2,
  STRIKETHROUGH = 1 << 3,
  INVERSE = 1 << 4,
  INVISIBLE = 1 << 5,
  BLINK = 1 << 6,
  FAINT = 1 << 7,
  UL_STYLE_B0 = 1 << 8,
  UL_STYLE_B1 = 1 << 9,
  UL_STYLE_B2 = 1 << 10,
  OVERLINE = 1 << 11,
}

/** Bit offset of the packed underline-style value inside {@link CellFlags}. */
export const UL_STYLE_SHIFT = 8;

/** Mask of the packed underline-style value inside {@link CellFlags}. */
export const UL_STYLE_MASK = 0b111 << UL_STYLE_SHIFT;

/**
 * Underline style values carried in cell flags bits 8-10 (SGR 4:x).
 * The values are those of libghostty's `Underline` enum.
 * Decode with `(flags & UL_STYLE_MASK) >> UL_STYLE_SHIFT`.
 */
export enum UlStyle {
  NONE = 0,
  SINGLE = 1,
  DOUBLE = 2,
  CURLY = 3,
  DOTTED = 4,
  DASHED = 5,
}

/** Cursor position (0-based column `x` and row `y`) and whether it is shown. */
export interface Cursor {
  /** Column, 0-based. */
  x: number;
  /** Row, 0-based. */
  y: number;
  /** Whether the cursor is shown. */
  visible: boolean;
}

/** A cell position in buffer coordinates: `x` is the column and `y` the row, both 0-based. */
export interface IBufferCellPosition {
  /** Column, 0-based. */
  x: number;
  /** Row, 0-based, counted from the top of the scrollback. */
  y: number;
}

/**
 * A buffer range. Can span multiple lines for wrapped links.
 */
export interface IBufferRange {
  start: IBufferCellPosition;
  end: IBufferCellPosition; // Inclusive
}

/** A link found in the terminal output. `text` is what the user sees; `range` is where it is. */
export interface ILink {
  /** The URL or text of the link */
  text: string;

  /** Where the link is in the buffer. */
  range: IBufferRange;

  /**
   * The built-in provider that found the link. A blocked activation is reported
   * under this name; a link without it is reported as "custom".
   */
  provider?: "url" | "osc8";

  /**
   * Declares what activation can do. URI links are resolved again at click
   * time and pass through the terminal's scheme allowlist before activate is
   * called. Use `host` only for an embedder-owned action that does not navigate
   * to terminal-controlled URI content (for example, opening an already
   * resolved local path in an editor).
   *
   * URI providers must declare a `uri` target so the central activation policy
   * can protect them. Host actions must opt out explicitly.
   */
  activationTarget: ILinkActivationTarget;

  /**
   * Called when the link is activated. For a URI target, `resolvedUri` is the
   * current, policy-approved value returned by activationTarget.resolve().
   */
  activate(event: MouseEvent, resolvedUri?: string): void;

  /**
   * Optional host context menu. Return true when handled, false to let the
   * embedder show its ordinary menu. URI targets pass the same allowlist as
   * activation; right-click itself supplies intent, with no modifier required.
   */
  contextMenu?(event: MouseEvent, resolvedUri?: string): boolean | Promise<boolean>;

  /** Optional: called when mouse enters/leaves the link */
  hover?(isHovered: boolean): void;

  /** Releases what the link holds. */
  dispose?(): void;
}

/**
 * What activating a link does: open a URI (`uri`, resolved when the link is activated) or run an
 * embedder action (`host`).
 */
export type ILinkActivationTarget =
  | {
      kind: "uri";
      /** Resolve from current terminal state; stale detected text is unsafe. */
      resolve(): string | null;
    }
  | {
      /** Explicit, embedder-owned non-URI action. */
      kind: "host";
    };

/**
 * Provides link detection for a specific type of link
 * Examples: OSC 8 hyperlinks, URL regex detection
 */
export interface ILinkProvider {
  /**
   * Provide links for a given row
   * @param y Absolute row in buffer (0-based)
   * @param callback Called with detected links (or undefined if none)
   */
  provideLinks(
    y: number,
    callback: (links: ILink[] | undefined) => void,
    /**
     * Aborted when the row changes, a newer lookup supersedes this one, or the provider times out.
     */
    signal?: AbortSignal,
  ): void;

  /** Releases what the provider holds. */
  dispose?(): void;
}

/**
 * Simplified buffer line interface for link providers
 */
export interface IBufferLine {
  length: number;

  getCell(x: number): IBufferCell;

  translateToString(trimRight?: boolean, startColumn?: number, endColumn?: number): string;
}

/**
 * Simplified buffer cell interface for link providers
 */
export interface IBufferCell {
  getCodepoint(): number;

  /** Get the hyperlink ID (0 = no link) */
  getHyperlinkId(): number;

  /** Get the width of the character (1 or 2 for wide chars) */
  getWidth(): number;

  isBold(): boolean;
  isItalic(): boolean;
  isDim(): boolean;
}

/**
 * Simplified terminal buffer interface for link providers
 */
export interface IBuffer {
  /** Number of rows in the buffer (viewport + scrollback) */
  length: number;

  /** Get line at absolute buffer position */
  getLine(y: number): IBufferLine;
}

/**
 * Event system interface (xterm.js compatible)
 */
export type IEvent<T> = (listener: (data: T) => void) => IDisposable;

export interface IDisposable {
  dispose(): void;
}

export class EventEmitter<T> {
  private listeners: Array<(data: T) => void> = [];

  public readonly event: IEvent<T> = (listener: (data: T) => void): IDisposable => {
    this.listeners.push(listener);
    return {
      dispose: () => {
        const index = this.listeners.indexOf(listener);
        if (index !== -1) {
          this.listeners.splice(index, 1);
        }
      },
    };
  };

  public fire(data: T): void {
    for (const listener of this.listeners) {
      listener(data);
    }
  }

  public dispose(): void {
    this.listeners = [];
  }
}

/** Column where the character at column `x` begins. A wide one also has the cell after it. */
export function leadingColumn(line: TerminalCell[] | null | undefined, x: number): number {
  return line?.[x]?.width === 0 && line[x - 1]?.width === 2 ? x - 1 : x;
}
