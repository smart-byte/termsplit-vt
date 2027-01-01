import type { VtEngine } from "./vt-engine";
import type { IKeyEvent } from "./interfaces";
import { Key, KeyAction, KeyEncoderOption, Mods, type TerminalKeyInput } from "./types";
import type { WasmKeyEncoder } from "./wasm-key-encoder";

/** Kitty keyboard protocol "disambiguate escape codes" flag (0b1). */
const KITTY_FLAG_DISAMBIGUATE = 0b0001;

/**
 * Kitty keyboard protocol "report all keys as escape codes" flag, in the
 * Kitty keyboard flags space (0b1000). When the app negotiates this, the
 * producer path captures keys the terminal would otherwise pass through (bare
 * modifiers, plain printables) and reports them as key events. Mirrors
 * `KittyKeyFlags.REPORT_ALL` in types.ts and the producer's KITTY_KBD_4 bit.
 */
const KITTY_FLAG_REPORT_ALL = 0b1000;

/**
 * Kitty "report associated text" flag (0b10000). Only meaningful together with
 * report-all; it adds the produced text as a third CSI-u field. IME-composed
 * text has no key, so it is ONLY representable as a key-0 associated-text event
 * when this flag is active — otherwise composed text must stay plain bytes.
 */
const KITTY_FLAG_REPORT_ASSOCIATED = 0b10000;

/** Composed text by the piece that one key event carries: at most 4,096 bytes in UTF-8. */
const KEY_EVENT_TEXT = /[^]{1,1024}/gu;

/**
 * Physical `event.code` values for the eight bare modifier keys, mapped to their
 * USB HID {@link Key} enum values. Folded into the producer-path KEY_MAP lookup only when
 * the program wants every key — otherwise a bare modifier press produces nothing
 * (classified "ignore").
 */
const MODIFIER_KEY_MAP: Record<string, Key> = {
  ShiftLeft: Key.SHIFT_LEFT,
  ShiftRight: Key.SHIFT_RIGHT,
  ControlLeft: Key.CONTROL_LEFT,
  ControlRight: Key.CONTROL_RIGHT,
  AltLeft: Key.ALT_LEFT,
  AltRight: Key.ALT_RIGHT,
  MetaLeft: Key.META_LEFT,
  MetaRight: Key.META_RIGHT,
};

/** The keypad's keys while Num Lock is off, by `KeyboardEvent.key`. */
const NUMPAD_NAVIGATION: Record<string, Key> = {
  ArrowUp: Key.NUMPAD_UP,
  ArrowDown: Key.NUMPAD_DOWN,
  ArrowRight: Key.NUMPAD_RIGHT,
  ArrowLeft: Key.NUMPAD_LEFT,
  Clear: Key.NUMPAD_BEGIN,
  // Firefox has no name for the 5 without Num Lock.
  Unidentified: Key.NUMPAD_BEGIN,
  Home: Key.NUMPAD_HOME,
  End: Key.NUMPAD_END,
  Insert: Key.NUMPAD_INSERT,
  Delete: Key.NUMPAD_DELETE,
  PageUp: Key.NUMPAD_PAGE_UP,
  PageDown: Key.NUMPAD_PAGE_DOWN,
};

type KeyboardLayoutLookup = {
  get(code: string): string | undefined;
};

/**
 * Map KeyboardEvent.code values to USB HID Key enum values
 * Based on: https://developer.mozilla.org/en-US/docs/Web/API/KeyboardEvent/code
 */
const KEY_MAP: Record<string, Key> = {
  KeyA: Key.A,
  KeyB: Key.B,
  KeyC: Key.C,
  KeyD: Key.D,
  KeyE: Key.E,
  KeyF: Key.F,
  KeyG: Key.G,
  KeyH: Key.H,
  KeyI: Key.I,
  KeyJ: Key.J,
  KeyK: Key.K,
  KeyL: Key.L,
  KeyM: Key.M,
  KeyN: Key.N,
  KeyO: Key.O,
  KeyP: Key.P,
  KeyQ: Key.Q,
  KeyR: Key.R,
  KeyS: Key.S,
  KeyT: Key.T,
  KeyU: Key.U,
  KeyV: Key.V,
  KeyW: Key.W,
  KeyX: Key.X,
  KeyY: Key.Y,
  KeyZ: Key.Z,

  Digit1: Key.ONE,
  Digit2: Key.TWO,
  Digit3: Key.THREE,
  Digit4: Key.FOUR,
  Digit5: Key.FIVE,
  Digit6: Key.SIX,
  Digit7: Key.SEVEN,
  Digit8: Key.EIGHT,
  Digit9: Key.NINE,
  Digit0: Key.ZERO,

  Enter: Key.ENTER,
  Escape: Key.ESCAPE,
  Backspace: Key.BACKSPACE,
  Tab: Key.TAB,
  Space: Key.SPACE,

  Minus: Key.MINUS,
  Equal: Key.EQUAL,
  BracketLeft: Key.BRACKET_LEFT,
  BracketRight: Key.BRACKET_RIGHT,
  Backslash: Key.BACKSLASH,
  Semicolon: Key.SEMICOLON,
  Quote: Key.QUOTE,
  Backquote: Key.GRAVE,
  Comma: Key.COMMA,
  Period: Key.PERIOD,
  Slash: Key.SLASH,

  CapsLock: Key.CAPS_LOCK,
  F1: Key.F1,
  F2: Key.F2,
  F3: Key.F3,
  F4: Key.F4,
  F5: Key.F5,
  F6: Key.F6,
  F7: Key.F7,
  F8: Key.F8,
  F9: Key.F9,
  F10: Key.F10,
  F11: Key.F11,
  F12: Key.F12,

  PrintScreen: Key.PRINT_SCREEN,
  ScrollLock: Key.SCROLL_LOCK,
  Pause: Key.PAUSE,
  Insert: Key.INSERT,
  Home: Key.HOME,
  PageUp: Key.PAGE_UP,
  Delete: Key.DELETE,
  End: Key.END,
  PageDown: Key.PAGE_DOWN,

  ArrowRight: Key.RIGHT,
  ArrowLeft: Key.LEFT,
  ArrowDown: Key.DOWN,
  ArrowUp: Key.UP,

  NumLock: Key.NUM_LOCK,
  NumpadDivide: Key.KP_DIVIDE,
  NumpadMultiply: Key.KP_MULTIPLY,
  NumpadSubtract: Key.KP_MINUS,
  NumpadAdd: Key.KP_PLUS,
  NumpadEnter: Key.KP_ENTER,
  Numpad1: Key.KP_1,
  Numpad2: Key.KP_2,
  Numpad3: Key.KP_3,
  Numpad4: Key.KP_4,
  Numpad5: Key.KP_5,
  Numpad6: Key.KP_6,
  Numpad7: Key.KP_7,
  Numpad8: Key.KP_8,
  Numpad9: Key.KP_9,
  Numpad0: Key.KP_0,
  NumpadDecimal: Key.KP_PERIOD,

  IntlBackslash: Key.INTL_BACKSLASH,
  ContextMenu: Key.CONTEXT_MENU,

  F13: Key.F13,
  F14: Key.F14,
  F15: Key.F15,
  F16: Key.F16,
  F17: Key.F17,
  F18: Key.F18,
  F19: Key.F19,
  F20: Key.F20,
  F21: Key.F21,
  F22: Key.F22,
  F23: Key.F23,
  F24: Key.F24,
};

