/**
 * xterm.js-compatible interfaces
 */

import type { FontUnitMetrics } from "./font-metrics";
import type { VtEngine } from "./vt-engine";
import type { UrlRegexProviderOptions } from "./providers/url-regex-provider";
import type { SearchMatch } from "./search";
import type { IStateSource } from "./state-source";
import type { RenderCoordinator } from "./render-coordinator";

/** Options shared by the frame and in-process WASM terminal backends. */
export interface ITerminalCommonOptions {
  /** Rendering backend, selected at open(). WebGPU falls back to Canvas. Default: canvas. */
  renderer?: "canvas" | "webgpu";
  /**
   * Selected at open(). Default: shared after WebGPU acquisition, independent for Canvas. False:
   * own RAF.
   */
  renderCoordinator?: RenderCoordinator | false;
  /** Columns of the grid at creation. Default: 80. */
  cols?: number;
  /** Rows of the grid at creation. Default: 24. */
  rows?: number;
  /** Blink the cursor. Default: false. */
  cursorBlink?: boolean;
  /** Cursor shape until a program changes it. Default: "block". */
  cursorStyle?: "block" | "underline" | "bar";
  /**
   * Colors. Slots that are not given keep the default theme. Assign a new object to change them
   * later. A state source with its own colors, such as `FrameStateSource`, has to get them too.
   */
  theme?: ITheme;
  /**
   * Cell background treated as transparent (not painted, so the theme bg
   * shows through). Defaults to the theme background, which keeps "default"
   * cells transparent while painting explicit colors including black.
   */
  transparentBackground?: string;
  /**
   * Lines kept above the screen. Default: 10000. `open()` reads it, and a later change has no
   * effect.
   */
  scrollback?: number;
  /**
   * Bytes of images (Kitty graphics) that each of the two screens keeps, at most 160,000,000; the
   * oldest go first. 0 turns images off. `open()` reads it, and a later change has no effect. Not used
   * with the frame backend. Default: 67108864 (64 MiB).
   */
  imageStorageLimit?: number;
  /** Font size in CSS pixels. Default: 15. */
  fontSize?: number;
  /** Font family, as in CSS. Default: "monospace". */
  fontFamily?: string;
  /**
   * Darken glyph stems by re-drawing each glyph at this fraction of its alpha
   * (0..1) to boost edge coverage — heavier text without geometric growth,
   * emulating macOS font smoothing. 0 disables it (default).
   */
  stemDarkening?: number;
  /**
   * Canvas backing-store color space (experimental). "display-p3" composites
   * antialiased glyph coverage in gamma-P3 and emits fg/bg via the sRGB→P3
   * matrix Ghostty uses, approximating Ghostty's native macOS look. Default
   * "srgb".
   */
  colorSpace?: "srgb" | "display-p3";
  /**
   * Multiplier on cell height to add line spacing. Canvas can't read the
   * font's hhea line-gap, so this recovers Ghostty-like spacing. Default 1.
   */
  lineHeight?: number;
  /**
   * Exact font vertical metrics (design units) read from the font's tables.
   * When set, the cell box uses these instead of canvas measurement. Omit to
   * fall back to measurement.
   */
  fontMetrics?: FontUnitMetrics;
  /**
   * Erase the canvas to transparent instead of the theme background, so the page behind shows
   * through. Default: false.
   */
  allowTransparency?: boolean;

  /** Convert each line feed to CR LF. Default: false. */
  convertEol?: boolean;
  /** Ignore keyboard and paste input. Default: false. */
  disableStdin?: boolean;
  /**
   * A click in the command line of a shell moves its cursor there, when the shell asks for it (OSC 133).
   * Needs the focus, and no modifier key. Not used with streamed frames. Default: true.
   */
  clickMovesCursor?: boolean;
  /** Focus the terminal on open. Default: true. */
  autoFocus?: boolean;
  /**
   * Show the terminal root's opt-in DOM focus highlight. Default: false.
   * Customize it with the documented CSS custom properties or focused-state
   * data attributes. May be changed at runtime through `terminal.options` or
   * `terminal.setFocusHighlight()`.
   */
  focusHighlight?: boolean;
  /** Accessible name for the terminal's single input surface. Default: "Terminal input". */
  accessibilityLabel?: string;
  /**
   * Mirror the visible rows as text for screen readers, and announce new output
   * politely. The mirror refreshes at most ten times a second and is absent while
   * off. May be changed at runtime through `terminal.options`. Default: false.
   */
  screenReaderMode?: boolean;

