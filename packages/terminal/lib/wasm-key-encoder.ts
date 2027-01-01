/**
 * WasmKeyEncoder — the WASM-backed key-encode path.
 *
 * Wraps the VT {@link KeyEncoder} and turns a structured key event into the bytes to send to the
 * PTY. The WASM backend uses it. The frame backend never constructs one; it hands the same key
 * events to the producer to encode instead.
 *
 * Kept out of {@link InputHandler} so that a bundle for the frame backend does not import
 * the generated module. InputHandler imports this file type-only and builds an instance
 * via `VtEngine.createWasmKeyEncoder()`.
 */

import type { KeyEncoder } from "./vt-engine";
import { Key, KeyEncoderOption, Mods, type TerminalKeyInput } from "./types";

/** Options with which a program hears of Shift on every key. The Kitty flags begin at bit 8. */
const SHIFT_REPORTED =
  (1 << KeyEncoderOption.MODIFY_OTHER_KEYS_STATE_2) | (1 << KeyEncoderOption.WIN32_INPUT) | 0x1f00;

/**
 * Enter / Backspace / Escape keep their bare form (\r, DEL, ESC) under Shift —
 * matching xterm.js and the `shiftEnterMode="disabled"` contract. Every
 * other Shift+<special key> (Tab → CSI Z, Shift+Home/End/PageUp/…, function
 * keys) falls through to the encoder so the Shift bit lands in the CSI sequence.
 */
function flattensUnderShift(key: Key): boolean {
  return key === Key.ENTER || key === Key.BACKSPACE || key === Key.ESCAPE;
}

/** Encodes key events with a VtEngine key encoder, each the way the program wants it then. */
export class WasmKeyEncoder {
  private readonly decoder = new TextDecoder();

  /**
   * @param encoder - a key encoder (from `VtEngine.createKeyEncoder()`)
   * @param getOptions - how the program wants its keys, see `VtTerminal.getKeyOptions()`; asked for
   *   each key. Omit it for an encoder whose options do not change.
   */
  constructor(
    private readonly encoder: KeyEncoder,
    private readonly getOptions?: () => number,
  ) {}

  private syncOptions(): number {
    if (!this.getOptions) return 0;
    const options = this.getOptions();
    this.encoder.setOptions(options);
    return options;
  }

  /**
   * Encode a structured key event (including Kitty press/repeat/release and
   * alternate-key fields) into PTY bytes.
   * @returns the bytes to send (may be "" when the encoder emits nothing), or
   *   `null` if encoding threw (logged, not fatal).
   */
  encodeKeyInput(event: TerminalKeyInput): string | null {
    try {
      const options = this.syncOptions();
      const flattened =
        event.mods === Mods.SHIFT &&
        flattensUnderShift(event.key) &&
        (options & SHIFT_REPORTED) === 0;
      const encoded = this.encoder.encode({
        action: event.action,
        key: event.key,
        mods: flattened ? Mods.NONE : event.mods,
        utf8: event.utf8,
        unshiftedCodepoint: event.unshiftedCodepoint,
        consumedMods: event.consumedMods,
      });
      return this.decoder.decode(encoded);
    } catch (error) {
      console.warn("Failed to encode key:", event.key, error);
      return null;
    }
  }

  /** Releases the encoder. */
  dispose(): void {
    this.encoder.dispose();
  }
}