/**
 * Map physical `event.code` → the PC-101/US-base UNSHIFTED ASCII codepoint for
 * keys in {@link KEY_MAP} that have a textual base. This is only a fallback when
 * the browser's Keyboard Layout Map is unavailable and the produced key cannot
 * be unshifted locally (for example Shift+1 → "!"). Named keys (Enter, arrows,
 * F-keys, …) have NO entry — the producer handles a missing codepoint as `None`.
 */
const CODE_TO_PC101_CODEPOINT: Record<string, number> = {
  KeyA: 97,
  KeyB: 98,
  KeyC: 99,
  KeyD: 100,
  KeyE: 101,
  KeyF: 102,
  KeyG: 103,
  KeyH: 104,
  KeyI: 105,
  KeyJ: 106,
  KeyK: 107,
  KeyL: 108,
  KeyM: 109,
  KeyN: 110,
  KeyO: 111,
  KeyP: 112,
  KeyQ: 113,
  KeyR: 114,
  KeyS: 115,
  KeyT: 116,
  KeyU: 117,
  KeyV: 118,
  KeyW: 119,
  KeyX: 120,
  KeyY: 121,
  KeyZ: 122,

  Digit0: 48,
  Digit1: 49,
  Digit2: 50,
  Digit3: 51,
  Digit4: 52,
  Digit5: 53,
  Digit6: 54,
  Digit7: 55,
  Digit8: 56,
  Digit9: 57,

  Minus: 45, // -
  Equal: 61, // =
  BracketLeft: 91, // [
  BracketRight: 93, // ]
  Backslash: 92, // \
  Semicolon: 59, // ;
  Quote: 39, // '
  Backquote: 96, // `
  Comma: 44, // ,
  Period: 46, // .
  Slash: 47, // /
  // Space is intentionally absent: it has no distinct US base/shifted forms
  // (always 0x20). Under report-all it does reach the key path (Key.SPACE), but
  // the producer derives the codepoint from utf8 (" "), so no entry is needed.
};

/**
 * How long a pending input echo, or the memory of a refused key, stays armed. The browser
 * dispatches a keystroke's follow-up input event within the same event-loop turn (possibly
 * a later macrotask than the keydown), so this only needs to outlive one turn.
 * Expiring quickly keeps a keydown whose default action was prevented — which
 * never produces an input event — from swallowing a later, unrelated input
 * that happens to carry the same text.
 */
const INPUT_ECHO_TIMEOUT_MS = 200;

/** Input types that type or delete text. Paste, replacement and IME text are not among them. */
function isEditingInput(inputType: string): boolean {
  return (
    inputType === "insertText" ||
    inputType === "insertLineBreak" ||
    inputType === "insertParagraph" ||
    inputType === "insertTab" ||
    inputType.startsWith("delete")
  );
}

const PC101_SHIFTED_TEXT_BY_CODE: Record<string, string> = {
  Digit1: "!",
  Digit2: "@",
  Digit3: "#",
  Digit4: "$",
  Digit5: "%",
  Digit6: "^",
  Digit7: "&",
  Digit8: "*",
  Digit9: "(",
  Digit0: ")",
  Minus: "_",
  Equal: "+",
  BracketLeft: "{",
  BracketRight: "}",
  Backslash: "|",
  Semicolon: ":",
  Quote: '"',
  Backquote: "~",
  Comma: "<",
  Period: ">",
  Slash: "?",
};

/**
 * Turns keyboard, IME and paste input from the terminal's hidden textarea into terminal input.
 * The WASM backend encodes keys locally and reports them through `onData`; the frame backend
 * reports structured key events and literal text to the producer.
 */
export class InputHandler {
  /** WASM backend: present → keys are encoded locally. Frame backend: undefined
   *  → keys are emitted as structured events via `onKeyInput`. */
  private wasmEncoder?: WasmKeyEncoder;
  private container: HTMLElement;
  private onDataCallback: (data: string) => void;
  private onKeyCallback?: (keyEvent: IKeyEvent) => void;
  private customKeyEventHandler?: (event: KeyboardEvent) => boolean;
  private onPasteCallback?: (text: string) => void;
  /** Frame backend: emit a structured key event for the producer to encode. */
  private onKeyInput?: (ev: TerminalKeyInput) => void;
  /** Frame backend: emit literal text (printables / IME). When unset (WASM
   *  backend), literal text falls back to `onDataCallback`. */
  private onTextInput?: (text: string) => void;
  /** Frame backend: read the live Kitty keyboard flags from the latest frame so classifyKey knows when to
   *  capture report-all keys. Unset / returns 0 on the WASM backend. */
  private getKittyFlags?: () => number;
  private keydownListener: ((e: KeyboardEvent) => void) | null = null;
  private keyupListener: ((e: KeyboardEvent) => void) | null = null;
  private blurListener: ((e: Event) => void) | null = null;
  private windowBlurListener: ((e: Event) => void) | null = null;
  private keypressListener: ((e: KeyboardEvent) => void) | null = null;
  private beforeInputListener: EventListener | null = null;
  private inputListener: EventListener | null = null;
  private pasteListener: ((e: ClipboardEvent) => void) | null = null;
  private compositionStartListener: ((e: CompositionEvent) => void) | null = null;
  private compositionEndListener: ((e: CompositionEvent) => void) | null = null;
  private isComposing = false;
  /** The last key was a dead key that the browser is about to combine with the next one. */
  private afterDeadKey = false;
  /** Text already emitted by keydown/compositionend. WebKit can follow either
   * with an input event carrying the same text — dispatched in a LATER task,
   * not synchronously — so the marker survives until a matching input event
   * consumes it, the next keydown invalidates it, or it times out. */
  private pendingInputEcho: string | null = null;
  /** The custom key handler refused the last keydown, so the browser's default action (text or a
   * delete) may still reach the textarea. Shares the echo window and its timer. */
  private refusedKey = false;
  private pendingInputEchoTimer: ReturnType<typeof setTimeout> | null = null;
  /** Hidden-textarea content already sent to the PTY. Soft-keyboard text is
   * left in the textarea (not cleared per keystroke) so the OS can replace
   * already-typed text (predictive bar, autocorrect); handleInput diffs the
   * live value against this mirror and emits the minimal edit. Reset whenever
   * the PTY line state moves in a way the mirror cannot track (structured
   * keys, Enter, blur, reattach). */
  private sentInputValue = "";
  /** Whether the embedding terminal has an active selection. Gates the
   *  Ctrl+Shift+C copy request — without a selection the chord is encoded
   *  and delivered to the application instead. */
  private hasSelection?: () => boolean;
  private copySelection?: () => void;
  private onPasteImageCallback?: (file: File | null) => void;
  private isDisposed = false;
  /** Best-effort current-layout lookup. Chromium supports this API; tests
   *  and older browsers simply fall back to `event.key` + PC-101 punctuation. */
  private keyboardLayout?: KeyboardLayoutLookup;
  /** macOS, iOS or iPadOS. There the Option key writes characters of the layout, Ctrl+V belongs to
   *  the program and Cmd with a character stays with the browser. Elsewhere only AltGr composes. */
  private readonly apple: boolean;
  /** The keys for which we emitted a structured PRESS and still owe a RELEASE,
   *  by `event.code`. Gating keyup on membership keeps press/release symmetric
   *  regardless of how a keyup would reclassify (e.g. a customKeyEventHandler
   *  whose verdict changed between down and up). */
  private pressedKeys = new Map<string, Key>();