  /** Duration of the smooth scroll animation in milliseconds; 0 scrolls at once. Default: 100. */
  smoothScrollDuration?: number;
  /**
   * Draw scrollback positions between rows (pixel-precise trackpad scrolling,
   * glides that move by pixels). Off renders whole rows. May be changed at
   * runtime. Default: false.
   */
  pixelScroll?: boolean;
  /**
   * Glide the rows a full-screen app (Codex, less, vim) moves in response to
   * the mouse wheel, instead of showing its whole-row jumps. Experimental.
   * May be changed at runtime. Default: false.
   */
  animateAppScroll?: boolean;

  /** Options for the built-in URL regex link provider (open handler + allowlist). */
  urlLinks?: UrlRegexProviderOptions;

  /**
   * Called when the user pastes while `text/plain` is empty (e.g. a screenshot
   * or image on the clipboard). Receives the clipboard image `File` when the
   * browser exposes one, or `null` so a native host can read the OS clipboard.
   */
  onPasteImage?: (file: File | null) => void;

  /**
   * Gives programs access to the clipboard (OSC 52). Without it, or without one of its methods, they
   * have none. Not used with the frame backend.
   */
  clipboardProvider?: IClipboardProvider;

  /**
   * Takes notifications of Kitty (OSC 99) as `onNotification` and `onNotificationClose`, and says what the page
   * can do with them; `{}` is enough to show them. Without it they are ignored. Not used with the frame
   * backend.
   */
  kittyNotifications?: IKittyNotificationSupport;
  /**
   * Whether the programs run behind a pseudoconsole of Windows (ConPTY), as with node-pty on Windows. Then a
   * larger size takes no rows back from the scrollback, which the console couldn't follow, and keys go out as
   * Windows records while the console asks for them, so that programs can tell Shift+Enter from Enter.
   * Default: false. Not used with the frame backend.
   */
  windowsPty?: boolean;
  /**
   * The most bytes of an OSC or APC sequence that the engine doesn't handle, for `onUnknownSequence`, up to
   * 1,048,576. Default: 0, which turns the event off. Not used with the frame backend.
   */
  unknownSequences?: number;

  /** Built-in addons to NOT load. Defaults to loading search + links. */
  disableDefaultAddons?: DefaultAddonName[];
}

/** Frame backend: pixels arrive through the supplied state source. */
export interface FrameTerminalOptions extends ITerminalCommonOptions {
  /** The screen state the terminal draws; a `FrameStateSource` or another `IStateSource`. */
  state: IStateSource;
  /** Not used with the frame backend: the state supplies the screen. */
  engine?: never;
}

/** WASM backend: Terminal creates and owns an in-process VtEngine VT. */
export interface WasmTerminalOptions extends ITerminalCommonOptions {
  /** The engine that creates the terminal's VT. `VtEngine.load()` returns one. */
  engine: VtEngine;
  /** Not used with the WASM backend: the engine supplies the screen state. */
  state?: never;
}

/**
 * Where a terminal gets its screen state: a frame stream (`"frames"`) or the in-page VT engine
 * (`"wasm"`).
 */
export type TerminalBackend = "frames" | "wasm";

/**
 * Terminal construction requires exactly one backend. The mutually-exclusive
 * fields reject contradictory object literals at compile time; Terminal also
 * enforces the invariant at runtime for JavaScript and casted input.
 */
export type ITerminalOptions = FrameTerminalOptions | WasmTerminalOptions;

type OptionalRuntimeOption =
  | "renderCoordinator"
  | "transparentBackground"
  | "fontMetrics"
  | "urlLinks"
  | "onPasteImage"
  | "clipboardProvider"
  | "kittyNotifications"
  | "disableDefaultAddons";

/**
 * Normalized, backend-free live option view exposed as `terminal.options`.
 * Defaulted values are required; values that genuinely remain unset stay
 * optional. Backend ownership is immutable and exposed separately.
 */
export type ITerminalRuntimeOptions = Required<
  Omit<ITerminalCommonOptions, OptionalRuntimeOption>
> &
  Pick<ITerminalCommonOptions, OptionalRuntimeOption>;

/** Colors of the widget as CSS color strings. */
export interface ITheme {
  /** Default text color. */
  foreground?: string;
  /** Default background color. */
  background?: string;
  /** Cursor color. */
  cursor?: string;
  /** Color of the character under a block cursor. */
  cursorAccent?: string;
  /** Background of selected cells. */
  selectionBackground?: string;
  /** Text color of selected cells. */
  selectionForeground?: string;
  /** Background fill behind non-active search matches. */
  searchMatchBackground?: string;
  /** Background fill behind the currently active search match. */
  searchActiveMatchBackground?: string;

