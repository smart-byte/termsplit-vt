/**
 * Pure X10 + SGR(1006) + SGR-Pixels(1016) mouse-report byte encoder.
 *
 * No DOM access: callers (Terminal) resolve pixel->cell and the active mode bits, then
 * ask this module for the exact bytes to send to the PTY. Keeping the encoder pure
 * mirrors the client-side key encoder and keeps it unit testable without happy-dom.
 */

export enum MouseButton {
  Left = 0,
  Middle = 1,
  Right = 2,
  None = 3, // release in SGR, or bare-move with no button held
  WheelUp = 64,
  WheelDown = 65,
  WheelLeft = 66,
  WheelRight = 67,
}

export enum MouseEventKind {
  Press,
  Release,
  Drag, // button held + motion (button-event tracking, mode 1002)
  Move, // motion with no button (any-event tracking, mode 1003)
  Wheel,
}

interface MouseReportOptions {
  kind: MouseEventKind;
  button: MouseButton;
  /** 0-based cell column (encoder adds the protocol +1 offset). */
  col: number;
  /** 0-based cell row (encoder adds the protocol +1 offset). */
  row: number;
  mods: { shift: boolean; alt: boolean; ctrl: boolean };
  /** true => SGR(1006); false => legacy X10. */
  sgr: boolean;
  /**
   * SGR-Pixels (DECSET 1016): `col`/`row` carry terminal-space PIXEL
   * coordinates instead of cells, emitted verbatim (no +1 protocol offset).
   * Implies SGR framing. Mirrors ghostty mouse_encode's `.sgr_pixels` branch.
   */
  pixel?: boolean;
}

const MOTION_BIT = 32;
const SHIFT_BIT = 4;
const ALT_BIT = 8;
const CTRL_BIT = 16;

/** Low 2 bits of the button, with wheel and release special-cased. */
function baseButtonCode(kind: MouseEventKind, button: MouseButton, sgr: boolean): number {
  if (kind === MouseEventKind.Wheel) return button; // 64 / 65 already encode the wheel bit
  // Bare-move reports button 3 (no button held).
  if (kind === MouseEventKind.Move) return 3;
  // Legacy X10 collapses release to button 3; SGR(1006) keeps the real button
  // number and signals release via the lowercase 'm' final byte instead.
  if (kind === MouseEventKind.Release) return sgr ? button & 0b11 : 3;
  return button & 0b11;
}

/**
 * Encode a single mouse report. Returns null when the event cannot be encoded
 * in the requested mode (legacy coords past the 223-cell wire limit).
 */
export function encodeMouseReport(opts: MouseReportOptions): string | null {
  const { kind, button, col, row, mods, sgr, pixel } = opts;

  let b = baseButtonCode(kind, button, sgr || pixel === true);
  if (kind === MouseEventKind.Drag || kind === MouseEventKind.Move) b |= MOTION_BIT;
  if (mods.shift) b |= SHIFT_BIT;
  if (mods.alt) b |= ALT_BIT;
  if (mods.ctrl) b |= CTRL_BIT;

  // Pixel mode emits raw terminal-space pixels; cell modes add the 1-based
  // protocol offset.
  const cx = pixel ? col : col + 1;
  const cy = pixel ? row : row + 1;

  if (sgr || pixel) {
    const final = kind === MouseEventKind.Release ? "m" : "M";
    return `\x1b[<${b};${cx};${cy}${final}`;
  }

  // Legacy X10: button + 32, then col/row each + 32, single bytes.
  const bByte = b + 32;
  const cxByte = cx + 32;
  const cyByte = cy + 32;
  // 255 is the max single byte the wire carries; beyond it legacy can't report.
  if (bByte > 255 || cxByte > 255 || cyByte > 255) return null;
  return "\x1b[M" + String.fromCharCode(bByte, cxByte, cyByte);
}