  /**
   * Two backends:
   * - WASM (web/tests): pass a `VtEngine`; keys are encoded locally and emitted via `onData`.
   * - Producer (embedder): pass `engine = null` plus `onKeyInput`/`onTextInput`; keys are
   *   emitted as structured events and literal text routed out for the producer to
   *   encode/write.
   *
   * @param engine - VtEngine instance (WASM backend) or `null` (frame backend)
   * @param getKeyOptions - WASM backend: how the program wants its keys, see
   *   `VtTerminal.getKeyOptions()`.
   * @param onKeyInput - Frame backend: structured key-event sink
   * @param onTextInput - Frame backend: literal-text sink (printables/IME)
   * @param getKittyFlags - Frame backend: live Kitty keyboard flags accessor
   *   used to gate report-all key capture.
   * @param hasSelection - Whether the embedder currently has an active
   *   selection. Ctrl+Shift+C copies only when it returns true; otherwise the
   *   chord is delivered to the application.
   * @param copySelection - Copies the terminal's selection. Called for Ctrl+Shift+C
   *   while `hasSelection` returns true.
   */
  constructor(
    engine: VtEngine | null,
    container: HTMLElement,
    onData: (data: string) => void,
    _onBell: () => void,
    onKey?: (keyEvent: IKeyEvent) => void,
    customKeyEventHandler?: (event: KeyboardEvent) => boolean,
    private readonly getKeyOptions?: () => number,
    onPaste?: (text: string) => void,
    onKeyInput?: (ev: TerminalKeyInput) => void,
    onTextInput?: (text: string) => void,
    getKittyFlags?: () => number,
    hasSelection?: () => boolean,
    onPasteImage?: (file: File | null) => void,
    copySelection?: () => void,
  ) {
    this.wasmEncoder = engine?.createWasmKeyEncoder(getKeyOptions);
    this.container = container;
    this.onDataCallback = onData;
    this.onKeyCallback = onKey;
    this.customKeyEventHandler = customKeyEventHandler;
    this.onPasteCallback = onPaste;
    this.onKeyInput = onKeyInput;
    this.onTextInput = onTextInput;
    this.getKittyFlags = getKittyFlags;
    this.hasSelection = hasSelection;
    this.copySelection = copySelection;
    this.onPasteImageCallback = onPasteImage;
    const navigator = container.ownerDocument?.defaultView?.navigator ?? globalThis.navigator;
    this.apple = /Mac OS X/.test(navigator?.userAgent ?? "");

    this.attach();
    this.primeKeyboardLayoutMap();
  }

  /** Emit literal text: frame backend via `onTextInput`, else `onData`. */
  private emitText(text: string): void {
    if (this.onTextInput) {
      this.onTextInput(text);
    } else {
      this.onDataCallback(text);
    }
  }

  /** Delivers a key event: encoded here on the WASM backend, else as it is via `onKeyInput`. */
  private sendKey(input: TerminalKeyInput): void {
    if (!this.wasmEncoder) {
      this.onKeyInput?.(input);
      return;
    }
    const encoded = this.wasmEncoder.encodeKeyInput(input);
    if (encoded) this.onDataCallback(encoded);
  }

  /**
   * Sends text that no key event stands for: composed, or inserted by a soft keyboard. Kitty's
   * report-all with report-associated takes it as a PRESS with key code 0 (Unidentified). There is no
   * physical key, so it has no RELEASE. Without both flags such an event would carry no text, so the
   * text goes out as it is.
   */
  private emitComposedText(text: string): void {
    if (!this.reportAssociatedActive()) {
      this.emitText(text);
      return;
    }
    for (const utf8 of text.match(KEY_EVENT_TEXT) ?? []) {
      this.sendKey({ action: KeyAction.PRESS, key: Key.UNIDENTIFIED, mods: Mods.NONE, utf8 });
    }
  }

  private attach(): void {
    this.keydownListener = this.handleKeyDown.bind(this);
    this.container.addEventListener("keydown", this.keydownListener);

    this.keyupListener = this.handleKeyUp.bind(this);
    this.container.addEventListener("keyup", this.keyupListener);

    this.blurListener = this.handleBlur.bind(this);
    this.container.addEventListener("blur", this.blurListener);

    this.beforeInputListener = (event) => this.handleBeforeInput(event as InputEvent);
    this.container.addEventListener("beforeinput", this.beforeInputListener);

    this.inputListener = (event) => this.handleInput(event as InputEvent);
    this.container.addEventListener("input", this.inputListener);

    const view = this.container.ownerDocument?.defaultView;
    if (view && typeof view.addEventListener === "function") {
      this.windowBlurListener = this.handleBlur.bind(this);
      view.addEventListener("blur", this.windowBlurListener);
    }

    this.pasteListener = this.handlePaste.bind(this);
    this.container.addEventListener("paste", this.pasteListener);

    this.compositionStartListener = this.handleCompositionStart.bind(this);
    this.container.addEventListener("compositionstart", this.compositionStartListener);

    this.compositionEndListener = this.handleCompositionEnd.bind(this);
    this.container.addEventListener("compositionend", this.compositionEndListener);
  }

  /** Asynchronously cache the browser's current keyboard layout, when exposed. */
  private primeKeyboardLayoutMap(): void {
    const keyboard = (
      globalThis.navigator as
        | (Navigator & {
            keyboard?: {
              getLayoutMap?: () => Promise<KeyboardLayoutLookup>;
            };
          })
        | undefined
    )?.keyboard;
    const getLayoutMap = keyboard?.getLayoutMap;
    if (!getLayoutMap) return;

    void getLayoutMap
      .call(keyboard)
      .then((layout) => {
        if (!this.isDisposed) {
          this.keyboardLayout = layout;
        }
      })
      .catch(() => {
        // Optional API; falling back to KeyboardEvent.key is fine.
      });
  }