  /** ANSI palette color 0. */
  black?: string;
  /** ANSI palette color 1. */
  red?: string;
  /** ANSI palette color 2. */
  green?: string;
  /** ANSI palette color 3. */
  yellow?: string;
  /** ANSI palette color 4. */
  blue?: string;
  /** ANSI palette color 5. */
  magenta?: string;
  /** ANSI palette color 6. */
  cyan?: string;
  /** ANSI palette color 7. */
  white?: string;
  /** ANSI palette color 8 (bright black). */
  brightBlack?: string;
  /** ANSI palette color 9 (bright red). */
  brightRed?: string;
  /** ANSI palette color 10 (bright green). */
  brightGreen?: string;
  /** ANSI palette color 11 (bright yellow). */
  brightYellow?: string;
  /** ANSI palette color 12 (bright blue). */
  brightBlue?: string;
  /** ANSI palette color 13 (bright magenta). */
  brightMagenta?: string;
  /** ANSI palette color 14 (bright cyan). */
  brightCyan?: string;
  /** ANSI palette color 15 (bright white). */
  brightWhite?: string;
}

/** Something that can be released with `dispose()`. */
export interface IDisposable {
  /** Releases the subscription or resource. */
  dispose(): void;
}

/** Subscribes a listener to an event. Call the returned `IDisposable.dispose()` to unsubscribe. */
export type IEvent<T> = (listener: (arg: T) => void) => IDisposable;

/**
 * An addon for `loadAddon`. `activate` receives the terminal once; `dispose` releases what the
 * addon holds.
 */
export interface ITerminalAddon {
  /** Called once by `loadAddon` with the terminal. */
  activate(terminal: ITerminalCore): void;
  /** Releases what the addon holds. */
  dispose(): void;
}

/**
 * The part of a terminal that renderers and addons use: size, the root element and the core events.
 */
export interface ITerminalCore {
  /** Columns of the grid. */
  cols: number;
  /** Rows of the grid. */
  rows: number;
  /** Renderer-owned root created inside hostElement. */
  element?: HTMLElement;
  /**
   * Caller-owned mount passed to open()/reattach(); host attributes/styles and other children stay
   * untouched.
   */
  readonly hostElement?: HTMLElement;
  /** The hidden textarea that receives keyboard, paste and IME input. */
  textarea?: HTMLTextAreaElement;
}

/** The renderer decoration methods addons may drive. CanvasRenderer satisfies it. */
export interface ITerminalDecorations {
  /** Shows the search matches; `activeIndex` marks the active one. */
  setSearchHighlights(matches: SearchMatch[], activeIndex: number): void;
  /** Marks the cells that carry this hyperlink id as hovered. */
  setHoveredHyperlinkId(id: number): void;
  /** Marks the range of a hovered link; null clears it. */
  setHoveredLinkRange(
    range: { startX: number; startY: number; endX: number; endY: number } | null,
  ): void;
}

/**
 * The contract an addon receives in `activate()`. `Terminal` implements it.
 * Membership is exactly what the built-in Search and Link addons need.
 */
export interface ITerminalApi extends ITerminalCore {
  /** Normal and alternate buffers, as in xterm.js. */
  readonly buffer: IBufferNamespace;
  /** Read-only terminal state (frames/WASM). Undefined before open(). */
  readonly state: IStateSource | undefined;
  /** Renderer decoration hooks. Undefined before open(). */
  readonly decorations: ITerminalDecorations | undefined;
  /** Fires when the grid size changes. */
  onResize: IEvent<{ cols: number; rows: number }>;
  /** Fires on every viewport-scroll change (payload = viewportY). Lets the link
   *  addon re-anchor the hovered underline to its content as it scrolls. */
  onScroll: IEvent<number>;
  /**
   * Scrolls so that buffer row `line` is at the top of the viewport. Row 0 is the oldest
   * scrollback row.
   */
  scrollToLine(line: number): void;
  /** Number of rows in the scrollback. */
  getScrollbackLength(): number;
  /** Scroll offset of the viewport: 0 at the bottom, growing as the view moves up. */
  getViewportY(): number;
  /** Pixel → absolute buffer cell, viewport-scroll aware. null when off-grid. */
  pixelToBufferCell(e: MouseEvent): { col: number; bufferRow: number } | null;
  /** Whether the terminal itself consumes this mousemove (app mouse-tracking or
   *  scrollbar drag). The link addon uses this with state/isScrollbarDragging
   *  to decide whether passive hover detection is still appropriate. */
  consumesMouseMove(e: MouseEvent): boolean;
  /** True while the local terminal scrollbar thumb is actively being dragged. */
  isScrollbarDragging?(): boolean;
  /** Override the terminal's base CSS cursor while an addon owns hover state. */
  setCursorOverride?(cursor: string | null): void;
}