  private mapKey(event: KeyboardEvent): Key | null {
    const navigation = event.code.startsWith("Numpad") ? NUMPAD_NAVIGATION[event.key] : undefined;
    return navigation ?? KEY_MAP[event.code] ?? null;
  }

  private extractModifiers(event: KeyboardEvent): Mods {
    let mods = Mods.NONE;

    if (event.shiftKey) mods |= Mods.SHIFT;
    if (event.ctrlKey) mods |= Mods.CTRL;
    if (event.altKey) mods |= Mods.ALT;
    if (event.metaKey) mods |= Mods.SUPER;

    // CapsLock and NumLock are not in `KeyboardEvent` modifiers. They would need to be
    // tracked separately to set the CAPSLOCK or NUMLOCK flags.

    return mods;
  }

  /**
   * Frame backend: Shift+Enter, Shift+Backspace and Shift+Escape go out without Shift, as in
   * xterm.js, until the app opts into disambiguated or report-all Kitty input. The WASM encoder
   * decides this itself, because it also knows about modifyOtherKeys.
   */
  private effectiveKeyModifiers(key: Key | null, event: KeyboardEvent): Mods {
    const mods = this.extractModifiers(event);
    if (this.wasmEncoder) return mods;
    const flags = this.getKittyFlags?.() ?? 0;
    const enhanced = (flags & (KITTY_FLAG_DISAMBIGUATE | KITTY_FLAG_REPORT_ALL)) !== 0;
    if (
      !enhanced &&
      mods === Mods.SHIFT &&
      (key === Key.ENTER || key === Key.BACKSPACE || key === Key.ESCAPE)
    ) {
      return Mods.NONE;
    }
    return mods;
  }

  /**
   * Whether the app has negotiated Kitty "report all keys as escape codes"
   * (REPORT_ALL, 0b1000) per the latest producer frame.
   *
   * ACCEPTED RACE: this reads the flags from the most recent frame. A key
   * pressed in the window between the app enabling report-all and that frame
   * arriving (or disabling it and the frame clearing it) may be classified
   * against the previous state. The producer encode is authoritative for whatever
   * event type it receives, so a brief mismatch only changes whether a key is
   * sent as text vs. a structured key event — never corrupts output.
   */
  private reportAllActive(): boolean {
    return ((this.getKittyFlags?.() ?? 0) & KITTY_FLAG_REPORT_ALL) !== 0;
  }

  /** Whether the program wants every key as an escape code: with Kitty report-all, or as records
   *  for a Windows console. */
  private wantsEveryKey(): boolean {
    return (
      this.reportAllActive() ||
      ((this.getKeyOptions?.() ?? 0) & (1 << KeyEncoderOption.WIN32_INPUT)) !== 0
    );
  }

  /** True only when BOTH report-all and report-associated are active — the one
   *  configuration where IME-composed text can be sent as a key-0 event. */
  private reportAssociatedActive(): boolean {
    const flags = this.getKittyFlags?.() ?? 0;
    return (flags & KITTY_FLAG_REPORT_ALL) !== 0 && (flags & KITTY_FLAG_REPORT_ASSOCIATED) !== 0;
  }

  /** Ctrl and Cmd make a chord of a dead key. Ctrl with Alt is AltGr, which some layouts need for it. */
  private isDeadKey(event: KeyboardEvent): boolean {
    return event.key === "Dead" && !event.metaKey && (!event.ctrlKey || event.altKey);
  }

  private isPrintableCharacter(event: KeyboardEvent): boolean {
    // Ctrl/Meta means not a simple printable, except Alt/AltGr composition
    // where the OS/browser has already produced a different printable char.
    if (event.ctrlKey && !event.altKey) return false;
    if (event.metaKey) return false;
    if (event.altKey) return this.isAltComposedPrintable(event);

    return this.printableKeyText(event) !== undefined;
  }

  /**
   * macOS Option can either mean "Meta" (Alt+A -> ESC+a-style terminal input) or
   * text composition (German Option+5 -> "["). When the browser has produced a
   * printable character that differs from the normal physical-key text, preserve
   * it as text instead of reporting an Alt-modified key.
   */
  private isAltComposedPrintable(event: KeyboardEvent): boolean {
    if (!event.altKey || event.metaKey) return false;
    // Windows can report AltGr as Ctrl with Alt.
    if (!this.apple && !event.ctrlKey && !event.getModifierState("AltGraph")) return false;
    const produced = this.printableKeyText(event);
    if (produced === undefined) return false;
    const regular = this.regularPrintableText(event);
    return regular === undefined || produced !== regular;
  }

  private regularPrintableText(event: KeyboardEvent): string | undefined {
    const layoutText = this.keyboardLayout?.get(event.code);
    let base: string | undefined;
    if (layoutText) {
      const chars = Array.from(layoutText);
      const cp = chars.length === 1 ? chars[0].codePointAt(0) : undefined;
      if (cp !== undefined && !this.isControlCodepoint(cp)) base = layoutText;
    }

    const pc101Cp = CODE_TO_PC101_CODEPOINT[event.code];
    if (base === undefined && pc101Cp !== undefined && !this.isControlCodepoint(pc101Cp)) {
      base = String.fromCodePoint(pc101Cp);
    }
    if (base === undefined || !event.shiftKey) return base;

    const shifted = PC101_SHIFTED_TEXT_BY_CODE[event.code];
    if (shifted !== undefined) return shifted;

    const upper = base.toLocaleUpperCase();
    return upper !== base ? upper : base;
  }

  /**
   * Compute the Kitty alternate-key fields for a physical key press.
   *
   *  - `unshiftedCodepoint`: current-layout unshifted codepoint for the key
   *    (undefined for named keys — the producer treats that as `None`). The
   *    physical `key` enum still carries the PC-101 key identity so the encoder can
   *    add the base-layout alternate when it differs from this codepoint.
   *  - `consumedMods`: the Shift bit ONLY when Shift actually altered the
   *    produced character (e.g. 'a' → 'A', '1' → '!'). For Ctrl-without-shift,
   *    named keys, or Shift that did not change the char (e.g. Shift+Tab), it is
   *    `undefined`. We compare the produced single char against the current-layout
   *    unshifted key.
   */
  private computeAlternateFields(event: KeyboardEvent): {
    unshiftedCodepoint?: number;
    consumedMods?: Mods;
  } {
    const unshiftedCodepoint = this.computeUnshiftedCodepoint(event);
    let consumedMods: Mods | undefined;
    const produced = this.printableKeyText(event);
    if (
      event.shiftKey &&
      produced !== undefined &&
      unshiftedCodepoint !== undefined &&
      produced !== String.fromCodePoint(unshiftedCodepoint)
    ) {
      consumedMods = Mods.SHIFT;
    }
    return { unshiftedCodepoint, consumedMods };
  }

  private isControlCodepoint(cp: number): boolean {
    return cp < 0x20 || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f);
  }

  /** The text produced by a key event, when it is a single printable scalar. */
  private printableKeyText(event: KeyboardEvent): string | undefined {
    const chars = Array.from(event.key);
    if (chars.length !== 1) return undefined;
    const cp = chars[0].codePointAt(0);
    if (cp === undefined || this.isControlCodepoint(cp)) return undefined;
    return event.key;
  }

  /** Current-layout unshifted codepoint for a textual physical key. */
  private computeUnshiftedCodepoint(event: KeyboardEvent): number | undefined {
    const layoutText = this.keyboardLayout?.get(event.code);
    if (layoutText) {
      const chars = Array.from(layoutText);
      const cp = chars.length === 1 ? chars[0].codePointAt(0) : undefined;
      if (cp !== undefined && !this.isControlCodepoint(cp)) return cp;
    }

    const produced = this.printableKeyText(event);
    if (!produced) return undefined;

    // Also without Shift: Caps Lock makes capital letters, too.
    const lowered = produced.toLocaleLowerCase();
    const loweredChars = Array.from(lowered);
    const loweredCp = loweredChars.length === 1 ? loweredChars[0].codePointAt(0) : undefined;
    if (loweredCp !== undefined && !this.isControlCodepoint(loweredCp) && lowered !== produced) {
      return loweredCp;
    }

    if (!event.shiftKey) return produced.codePointAt(0);
    return CODE_TO_PC101_CODEPOINT[event.code] ?? produced.codePointAt(0);
  }

  /**
   * Classify a key event into the routing decision that `handleKeyDown` acts on.
   *
   * Pure decision — no side effects, no preventDefault, no emit. It captures the
   * branches `handleKeyDown` resolves AFTER the `onKey` callback fires:
   *
   *  - "refused": customKeyEventHandler returned false. The key is left to the browser
   *    and `handleKeyDown` remembers it so the browser's text insertion is dropped too.
   *  - "passthrough": composition, Ctrl+V (Ctrl+V is the program's on macOS, iOS and
   *    iPadOS), Cmd+V, Cmd+C, Shift+Insert, a dead key and the letter after it, and
   *    on macOS a Cmd chord with a character unless Kitty flags are on — cases the
   *    terminal must not touch (no preventDefault, no send).
   *    Shortcuts match by `keyCode` (Ctrl+V = 86, Cmd+C = 67), so a Dvorak
   *    layout keeps the letters it types.
   *  - "copy": Ctrl+Shift+C or Ctrl+Insert while a selection exists.
   *  - "text": a plain printable (`isPrintableCharacter`) → emit `event.key`.
   *  - "key": numpad keys and every other non-printable / modified key →
   *    structured key event. Carries the computed `key`, `mods`, produced `utf8`,
   *    and current-layout unshifted codepoint when available.
   *  - "ignore": unmapped key (mapKey null) or any other no-op.
   */
  private classifyKey(event: KeyboardEvent): {
    kind: "key" | "text" | "copy" | "passthrough" | "refused" | "ignore";
    key?: Key;
    mods?: Mods;
    utf8?: string;
    unshiftedCodepoint?: number;
    consumedMods?: Mods;
  } {
    // Composition: some browsers send keyCode 229 for all keys mid-composition.
    if (this.isComposing || event.isComposing || event.keyCode === 229) {
      return { kind: "passthrough" };
    }

    // Custom key event handler — xterm.js-compatible contract:
    //   return true  → the terminal should process this key (encode + send to
    //                  the PTY, with preventDefault).
    //   return false → the terminal must NOT touch this key. We return without
    //                  preventDefault / stopPropagation / send so the event
    //                  bubbles untouched and app + OS shortcuts (Cmd+K, Cmd+Q,
    //                  …) still fire.
    if (this.customKeyEventHandler && !this.customKeyEventHandler(event)) {
      return { kind: "refused" };
    }

    // Allow Ctrl+V (not on Apple's systems, where the program gets it) and Cmd+V to trigger the
    // paste event (don't preventDefault).
    if (event.keyCode === 86 && (event.metaKey || (event.ctrlKey && !this.apple))) {
      return { kind: "passthrough" };
    }

    // Cmd+C (macOS) always defers to copy. Ctrl+Shift+C (Linux/Windows
    // terminal convention) copies only while a selection exists — without one
    // the chord is encoded and delivered to the application (Kitty-protocol
    // TUIs bind it). Bare Ctrl+C still sends interrupt (0x03).
    if (event.keyCode === 67) {
      if (event.metaKey) return { kind: "passthrough" };
      if (event.ctrlKey && event.shiftKey && this.hasSelection?.()) {
        return { kind: "copy" };
      }
    }

    // On macOS a Cmd chord with a character is a browser shortcut (Cmd+R reloads, Cmd+L focuses the
    // address bar) unless the program asks for Kitty keys.
    if (
      this.apple &&
      event.metaKey &&
      this.printableKeyText(event) !== undefined &&
      (this.getKittyFlags?.() ?? 0) === 0
    ) {
      return { kind: "passthrough" };
    }

    // Browsers on Linux and Windows paste with Shift+Insert. They copy with Ctrl+Insert, but only
    // what the page itself has selected.
    if (event.key === "Insert") {
      if (event.shiftKey) return { kind: "passthrough" };
      if (event.ctrlKey && this.hasSelection?.()) return { kind: "copy" };
    }

    // The browser combines the two and delivers the text through `input`. The second keydown does
    // not tell it: Chromium on Windows names the plain letter there.
    if (this.isDeadKey(event) || (this.afterDeadKey && this.isPrintableCharacter(event))) {
      return { kind: "passthrough" };
    }

    const key = this.mapKey(event);
    const mods = this.effectiveKeyModifiers(key, event);

    // Bare modifier keys (Shift/Control/Alt/Meta, left & right). A program that wants every key gets
    // them as their own key events; otherwise they produce nothing.
    // They are NOT in KEY_MAP, so this branch is the only place they become a "key". utf8 stays
    // undefined — a bare modifier has no associated text. The keyup RELEASE is driven by
    // pressedKeys membership (handleKeyUp), so press/release stays symmetric even if the program
    // stops wanting every key before the release.
    const modifierKey = MODIFIER_KEY_MAP[event.code];
    if (modifierKey !== undefined) {
      if (this.wantsEveryKey()) {
        return { kind: "key", key: modifierKey, mods };
      }
      return { kind: "ignore" };
    }

    // Numpad printable keys are mode-sensitive (DECKPAM), so they must not take
    // the literal text fast path below. Keep utf8 ("1", "+", …) so normal keypad
    // mode still emits the printable character, while the producer encoder can
    // switch to application-keypad sequences when mode 66 is active.
    if (key !== null && event.code.startsWith("Numpad")) {
      const utf8 = this.printableKeyText(event);
      // Numpad codes are not in CODE_TO_PC101_CODEPOINT, so unshiftedCodepoint is
      // undefined and the producer derives the base from utf8 ("1", "+", …). Shift
      // does not produce alternate chars on the numpad path → no consumedMods.
      return {
        kind: "key",
        key,
        mods,
        utf8,
        unshiftedCodepoint: undefined,
        consumedMods: undefined,
      };
    }

    // Printable characters without special modifiers. Normally these take the
    // literal text path (send event.key). When the program wants EVERY key as
    // an escape code, reclassify a plain printable as
    // a key event carrying the produced char as utf8 plus the alternate-key
    // fields (current-layout unshifted codepoint + consumed Shift). Falls back to
    // text if the physical key has no Key mapping (can't form a key event without
    // one).
    if (this.isPrintableCharacter(event)) {
      if (this.isAltComposedPrintable(event)) {
        // Even when the program wants every key, this is text composition rather than an
        // Alt/Meta command. Sending it as a structured Alt key makes raw-mode
        // apps treat "["/"]"/"@" as shortcuts or escape sequences.
        return { kind: "text" };
      }
      if (this.wantsEveryKey() && key !== null) {
        const utf8 = this.printableKeyText(event);
        const { unshiftedCodepoint, consumedMods } = this.computeAlternateFields(event);
        return { kind: "key", key, mods, utf8, unshiftedCodepoint, consumedMods };
      }
      return { kind: "text" };
    }

    if (key === null) {
      return { kind: "ignore" };
    }

    // Every other non-printable / modified key. Send the real produced text so
    // the producer can report associated text / shifted alternates; undefined for
    // named keys (Enter, …). The explicit unshiftedCodepoint below keeps the
    // producer's CSI-u key number on the current-layout unshifted key — without it
    // the producer may derive a shifted codepoint from this utf8.
    const utf8 = this.printableKeyText(event);
    const { unshiftedCodepoint, consumedMods } = this.computeAlternateFields(event);
    return { kind: "key", key, mods, utf8, unshiftedCodepoint, consumedMods };
  }

  private handleKeyDown(event: KeyboardEvent): void {
    if (this.isDisposed) return;

    // Some browsers send keyCode 229 for all keys during composition.
    if (this.isComposing || event.isComposing || event.keyCode === 229) {
      // The text of this key is not the text of the refused key before it.
      this.refusedKey = false;
      return;
    }

    if (this.onKeyCallback) {
      this.onKeyCallback({ key: event.key, domEvent: event });
    }

    // Any new keydown ends the previous keystroke's echo window: its input
    // event, if one was coming, was dispatched before this event arrived.
    this.clearPendingInputEcho();

    const decision = this.classifyKey(event);
    // Shift may come between a dead key and its letter.
    if (MODIFIER_KEY_MAP[event.code] === undefined) this.afterDeadKey = this.isDeadKey(event);
    if (decision.kind === "text") {
      event.preventDefault();
      // Keydown-driven emission bypasses the textarea, so drop buffered
      // soft-keyboard text — the mirror cannot span a mixed sequence. If the
      // preventDefault above is ignored (iOS IME quirk), the insertion lands
      // in the emptied textarea and handleInput consumes it as the echo.
      this.resetInputBuffer(this.container);
      this.emitText(event.key);
      this.suppressInputEcho(event.key);
    } else if (decision.kind === "copy") {
      this.requestCopy(event);
    } else if (decision.kind === "refused") {
      this.refuseKey();
    } else if (decision.kind === "key") {
      event.preventDefault();
      event.stopPropagation();
      this.resetInputBuffer(this.container);
      this.pressedKeys.set(event.code, decision.key!);
      this.sendKey({
        action: event.repeat ? KeyAction.REPEAT : KeyAction.PRESS,
        key: decision.key!,
        mods: decision.mods!,
        utf8: decision.utf8,
        unshiftedCodepoint: decision.unshiftedCodepoint,
        consumedMods: decision.consumedMods,
      });
    }
  }

  /**
   * Handle keyup event.
   *
   * Emits a RELEASE for keys that classify as "key" so apps using Kitty's
   * "report all event types" flag observe releases. Without that flag the
   * RELEASE encodes to nothing, so this is safe to emit always.
   * Text / passthrough / ignore produce no keyup event: a plain printable that
   * went out as text has no key event to release.
   *
   * Release symmetry is driven SOLELY by `pressedKeys` membership, never by a
   * fresh classifyKey verdict. So any key we sent a PRESS for — including the
   * captures of `wantsEveryKey` (plain printables, bare modifiers) — always
   * releases, even if the program changed its mind between the down and the up.
   */
  private handleKeyUp(event: KeyboardEvent): void {
    if (this.isDisposed) return;

    if (this.isComposing || event.isComposing || event.keyCode === 229) {
      return;
    }

    // Only release keys we actually sent a PRESS for. Gating on `pressedKeys`
    // (not a fresh classifyKey verdict) guarantees press/release symmetry: a key
    // that bubbled untouched on keydown never emits a stray RELEASE, and a key we
    // pressed always releases even if classifyKey would now rule it passthrough.
    const code = event.code;
    const key = this.pressedKeys.get(code);
    if (key === undefined) return;
    this.pressedKeys.delete(code);
    const mods = this.effectiveKeyModifiers(key, event);
    // A bare modifier carries no associated text or textual codepoint, so its
    // alternate fields stay undefined; for every other key recompute the same
    // fields the PRESS sent (real produced text + current-layout unshifted key +
    // consumed Shift) so the producer's CSI-u key number / alternate stays correct
    // on release too.
    const isBareModifier = MODIFIER_KEY_MAP[code] !== undefined;
    const utf8 = !isBareModifier ? this.printableKeyText(event) : undefined;
    const { unshiftedCodepoint, consumedMods } = isBareModifier
      ? { unshiftedCodepoint: undefined, consumedMods: undefined }
      : this.computeAlternateFields(event);
    // A program that wants every key gets the keyup alone. Otherwise, still emit the RELEASE (for
    // report-events) but let the keyup bubble so app/OS keyup listeners aren't hidden — the producer
    // already has the event it needs.
    if (this.wantsEveryKey()) {
      event.preventDefault();
      event.stopPropagation();
    }
    this.sendKey({
      action: KeyAction.RELEASE,
      key,
      mods,
      utf8,
      unshiftedCodepoint,
      consumedMods,
    });
  }

  /**
   * Emit a RELEASE for every still-pressed key, then clear the tracking set.
   * Releases are suppressed during IME composition (handleKeyUp bails on
   * `isComposing`), which would otherwise leave a key perpetually "held" for
   * report-events/report-all consumers. Best-effort: the original modifiers/text
   * aren't known here, so each release carries the bare key with no mods.
   */
  private releaseAllPressed(): void {
    for (const key of this.pressedKeys.values()) {
      this.sendKey({ action: KeyAction.RELEASE, key, mods: Mods.NONE, utf8: undefined });
    }
    this.pressedKeys.clear();
  }

  private handleBlur(_event: Event): void {
    if (this.isDisposed) return;
    this.releaseAllPressed();
    this.afterDeadKey = false;
    // Focus left the terminal (or the window): the OS keyboard's replacement
    // context is gone, so drop the buffered soft-keyboard text and any echo.
    this.clearPendingInputEcho();
    this.resetInputBuffer(this.container);
  }

  /**
   * Mobile software keyboards do not consistently produce useful keydown
   * events. Handle editing actions at beforeinput time so Backspace, Delete,
   * Enter and Tab still travel through the terminal's key pipeline even when
   * the hidden textarea is empty and therefore cannot emit a useful input
   * value.
   */
  private handleBeforeInput(event: InputEvent): void {
    if (this.isDisposed || event.defaultPrevented || this.isComposing || event.isComposing) return;

    if (this.refusedKey && isEditingInput(event.inputType)) {
      event.preventDefault();
      return;
    }

    switch (event.inputType) {
      case "deleteContentBackward":
      case "deleteWordBackward":
      case "deleteSoftLineBackward":
      case "deleteHardLineBackward":
      case "deleteContentForward":
      case "deleteWordForward":
      case "deleteSoftLineForward":
      case "deleteHardLineForward":
        // With buffered text present, let the browser apply the delete to the
        // textarea; handleInput diffs the result against the mirror and emits
        // the exact erase. Only an empty textarea (nothing to diff against)
        // needs the gesture translated into its conventional key/chord.
        if (this.inputTargetValue(event.target)) return;
        event.preventDefault();
        this.emitDeleteGesture(event.inputType);
        break;
      case "insertLineBreak":
      case "insertParagraph":
        event.preventDefault();
        this.emitEditingKey(Key.ENTER);
        this.resetInputBuffer(event.target);
        break;
      case "insertTab":
        event.preventDefault();
        this.emitEditingKey(Key.TAB);
        this.resetInputBuffer(event.target);
        break;
      default:
        // insertText / insertCompositionText / replacement text must reach the
        // textarea so WebKit can finish IME/autocorrect processing; handleInput
        // diffs the committed value against the sent mirror.
        break;
    }
  }

  /** Soft-keyboard delete gestures on an EMPTY textarea, mapped to the
   * conventional terminal chords and routed through the key pipeline so the
   * encoder / Kitty protocol produce proper encodings (a word/line kill
   * must not degrade to a single-character delete). */
  private emitDeleteGesture(inputType: string): void {
    switch (inputType) {
      case "deleteContentBackward":
        this.emitEditingKey(Key.BACKSPACE);
        break;
      case "deleteWordBackward":
        this.emitEditingKey(Key.W, Mods.CTRL, "w");
        break;
      case "deleteSoftLineBackward":
      case "deleteHardLineBackward":
        this.emitEditingKey(Key.U, Mods.CTRL, "u");
        break;
      case "deleteContentForward":
        this.emitEditingKey(Key.DELETE);
        break;
      case "deleteWordForward":
        this.emitEditingKey(Key.D, Mods.ALT, "d");
        break;
      case "deleteSoftLineForward":
      case "deleteHardLineForward":
        this.emitEditingKey(Key.K, Mods.CTRL, "k");
        break;
    }
  }

  /** Forward committed text from the hidden textarea by diffing its value
   * against the sent mirror: erase (backspaces) back to the common prefix,
   * then type the new tail. A plain soft keystroke appends (diff = that char);
   * a predictive-bar or autocorrect commit replaces only the changed span
   * instead of re-sending the whole word. Physical keyboard text is still
   * handled by keydown; its follow-up input echo resolves to a zero/matching
   * diff here and is recorded without re-emitting. */
  private handleInput(event: InputEvent): void {
    if (this.isDisposed || this.isComposing || event.isComposing) return;

    // Some browsers ignore preventDefault on beforeinput. The refused key's text is dropped here.
    if (this.refusedKey && isEditingInput(event.inputType)) {
      this.resetInputBuffer(event.target);
      return;
    }

    if (
      event.inputType === "insertLineBreak" ||
      event.inputType === "insertParagraph" ||
      event.inputType === "insertTab"
    ) {
      // handleBeforeInput already emitted the key; if the value changed anyway
      // (preventDefault ignored) a newline/tab is now buffered — drop it.
      this.resetInputBuffer(event.target);
      return;
    }

    const value = this.inputTargetValue(event.target);
    if (value === null) {
      // Target without a value to diff (not a textarea): fall back to
      // event.data with plain echo matching.
      const text = event.data;
      if (!text) return;
      const isEcho = this.pendingInputEcho === text;
      this.clearPendingInputEcho();
      if (!isEcho) this.emitComposedText(text);
      return;
    }

    this.sendInputChange(value);
  }

  /** Sends what turns the text already sent into `value`, and records `value` as sent. */
  private sendInputChange(value: string): void {
    // Compare code points, not UTF-16 units: the erase count is delivered as
    // one backspace per code point.
    const oldChars = Array.from(this.sentInputValue);
    const newChars = Array.from(value);
    let prefix = 0;
    while (
      prefix < oldChars.length &&
      prefix < newChars.length &&
      oldChars[prefix] === newChars[prefix]
    ) {
      prefix++;
    }
    const erase = oldChars.length - prefix;
    const insert = newChars.slice(prefix).join("");
    const isEcho = erase === 0 && insert !== "" && insert === this.pendingInputEcho;
    this.clearPendingInputEcho();
    this.sentInputValue = value;
    if (isEcho) return; // keydown/compositionend already emitted this text

    for (let i = 0; i < erase; i++) {
      this.emitEditingKey(Key.BACKSPACE);
    }
    if (insert) this.emitComposedText(insert);
  }

  private emitEditingKey(key: Key, mods = Mods.NONE, utf8?: string): void {
    const unshiftedCodepoint = utf8 !== undefined ? utf8.codePointAt(0) : undefined;
    this.sendKey({ action: KeyAction.PRESS, key, mods, utf8, unshiftedCodepoint });
    this.sendKey({ action: KeyAction.RELEASE, key, mods, utf8, unshiftedCodepoint });
  }

  private inputTargetValue(target: EventTarget | null): string | null {
    const value = (target as { value?: unknown } | null)?.value;
    return typeof value === "string" ? value : null;
  }

  private clearInputTarget(target: EventTarget | null): void {
    const input = target as { value?: unknown } | null;
    if (typeof input?.value === "string") input.value = "";
  }

  /** Empty the hidden textarea and the sent mirror together. */
  private resetInputBuffer(target: EventTarget | null): void {
    this.clearInputTarget(target);
    this.sentInputValue = "";
  }

  /** Drop the buffered soft-keyboard text and any pending keydown echo. For
   * embedders whose out-of-band input (e.g. a native toolbar writing straight
   * to the PTY) moves the line state in a way the mirror cannot track. */
  resetBufferedInput(): void {
    this.clearPendingInputEcho();
    this.resetInputBuffer(this.container);
  }

  /** Resync the sent mirror to the textarea's live value after a programmatic
   * write this handler cannot observe (assignments to `.value` fire no input
   * event — SelectionManager stages copy/context-menu text this way). Without
   * the resync the next input event would diff user typing against a stale
   * baseline and mistype or erase PTY line content. */
  notifyExternalTextareaWrite(): void {
    const value = this.inputTargetValue(this.container);
    if (value !== null) this.sentInputValue = value;
  }

  private suppressInputEcho(text: string): void {
    this.clearPendingInputEcho();
    this.pendingInputEcho = text;
    this.armInputEchoTimer();
  }

  /** The browser may still insert the text of a key the custom handler refused. */
  private refuseKey(): void {
    this.clearPendingInputEcho();
    this.refusedKey = true;
    this.armInputEchoTimer();
  }

  private armInputEchoTimer(): void {
    this.pendingInputEchoTimer = setTimeout(
      () => this.clearPendingInputEcho(),
      INPUT_ECHO_TIMEOUT_MS,
    );
  }

  /** Forget the pending keydown echo and the refused-key memory. */
  private clearPendingInputEcho(): void {
    if (this.pendingInputEchoTimer !== null) {
      clearTimeout(this.pendingInputEchoTimer);
      this.pendingInputEchoTimer = null;
    }
    this.pendingInputEcho = null;
    this.refusedKey = false;
  }

  /**
   * Ctrl+Shift+C with a selection. Browsers do not turn this chord into a copy
   * command, and a copy event needs a DOM selection that the canvas renderer does
   * not have, so the terminal copies its own selection.
   */
  private requestCopy(event: KeyboardEvent): void {
    event.preventDefault();
    this.copySelection?.();
  }

  private handlePaste(event: ClipboardEvent): void {
    if (this.isDisposed) return;

    event.preventDefault();
    event.stopPropagation();

    const clipboardData = event.clipboardData;
    if (!clipboardData) return;

    const text = clipboardData.getData("text/plain");
    if (!text) {
      if (this.onPasteImageCallback) {
        let imageFile: File | null = null;
        if (clipboardData.items) {
          for (let i = 0; i < clipboardData.items.length; i++) {
            const item = clipboardData.items[i];
            if (item && item.type.startsWith("image/")) {
              imageFile = item.getAsFile();
              if (imageFile) break;
            }
          }
        }
        if (!imageFile && clipboardData.files) {
          for (let i = 0; i < clipboardData.files.length; i++) {
            const file = clipboardData.files[i];
            if (file && file.type.startsWith("image/")) {
              imageFile = file;
              break;
            }
          }
        }
        this.onPasteImageCallback(imageFile);
        return;
      }
      return;
    }

    // Route through the bracketed-paste-aware sink (Terminal.paste) when wired;
    // it wraps with \x1b[200~ ... \x1b[201~ iff DEC mode 2004 is enabled. Falls
    // back to raw onData for standalone InputHandler usage (tests).
    if (this.onPasteCallback) {
      this.onPasteCallback(text);
    } else {
      this.onDataCallback(text);
    }
  }

  private handleCompositionStart(_event: CompositionEvent): void {
    if (this.isDisposed) return;
    // Keyups are dropped while composing, so flush any held keys now to avoid a
    // stuck key on the report-events/report-all paths.
    this.releaseAllPressed();
    this.afterDeadKey = false;
    this.clearPendingInputEcho();
    this.isComposing = true;
  }

  private handleCompositionEnd(event: CompositionEvent): void {
    if (this.isDisposed) return;
    this.isComposing = false;

    const data = event.data;
    const value = this.inputTargetValue(event.target);
    if (value !== null && (value !== this.sentInputValue || !data || value.includes(data))) {
      // The commit may have replaced text that was sent before.
      this.sendInputChange(value);
    } else if (data) {
      this.emitComposedText(data);
      this.suppressInputEcho(data);
      // The target doesn't show the text: assume a plain append.
      this.sentInputValue += data;
    }
  }

  /**
   * Detach keyboard/paste/composition listeners from the current container.
   * Does NOT flip isDisposed — only dispose() does.
   */
  private detach(): void {
    this.releaseAllPressed();
    this.clearPendingInputEcho();
    this.resetInputBuffer(this.container);

    if (this.keydownListener) {
      this.container.removeEventListener("keydown", this.keydownListener);
      this.keydownListener = null;
    }
    if (this.keyupListener) {
      this.container.removeEventListener("keyup", this.keyupListener);
      this.keyupListener = null;
    }
    if (this.blurListener) {
      this.container.removeEventListener("blur", this.blurListener);
      this.blurListener = null;
    }
    if (this.beforeInputListener) {
      this.container.removeEventListener("beforeinput", this.beforeInputListener);
      this.beforeInputListener = null;
    }
    if (this.inputListener) {
      this.container.removeEventListener("input", this.inputListener);
      this.inputListener = null;
    }
    if (this.windowBlurListener) {
      const view = this.container.ownerDocument?.defaultView;
      if (view && typeof view.removeEventListener === "function") {
        view.removeEventListener("blur", this.windowBlurListener);
      }
      this.windowBlurListener = null;
    }
    if (this.keypressListener) {
      this.container.removeEventListener("keypress", this.keypressListener);
      this.keypressListener = null;
    }
    if (this.pasteListener) {
      this.container.removeEventListener("paste", this.pasteListener);
      this.pasteListener = null;
    }
    if (this.compositionStartListener) {
      this.container.removeEventListener("compositionstart", this.compositionStartListener);
      this.compositionStartListener = null;
    }
    if (this.compositionEndListener) {
      this.container.removeEventListener("compositionend", this.compositionEndListener);
      this.compositionEndListener = null;
    }
  }

  /**
   * Move the input listeners from the current container to a new one.
   * Mirrors Terminal.reattach() during a graced unmount->remount.
   */
  reattach(container: HTMLElement): void {
    this.detach();
    this.container = container;
    this.attach();
  }

  /** Detaches the listeners and releases the encoder. The handler ignores events afterwards. */
  dispose(): void {
    if (this.isDisposed) return;
    this.detach();
    this.pressedKeys.clear();
    this.wasmEncoder?.dispose();
    this.wasmEncoder = undefined;
    this.isDisposed = true;
  }

  /** False after `dispose()`. */
  isActive(): boolean {
    return !this.isDisposed;
  }
}