/** Which clipboard a program means: "c" the clipboard, "p" the primary selection, "s" the selection. */
export type ClipboardSelectionType = "c" | "p" | "s";

/**
 * What programs may do with the clipboard. Any program that prints to the terminal can ask, also one on
 * another computer, so ask the user or check the text first. What a method throws or rejects with goes
 * to `onListenerError`.
 */
export interface IClipboardProvider {
  /** A program wants `text` on the clipboard. */
  writeText?(selection: ClipboardSelectionType, text: string): void | Promise<void>;
  /**
   * A program asks for the text on the clipboard. An empty text or an error refuses, and a text of more
   * than about 780,000 bytes counts as refused.
   */
  readText?(selection: ClipboardSelectionType): string | Promise<string>;
}

/** A message of a program for the user. `title` is empty when the program gave none. */
export interface ITerminalNotification {
  title: string;
  body: string;
  /** What only the protocol of Kitty (OSC 99) has. */
  kitty?: IKittyNotification;
}

/**
 * What a notification of Kitty (OSC 99) has besides its texts. While one with the same `id` is open, and the
 * id isn't empty, a new one takes its place.
 */
export interface IKittyNotification {
  /** Letters, digits and `-_+.`, or empty. */
  id: string;
  /** Name of the program. */
  application: string;
  /** Labels of the buttons; the first has the number 1. */
  buttons: string[];
  /** What kind of notification it is, in the words of the program. */
  kinds: string[];
  /** Names of icons, the best first: a program, or one such as `error`, `warning`, `info` or `question`. */
  icons: string[];
  /** `system` for the usual sound, `silent` for none, or another name. */
  sound: string;
  /** When to show it: always, while the terminal has no focus, or while it can't be seen either. */
  occasion: "always" | "unfocused" | "invisible";
  urgency: "low" | "normal" | "critical";
  /** After how many milliseconds to close it. 0 means never, and `null` leaves it to the system. */
  expiresAfter: number | null;
  /** A click brings the terminal to the front. */
  focusOnClick: boolean;
  /** The program waits for `Terminal.notificationActivated()`. */
  reportClick: boolean;
  /** The program waits for `Terminal.notificationClosed()`. */
  reportClose: boolean;
}

/**
 * What the page can do with notifications of Kitty (OSC 99) beyond showing and closing them. Programs hear of
 * it when they ask.
 */
export interface IKittyNotificationSupport {
  /** It calls `Terminal.notificationActivated()`, and brings the terminal to the front for `focusOnClick`. */
  reportClick?: boolean;
  /** It calls `Terminal.notificationClosed()`. */
  reportClose?: boolean;
  /** It looks at `occasion`. */
  occasion?: boolean;
  buttons?: boolean;
  /** It knows the sounds `system` and `silent`. */
  sounds?: boolean;
  urgency?: boolean;
  expiresAfter?: boolean;
}

/** An OSC or APC sequence that the engine doesn't handle. One of a known kind that is malformed is none. */
export interface IUnknownSequence {
  kind: "osc" | "apc";
  /**
   * What is between the introducer and the terminator: for an OSC the number, `;` and the rest, without the
   * bytes below 0x20. An APC is without what isn't ASCII.
   */
  content: string;
  /** The sequence was longer than the option `unknownSequences` allows. */
  truncated: boolean;
  /** How the program ended the sequence, for an answer in the same form. */
  terminator: string;
}

/** Progress of a program. */
export interface ITerminalProgress {
  /** 0 ended, 1 running, 2 failed, 3 running without a known end, 4 paused. */
  state: number;
  /** A percentage, or `null` when the program gave none. */
  value: number | null;
}

/** Names of the built-in addons that load by default and may be opted out. */
export type DefaultAddonName = "search" | "links";

/** A range in buffer coordinates, from `start` to `end`. */
export interface IBufferRange {
  /** First cell of the range, inclusive. */
  start: { x: number; y: number };
  /** Last cell of the range, inclusive. */
  end: { x: number; y: number };
}

/**
 * A key press delivered to `onKey`: the key of the DOM event (`key`) and the event itself
 * (`domEvent`).
 */
export interface IKeyEvent {
  /** The `key` value of the DOM event. */
  key: string;
  /** The DOM keyboard event. */
  domEvent: KeyboardEvent;
}

/** xterm.js compatibility. */
export interface IUnicodeVersionProvider {
  /** Unicode version the width tables follow, for example "18.0.0". */
  readonly activeVersion: string;
}

export interface IBufferNamespace {
  /** The currently active buffer (normal or alternate) */
  readonly active: IBuffer;
  /**
   * The normal buffer. Only the active buffer can be read: while the alternate one is active, this
   * one is empty, with length 0 and no lines.
   */
  readonly normal: IBuffer;
  /**
   * The alternate buffer (used by full-screen apps like vim). Empty, with length 0 and no lines,
   * while the normal buffer is active.
   */
  readonly alternate: IBuffer;

  /**
   * Fires with the buffer that became active, after the write or frame that switched. Output that
   * switches there and back in one write fires nothing.
   */
  readonly onBufferChange: IEvent<IBuffer>;
}

export interface IBuffer {
  readonly type: "normal" | "alternate";
  /** Cursor X position (0-indexed) */
  readonly cursorX: number;
  /** Cursor Y position (0-indexed, relative to viewport) */
  readonly cursorY: number;
  /** Absolute line at the top of the viewport, 0 = oldest scrollback line, as in xterm.js. */
  readonly viewportY: number;
  /**
   * Absolute line at the top of the screen: the scrollback length. Always 0 on the alternate
   * buffer.
   */
  readonly baseY: number;
  /**
   * Total buffer length (rows + scrollback for normal, just rows for alternate), 0 while the other
   * buffer is active
   */
  readonly length: number;

  /**
   * Get a line from the buffer
   * @param y Line index (0 = top of scrollback for normal buffer)
   * @returns Line object or undefined if out of bounds
   */
  getLine(y: number): IBufferLine | undefined;

  /**
   * OSC 133 semantic mark of a line: 0 = none, 1 = prompt, 2 = prompt
   * continuation. `y` uses the same absolute coordinates as getLine (0 = top
   * of scrollback for the normal buffer). Scrollback marks are resident-only
   * (0 until the enclosing page has been fetched); out-of-range rows are 0.
   * Optional: callers treat an absent value as 0.
   */
  getRowSemantic?(y: number): number;

  /**
   * Get the null cell (used for empty/uninitialized cells)
   */
  getNullCell(): IBufferCell;
}

/**
 * One line of the terminal buffer. `isWrapped` is true when the line continues the one above it.
 */
export interface IBufferLine {
  /** Length of the line (in columns) */
  readonly length: number;
  /** True when the line continues the one above it. */
  readonly isWrapped: boolean;

  /**
   * Get a cell from this line
   * @param x Column index (0-indexed)
   * @returns Cell object or undefined if out of bounds
   */
  getCell(x: number): IBufferCell | undefined;

  /**
   * Translate the line to a string
   * @param trimRight Whether to trim trailing whitespace (default: false)
   * @param startColumn Start column (default: 0)
   * @param endColumn End column (default: length)
   * @returns String representation of the line
   */
  translateToString(trimRight?: boolean, startColumn?: number, endColumn?: number): string;
}

/** One cell of the terminal buffer, as returned by `IBufferLine.getCell()`. */
export interface IBufferCell {
  /**
   * The character in this cell with all its code points, such as a letter and its accents. Empty for
   * a blank cell and for the second column of a wide character.
   */
  getChars(): string;
  /** Unicode codepoint (0 for null cell) */
  getCode(): number;
  /** Character width (1 = normal, 2 = wide/emoji, 0 = combining) */
  getWidth(): number;

  /** Foreground color index (for palette colors) or -1 for RGB */
  getFgColorMode(): number;
  /** Background color index (for palette colors) or -1 for RGB */
  getBgColorMode(): number;
  /** Foreground RGB color (or 0 for default) */
  getFgColor(): number;
  /** Background RGB color (or 0 for default) */
  getBgColor(): number;

  /** 1 when the cell is bold, 0 otherwise. */
  isBold(): number;
  /** 1 when the cell is italic, 0 otherwise. */
  isItalic(): number;
  /** 1 when the cell is underlined, 0 otherwise. */
  isUnderline(): number;
  /** 1 when the cell is struck through, 0 otherwise. */
  isStrikethrough(): number;
  /** 1 when the cell blinks, 0 otherwise. */
  isBlink(): number;
  /** 1 when foreground and background are swapped, 0 otherwise. */
  isInverse(): number;
  /** 1 when the text is hidden, 0 otherwise. */
  isInvisible(): number;
  /** 1 when the cell is faint, 0 otherwise. */
  isFaint(): number;

  /** Hyperlink ID for this cell (0 = no link). */
  getHyperlinkId(): number;
  /** Unicode codepoint of the first character, the same value as `getCode()`. */
  getCodepoint(): number;
  /** True when the cell is faint. */
  isDim(): boolean;
}
