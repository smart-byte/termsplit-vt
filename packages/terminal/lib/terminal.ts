/**
 * Terminal - Main terminal emulator class
 *
 * Frame-based terminal renderer with an xterm.js-compatible API. State is
 * supplied through the `IStateSource` seam — either a `FrameStateSource`
 * (frames streamed from an external producer) or a
 * `WasmStateSource` (in-process VT engine, via `@termsplit/terminal/wasm`).
 *
 * Usage (frames path):
 * ```typescript
 * import { Terminal } from '@termsplit/terminal';
 * import { FrameStateSource } from '@termsplit/terminal/frames';
 *
 * const state = new FrameStateSource();
 * const term = new Terminal({ state });
 * term.open(document.getElementById('container')!);
 * // Feed frames from your transport:
 * state.beginFrameStream();
 * transport.onFrame((update) => state.onFrame(update));
 * ```
 */

import { BufferNamespace } from "./buffer";
import { EventEmitter } from "./event-emitter";
import type {
  BufferPoint,
  TerminalCell,
  VtEngine,
  VtTerminal,
  VtTerminalColors,
  VtTerminalEvent,
} from "./vt-engine";
import { InputHandler } from "./input-handler";
import type {
  IBufferNamespace,
  IBufferRange,
  IClipboardProvider,
  IEvent,
  IKeyEvent,
  ITerminalAddon,
  ITerminalCore,
  ITerminalDecorations,
  ITerminalNotification,
  IUnknownSequence,
  ITerminalOptions,
  ITerminalProgress,
  ITerminalRuntimeOptions,
  IUnicodeVersionProvider,
  TerminalBackend,
} from "./interfaces";
import type { IStateSource } from "./state-source";
import { CanvasRenderer, DEFAULT_THEME, type TerminalRenderer } from "./renderer";
import { AppScrollAnimator } from "./app-scroll-animator";
import { WebGPURenderer } from "./webgpu-renderer";
import { RenderCoordinator, getSharedRenderCoordinator } from "./render-coordinator";
import { SelectionManager } from "./selection-manager";
import { TerminalSearch } from "./search";
import { SearchAddon } from "./addons/search-addon";
import { ScreenReaderMirror } from "./screen-reader";
import { LinkAddon } from "./addons/link-addon";
import { encodeMouseReport, MouseButton, MouseEventKind } from "./mouse";
import {
  validateGridDimensions,
  validateTerminalNumericOptionMutation,
  validateTerminalNumericOptions,
  type NumericTerminalOptions,
} from "./runtime-validation";
import { Key, KeyAction, Mods, type ILinkProvider, type TerminalKeyInput } from "./types";

// Control characters that a program could act on in pasted text. Most of the set
// is what libghostty's paste encoder replaces; it includes ESC, so an embedded paste
// end marker cannot close the bracketed-paste envelope. U+009B (the 8-bit CSI) is
// added here because some terminals act on it as a control sequence.
const UNSAFE_PASTE_CHARS = /[\x00\x03-\x05\x08\x0f\x11-\x13\x15-\x17\x1a-\x1c\x7f\x9b]/g;
const MAX_WASM_RESPONSE_CHUNKS_PER_WRITE = 4_096;
/**
 * Bytes handed to the engine per call; a larger write is split into calls of this size. The engine
 * keeps 1 MiB of replies until they are read, and the answers to one call have to fit.
 */
const WASM_WRITE_CHUNK_BYTES = 64 * 1024;
const FOCUS_HIGHLIGHT_ENABLED_ATTRIBUTE = "data-termsplit-terminal-focus-highlight";
const FOCUSED_ATTRIBUTE = "data-termsplit-terminal-focused";
// A wheel event this long after the previous one starts a new gesture. Trackpad
// and fast-spin streams arrive every ~3-46ms; separate slow wheel clicks are
// hundreds of ms apart.
const WHEEL_GESTURE_GAP_MS = 100;
// Scrollback rows per discrete wheel click (Ghostty's mouse-scroll-multiplier default).
const WHEEL_CLICK_ROWS = 3;
// After the wheel goes quiet, a viewport left between rows glides to the nearest
// row so selection, links and mouse reports keep whole-row coordinates.
const SCROLL_SETTLE_MS = 150;
// A gesture's first event that gets no follow-up within this window was a lone
// wheel click, not the start of a trackpad or fast-spin stream.
const WHEEL_CLICK_MS = 40;
// Ends a picture of synchronized output.
const PICTURE_END = "\x1b[?2026l";
/** The scrollback got no new rows for this long: it is made smaller. */
const COMPACT_QUIET_MS = 5_000;
// Longest wait for that: a program may end in the middle of a picture.
const PICTURE_WAIT_MS = 1000;
type VtClipboardRequest = Extract<VtTerminalEvent, { type: `clipboard-${string}` }>;
/** Requests for the clipboard that may wait before another question gets no answer. */
const MAX_CLIPBOARD_REQUESTS = 64;
const DEFAULT_IMAGE_STORAGE_LIMIT = 64 * 1024 * 1024;
const latin1 = new TextDecoder("latin1");

/** Where the last picture that `bytes` completes ends, or 0. `tail` is the output before them. */
function pictureEnd(tail: string, bytes: Uint8Array): number {
  const at = (tail + latin1.decode(bytes)).lastIndexOf(PICTURE_END);
  return at < 0 ? 0 : at + PICTURE_END.length - tail.length;
}

/**
 * Split accumulated wheel ticks into whole discrete events plus the carried
 * fraction. macOS WebKit delivers a slow mouse-wheel click as a lone 4px delta
 * (0.1 line x 40px), indistinguishable per event from a trackpad's small deltas.
 * So the first event of a gesture always yields at least one tick (Ghostty
 * rounds macOS wheel clicks up the same way), while a continuous trackpad stream
 * keeps accumulating instead of reporting every event.
 */
function splitWheelTicks(
  remainder: number,
  deltaTicks: number,
  gestureStart: boolean,
): [whole: number, remainder: number] {
  const total = (gestureStart ? 0 : remainder) + deltaTicks;
  if (gestureStart && total !== 0 && Math.abs(total) < 1) {
    return [Math.sign(total), 0];
  }
  const whole = Math.trunc(total);
  return [whole, total - whole];
}

/** Operations that `Terminal.supports()` asks about. Only the WASM backend performs them. */
export type TerminalBackendOperation = "write" | "clear" | "reset";

/** Names of the events that a `Terminal` emits to its listeners. */
export type TerminalPublicEventName =
  | "data"
  | "control-data"
  | "resize"
  | "bell"
  | "selection-change"
  | "key"
  | "title-change"
  | "notification"
  | "notification-close"
  | "unknown-sequence"
  | "progress"
  | "directory-change"
  | "clipboard"
  | "scroll"
  | "render"
  | "cursor-move"
  | "terminal-key-input"
  | "input-text"
  | "size-presentation";

/**
 * Who owns the session's authoritative grid from this view's perspective.
 *
 * "local": this view drives the size (default; resize() mutates the grid).
 * "remote": another device owns the size. resize() records the local fit as
 * a proposal only, and the authoritative grid is presented scaled-to-fit
 * inside the container (letterboxed) instead of clipped.
 */
export type TerminalSizeAuthority = "local" | "remote";

/** Presentation state emitted via the "size-presentation" event. */
export interface TerminalSizePresentation {
  /** Which view owns the session's size; see `TerminalSizeAuthority`. */
  authority: TerminalSizeAuthority;
  /** The authoritative grid currently rendered. */
  gridCols: number;
  /** The authoritative grid rows currently rendered. */
  gridRows: number;
  /** The size this view proposed while another view owns the grid, or `null`. */
  fitCols: number | null;
  /** The rows this view proposed while another view owns the grid, or `null`. */
  fitRows: number | null;
  /** Uniform scale applied to fit the grid into the container (1 = none). */
  scale: number;
}

/**
 * Payload of `onListenerError`: a listener of the public event `event` threw `error`.
 * The failure is also logged with `console.error`, and the other listeners still run.
 */
export interface TerminalListenerError {
  /** Name of the public event whose listener failed. */
  event: TerminalPublicEventName;
  /** The value the listener threw. */
  error: unknown;
}

/** Typed failure for APIs that require the in-process WASM VT. */
export class UnsupportedBackendOperationError extends Error {
  /** Creates the error for `operation` on `backend`. */
  constructor(
    /** The operation that the backend does not support. */
    public readonly operation: TerminalBackendOperation,
    /** The backend that was used. */
    public readonly backend: TerminalBackend,
  ) {
    super(
      `Terminal.${operation}() is unavailable on the ${backend} backend; use the producer transport or state source`,
    );
    this.name = "UnsupportedBackendOperationError";
  }
}

/**
 * Convert an internally-generated control report from its one-code-unit-per-byte
 * representation into the exact wire bytes. Text input must never use this path:
 * it is UTF-8 and travels through onInputText instead.
 */
function controlStringToBytes(data: string): Uint8Array {
  const bytes = new Uint8Array(data.length);
  for (let index = 0; index < data.length; index++) {
    const byte = data.charCodeAt(index);
    if (byte > 0xff) {
      throw new RangeError("Terminal control reports must contain only byte-sized code units");
    }
    bytes[index] = byte;
  }
  return bytes;
}

/** The button that a move drags with. `MouseEvent.button` is 0 for every move. */
function heldButton(e: MouseEvent): MouseButton {
  if (e.buttons & 1) return MouseButton.Left;
  if (e.buttons & 4) return MouseButton.Middle;
  if (e.buttons & 2) return MouseButton.Right;
  return MouseButton.None;
}

function validateRenderCoordinator(value: unknown): void {
  if (value !== undefined && value !== false && !(value instanceof RenderCoordinator)) {
    throw new TypeError("renderCoordinator must be a RenderCoordinator or false");
  }
}

function validateAccessibilityLabel(value: unknown): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > 1_024) {
    throw new RangeError("Terminal options.accessibilityLabel must be 1 to 1024 characters");
  }
}

/**
 * The terminal widget with an xterm.js-style API. Give it a state source (`state`) or, for the
 * in-page engine, an `engine`; then call `open(element)`, `write(data)`, and listen to `onData`.
 */
export class Terminal implements ITerminalCore {
  /** Columns of the grid. */
  public cols: number;
  /** Rows of the grid. */
  public rows: number;
  /** Renderer-owned terminal root inside the caller-supplied host. */
  public element?: HTMLElement;
  private _hostElement?: HTMLElement;
  /** Shows the text of the running IME composition. */
  private compositionView?: HTMLElement;
  /** Caller-owned mount; host attributes/styles and other children stay untouched. */
  public get hostElement(): HTMLElement | undefined {
    return this._hostElement;
  }
  /** The hidden textarea that receives keyboard input. `undefined` before `open()`. */
  public textarea?: HTMLTextAreaElement;

  /** Buffers in the xterm.js shape: `active`, `normal` and `alternate`. */
  public readonly buffer: IBufferNamespace;
  private readonly buffers: BufferNamespace;

  /** Unicode version of the character width tables. */
  public readonly unicode: IUnicodeVersionProvider = Object.defineProperty({}, "activeVersion", {
    get: () => this.wasmTerm?.getUnicodeVersion() ?? "18.0.0",
    enumerable: true,
  }) as IUnicodeVersionProvider;

  /** Immutable backend identity; runtime options never change ownership. */
  public readonly backend: TerminalBackend;
  /**
   * Runtime options, such as `screenReaderMode`. Changing one takes effect on the open terminal,
   * except for those that `open()` reads: `scrollback`, `imageStorageLimit`, `colorSpace`,
   * `transparentBackground`, `autoFocus`, `urlLinks`, `disableDefaultAddons`, and whether there is an `onPasteImage`.
   * Changing `renderer` or `renderCoordinator` on the open terminal throws.
   */
  public readonly options: ITerminalRuntimeOptions;
  private readonly resolvedOptions: ITerminalRuntimeOptions;

  /** Whether a public operation is implemented by this terminal's immutable backend. */
  public supports(operation: TerminalBackendOperation): boolean {
    if (operation !== "write" && operation !== "clear" && operation !== "reset") return false;
    return this.backend === "wasm";
  }

  private createPublicEmitter<T>(event: TerminalPublicEventName): EventEmitter<T> {
    return new EventEmitter<T>((error) => {
      console.error(`[Terminal] ${event} listener failed`, error);
      this.listenerErrorEmitter.fire({ event, error });
    });
  }

  private engine?: VtEngine;
  /** The WASM terminal of the WASM backend, or `undefined`. Link providers read it. */
  public wasmTerm?: VtTerminal;
  private _state?: IStateSource; // Renderer-facing read-state abstraction (set in open())
  /** The screen state that the renderer reads, or `undefined` before `open()`. */
  public get state(): IStateSource | undefined {
    return this._state;
  }
  /** Renderer decoration hooks for addons (search highlights, link hover). */
  public get decorations(): ITerminalDecorations | undefined {
    return this.renderer;
  }
  private initialStateSource?: IStateSource; // Caller-supplied state source (producer path)
  /** The renderer of the open terminal, or `undefined` before `open()`. */
  public renderer?: TerminalRenderer; // Made public for FitAddon
  private inputHandler?: InputHandler;
  private selectionManager?: SelectionManager;
  private searchAddon?: SearchAddon;
  /** In-terminal search engine (provided by SearchAddon). */
  public get search(): TerminalSearch {
    if (!this.searchAddon) {
      throw new Error("Search addon is not loaded (disabled via disableDefaultAddons).");
    }
    return this.searchAddon.search;
  }
  private linkAddon?: LinkAddon;
  private canvas?: HTMLCanvasElement;
  // Pane focus (per-view). Forwarded to the renderer; remembered so a focus
  // change requested before open() is applied once the renderer exists.
  private _focused: boolean = true;

  // DECSET 1004 focus reporting. Bound handlers stored on instance fields so
  // cleanupComponents can remove them by reference (mirrors the other listeners).
  private focusInListener?: (ev: FocusEvent) => void;
  private screenReaderMirror: ScreenReaderMirror | null = null;
  private screenReaderRenderListener: { dispose(): void } | null = null;
  private focusOutListener?: (ev: FocusEvent) => void;
  private hasDomFocus = false;
  // Unless autoFocus is off, suppression is armed only for the
  // synchronous focus() call in open(), so the attach-time ESC[I is swallowed
  // while every later user focus still reports.
  private suppressNextFocusReport = false;

  private listenerErrorEmitter = new EventEmitter<TerminalListenerError>();
  private dataEmitter = this.createPublicEmitter<string>("data");
  private controlDataEmitter = this.createPublicEmitter<Uint8Array>("control-data");
  private resizeEmitter = this.createPublicEmitter<{ cols: number; rows: number }>("resize");
  private bellEmitter = this.createPublicEmitter<void>("bell");
  private selectionChangeEmitter = this.createPublicEmitter<void>("selection-change");
  private keyEmitter = this.createPublicEmitter<IKeyEvent>("key");
  private titleChangeEmitter = this.createPublicEmitter<string>("title-change");
  private notificationEmitter = this.createPublicEmitter<ITerminalNotification>("notification");
  private notificationCloseEmitter = this.createPublicEmitter<string>("notification-close");
  private unknownSequenceEmitter = this.createPublicEmitter<IUnknownSequence>("unknown-sequence");
  private progressEmitter = this.createPublicEmitter<ITerminalProgress>("progress");
  private directoryChangeEmitter = this.createPublicEmitter<string>("directory-change");
  private scrollEmitter = this.createPublicEmitter<number>("scroll");
  private renderEmitter = this.createPublicEmitter<{ start: number; end: number }>("render");
  private cursorMoveEmitter = this.createPublicEmitter<void>("cursor-move");
  // Frame backend input emitters (no WASM encoder). The embedder forwards these
  // to the producer's structured-input path; on the WASM backend they never fire.
  private keyInputEmitter = this.createPublicEmitter<TerminalKeyInput>("terminal-key-input");
  private textInputEmitter = this.createPublicEmitter<string>("input-text");
  private sizePresentationEmitter =
    this.createPublicEmitter<TerminalSizePresentation>("size-presentation");

  private _sizeAuthority: TerminalSizeAuthority = "local";
  private _fitProposal: { cols: number; rows: number } | null = null;
  private _presentScale = 1;
  private presentOrigin = { x: 0, y: 0 };
  private _lastPresentation: TerminalSizePresentation | null = null;
  private _presentObserver?: ResizeObserver;
  private lastCanvasTransform = "";
  private lastRootOverflow = "";
  private lastRootCursor = "";
  private disposalErrors: readonly unknown[] = [];
  // Public event accessors (xterm.js compatibility)
  /**
   * Fires with the text that the terminal sends to the program: key presses and replies to queries.
   */
  public readonly onData: IEvent<string> = this.dataEmitter.event;
  /**
   * Frame backend: exact PTY bytes for terminal-generated control reports
   * such as mouse and focus events. The WASM backend emits these through the
   * xterm-compatible onData event instead.
   */
  public readonly onControlData: IEvent<Uint8Array> = this.controlDataEmitter.event;
  /** Fires after the grid size changed, with the new columns and rows. */
  public readonly onResize: IEvent<{ cols: number; rows: number }> = this.resizeEmitter.event;
  /** Fires when the grid presentation changes. See `TerminalSizePresentation`. */
  public readonly onSizePresentation: IEvent<TerminalSizePresentation> =
    this.sizePresentationEmitter.event;
  /** Fires when the program rings the bell, at most 64 times per `write()`. */
  public readonly onBell: IEvent<void> = this.bellEmitter.event;
  /** Fires when the selection changes. */
  public readonly onSelectionChange: IEvent<void> = this.selectionChangeEmitter.event;
  /** Fires for each key press, with the key and its DOM event. */
  public readonly onKey: IEvent<IKeyEvent> = this.keyEmitter.event;
  /**
   * Program-set terminal title (OSC 0/2). Fires in both backends: WASM mode
   * parses it from write(), frame mode receives it on frames. Empty string is
   * a real value (the program cleared the title). Embedders use this to drive a
   * tab/window label; embedders may leave it unwired.
   */
  public readonly onTitleChange: IEvent<string> = this.titleChangeEmitter.event;
  /**
   * Fires when the program has a message for the user (OSC 9 and OSC 777, and OSC 99 with the option
   * `kittyNotifications`). The text comes from the program: show it as text, never as HTML. Of everything
   * that a program tells the page in one `write()` (messages, progress, directories, clipboard requests and
   * resets), the newest 64 are passed on. Does not fire with the frame backend.
   */
  public readonly onNotification: IEvent<ITerminalNotification> = this.notificationEmitter.event;
  /**
   * Fires with the id of a notification that the program takes back (OSC 99), which can be closed already.
   * Needs the option `kittyNotifications`.
   */
  public readonly onNotificationClose: IEvent<string> = this.notificationCloseEmitter.event;
  /**
   * Fires for a sequence that the engine doesn't handle, for a protocol of your own. Needs the option
   * `unknownSequences`. Any program can send one, so check what it holds.
   */
  public readonly onUnknownSequence: IEvent<IUnknownSequence> = this.unknownSequenceEmitter.event;
  /**
   * Fires when the program reports progress (OSC 9;4), and with state 0 when a reset ends it. Does not
   * fire with the frame backend.
   */
  public readonly onProgress: IEvent<ITerminalProgress> = this.progressEmitter.event;
  /**
   * Fires with the URI of the working directory that the shell reports (OSC 7), for example
   * `file://host/home/me`. Does not fire with the frame backend.
   */
  public readonly onWorkingDirectoryChange: IEvent<string> = this.directoryChangeEmitter.event;
  /** Fires with the new `viewportY` when the view scrolls. */
  public readonly onScroll: IEvent<number> = this.scrollEmitter.event;
  /** Fires with the range of rows that were painted. */
  public readonly onRender: IEvent<{ start: number; end: number }> = this.renderEmitter.event;
  /** Fires when the cursor moves. */
  public readonly onCursorMove: IEvent<void> = this.cursorMoveEmitter.event;
  /** Frame backend: a key that needs encoding (forward to the producer). */
  public readonly onTerminalKeyInput: IEvent<TerminalKeyInput> = this.keyInputEmitter.event;
  /** Frame backend: literal text — printables, IME commit, wrapped paste. */
  public readonly onInputText: IEvent<string> = this.textInputEmitter.event;
  /** Reports failures thrown by public event listeners after later listeners still ran. */
  public readonly onListenerError: IEvent<TerminalListenerError> = this.listenerErrorEmitter.event;

  private isOpen = false;
  private isDisposed = false;
  private devicePixelRatioWatch?: () => void;
  /** Whether `dispose()` has been called. */
  public get disposed(): boolean {
    return this.isDisposed;
  }
  /** One coalesced animation-frame callback for all terminal paints. */
  private animationFrameId?: number;
  private renderCoordinator?: RenderCoordinator;
  private isRenderFocused = (): boolean => this._focused;
  private renderRequested = false;
  private forceScheduledRender = false;
  private renderHostVisible = true;
  private renderIntersectionVisible = true;
  private renderLayoutVisible = true;
  private renderIntersectionObserver?: IntersectionObserver;
  private renderResizeObserver?: ResizeObserver;

  private addons: ITerminalAddon[] = [];

  private customKeyEventHandler?: (event: KeyboardEvent) => boolean;

  private currentTitle: string = "";
  private progressState = 0;
  /** Requests for the clipboard, oldest first. The provider has the first one; a new list drops them. */
  private clipboardRequests: VtClipboardRequest[] = [];
  private stateTitleSubscription?: { dispose(): void };
  private stateRenderSubscription?: { dispose(): void };

  /**
   * Lines scrolled back from the bottom; zero shows the newest output. Fractional during a smooth
   * scroll.
   */
  public viewportY: number = 0; // Top line of viewport in scrollback buffer (0 = at bottom, can be fractional during smooth scroll)
  private targetViewportY: number = 0;
  private lastScrollbackLength: number = 0; // Tracks scrollback length to re-anchor/clamp viewportY when it changes (append/reflow)
  private lastScrollbackIdentity: { origin: number; epoch: number } | null = null;
  private scrollAnimationActive = false;
  private lastScrollStepTime?: number;
  private scrollSettleTimer?: ReturnType<typeof setTimeout>;
  private appScroll?: AppScrollAnimator;
  // Passive-view scale/letterbox transform; composed with the sub-row scroll offset.
  private presentTransform = "";
  private customWheelEventHandler?: (event: WheelEvent) => boolean;
  private alternateWheelLineRemainder: number = 0;
  private mouseTrackingWheelRemainderX: number = 0;
  private mouseTrackingWheelRemainderY: number = 0;
  private lastWheelTimeStamp = Number.NEGATIVE_INFINITY;
  private wheelClickTimer?: ReturnType<typeof setTimeout>;
  private cursorOverride: string | null = null;
  // Last cell reported to a mouse-tracking app with the modes and the grid it was reported
  // for, to suppress duplicate same-cell motion reports (mirrors ghostty mouse_encode's
  // last_cell). Pixel mode (1016) never dedups — it wants every sub-cell motion.
  private lastMouseReportCell: string | null = null;
  private nativeSelectionSuppressed: boolean = false;
  private lastCursorX: number = 0;
  private lastCursorY: number = 0;
  /** True while paints are paused because the container is hidden/offscreen.
   *  The first scheduled paint after it becomes visible repaints everything. */
  private paintSkippedWhileHidden = false;
  /** The container has had a layout box at least once — required before a
   *  zero-size read is trusted to mean "hidden" (jsdom never lays out). */
  private hasEverHadLayout = false;
  /** Runs while a paint waits for the program to complete its picture (mode 2026). */
  private pictureTimer?: ReturnType<typeof setTimeout>;
  private imageTimer?: ReturnType<typeof setTimeout>;
  private compactTimer?: ReturnType<typeof setTimeout>;
  /** Rows that ever entered the scrollback, and when the last ones did. */
  private historyRows = 0;
  private historyChangedAt = 0;
  /** The program took too long: paints no longer wait until it resets the mode. */
  private pictureOverdue = false;
  /** The last bytes written, one too few for a whole `PICTURE_END`: its rest may follow. */
  private pictureTail = "";

  private isDraggingScrollbar: boolean = false;
  private scrollbarDragStart: number | null = null;
  private scrollbarDragStartViewportY: number = 0;

  private scrollbarVisible: boolean = false;
  private scrollbarOpacity: number = 0;
  private scrollbarHideTimeout?: number;
  private scrollbarFade?: {
    startTime?: number;
    startOpacity: number;
    targetOpacity: number;
  };
  private readonly SCROLLBAR_HIDE_DELAY_MS = 1500;
  private readonly SCROLLBAR_FADE_DURATION_MS = 200;

  /**
   * Construct a terminal. Nothing is rendered until {@link open}.
   *
   * The backend is chosen by which option you pass:
   *  - **Frame backend** — pass `options.state` (a `FrameStateSource`, or
   *    any `IStateSource`). No WASM is loaded; frames drive the render.
   *  - **WASM backend** — pass `options.engine` (a loaded `VtEngine`, e.g. from
   *    `createWasmTerminal()` / `init()` on `@termsplit/terminal/wasm`). The VT
   *    runs in-process and `write()` feeds it raw bytes.
   *
   * There is no implicit global fallback (it would pull the WASM loader into
   * this module's import graph). Construction rejects both missing and
   * conflicting backend values.
   *
   * @param options Terminal options; see {@link ITerminalOptions}.
   */
  constructor(options: ITerminalOptions) {
    const state = options?.state ?? undefined;
    const ghostty = options?.engine ?? undefined;
    if ((state === undefined) === (ghostty === undefined)) {
      throw new TypeError(
        "Terminal requires exactly one backend: pass `state` (frames) or `engine` (WASM)",
      );
    }
    this.backend = state ? "frames" : "wasm";
    this.engine = ghostty;
    this.initialStateSource = state;

    if (
      options.renderer !== undefined &&
      options.renderer !== "canvas" &&
      options.renderer !== "webgpu"
    ) {
      throw new TypeError("renderer must be canvas or webgpu");
    }
    const baseOptions: ITerminalRuntimeOptions = {
      renderer: options.renderer ?? "canvas",
      renderCoordinator: options.renderCoordinator,
      cols: options.cols ?? 80,
      rows: options.rows ?? 24,
      cursorBlink: options.cursorBlink ?? false,
      cursorStyle: options.cursorStyle ?? "block",
      theme: options.theme ?? {},
      transparentBackground: options.transparentBackground,
      scrollback: options.scrollback ?? 10000,
      imageStorageLimit: options.imageStorageLimit ?? DEFAULT_IMAGE_STORAGE_LIMIT,
      fontSize: options.fontSize ?? 15,
      fontFamily: options.fontFamily ?? "monospace",
      stemDarkening: options.stemDarkening ?? 0,
      colorSpace: options.colorSpace ?? "srgb",
      lineHeight: options.lineHeight ?? 1,
      fontMetrics: options.fontMetrics,
      allowTransparency: options.allowTransparency ?? false,
      convertEol: options.convertEol ?? false,
      disableStdin: options.disableStdin ?? false,
      clickMovesCursor: options.clickMovesCursor ?? true,
      autoFocus: options.autoFocus ?? true,
      focusHighlight: options.focusHighlight ?? false,
      accessibilityLabel: options.accessibilityLabel ?? "Terminal input",
      screenReaderMode: options.screenReaderMode ?? false,
      smoothScrollDuration: options.smoothScrollDuration ?? 100,
      pixelScroll: options.pixelScroll ?? false,
      animateAppScroll: options.animateAppScroll ?? false,
      // Embedders supply an open handler + scheme allowlist here; undefined is
      // detection-only and never creates an implicit navigation side effect.
      urlLinks: options.urlLinks,
      onPasteImage: options.onPasteImage,
      clipboardProvider: options.clipboardProvider,
      kittyNotifications: options.kittyNotifications,
      unknownSequences: options.unknownSequences ?? 0,
      windowsPty: options.windowsPty ?? false,
      disableDefaultAddons: options.disableDefaultAddons,
    };
    validateAccessibilityLabel(baseOptions.accessibilityLabel);
    validateRenderCoordinator(baseOptions.renderCoordinator);
    validateTerminalNumericOptions(baseOptions);
    this.resolvedOptions = baseOptions;

    // Wrap in Proxy to intercept runtime changes (xterm.js compatibility)
    this.options = new Proxy(baseOptions, {
      set: (target: any, prop: string, value: any) => {
        const oldValue = target[prop];
        if (prop === "renderCoordinator") {
          validateRenderCoordinator(value);
          if (this.isOpen && value !== oldValue)
            throw new TypeError("renderCoordinator is selected at open()");
        }
        if (prop === "renderer") {
          if (value !== "canvas" && value !== "webgpu")
            throw new TypeError("renderer must be canvas or webgpu");
          if (this.isOpen && value !== oldValue)
            throw new TypeError("renderer is selected at open()");
        }
        const candidate = { ...target, [prop]: value } as NumericTerminalOptions;
        validateTerminalNumericOptionMutation(prop, candidate);
        if (prop === "accessibilityLabel") validateAccessibilityLabel(value);
        target[prop] = value;

        try {
          if (this.isOpen) {
            this.handleOptionChange(prop, value, oldValue);
          } else if (prop === "cols" || prop === "rows") {
            this[prop] = value;
          }
        } catch (error) {
          target[prop] = oldValue;
          throw error;
        }

        return true;
      },
    });

    this.cols = this.options.cols;
    this.rows = this.options.rows;

    this.buffer = this.buffers = new BufferNamespace(this);
  }

  /**
   * Handle runtime option changes (called when options are modified after terminal is open)
   * This enables xterm.js compatibility where options can be changed at runtime
   */
  private handleOptionChange(key: string, newValue: any, oldValue: any): void {
    if (newValue === oldValue) return;

    switch (key) {
      case "disableStdin":
      case "clickMovesCursor":
        // Read at every key and click.
        break;

      case "cursorBlink":
      case "cursorStyle":
        if (this.renderer) {
          this.renderer.setCursorStyle(this.options.cursorStyle);
          this.renderer.setCursorBlink(this.options.cursorBlink);
        }
        break;

      case "theme":
        this.wasmTerm?.setColors(this.engineColors());
        this.renderer?.setTheme(this.options.theme);
        this.appScroll?.resetOverlay();
        this.updateFocusHighlight();
        // Programs can ask to hear of a change between a dark and a light theme.
        this.processTerminalResponses();
        break;

      case "allowTransparency":
        this.renderer?.setAllowTransparency(this.options.allowTransparency);
        this.appScroll?.resetOverlay();
        break;

      case "clipboardProvider":
        this.clipboardRequests = [];
        if (this.wasmTerm) this.allowClipboard(this.wasmTerm);
        break;

      case "windowsPty":
        this.wasmTerm?.setWindowsPty(this.options.windowsPty === true);
        break;

      case "kittyNotifications":
      case "unknownSequences":
        if (this.wasmTerm) this.reportEvents(this.wasmTerm);
        break;

      case "fontSize":
        if (this.renderer) {
          this.renderer.setFontSize(this.options.fontSize);
          this.handleFontChange();
        }
        break;

      case "fontFamily":
        if (this.renderer) {
          this.renderer.setFontFamily(this.options.fontFamily);
          this.handleFontChange();
        }
        break;

      case "stemDarkening":
        this.renderer?.setStemDarkening(this.options.stemDarkening);
        break;

      case "fontMetrics":
        if (this.renderer) {
          this.renderer.setFontMetrics(this.options.fontMetrics);
          this.handleFontChange();
        }
        break;

      case "lineHeight":
        if (this.renderer) {
          this.renderer.setLineHeight(this.options.lineHeight);
          this.handleFontChange();
        }
        break;

      case "accessibilityLabel":
        this.textarea?.setAttribute("aria-label", this.options.accessibilityLabel);
        break;

      case "screenReaderMode":
        this.setScreenReaderMode(this.options.screenReaderMode);
        break;

      case "focusHighlight":
        this.updateFocusHighlight();
        break;

      case "pixelScroll":
        // Turning it off lands a between-rows view on a whole row.
        this.snapViewportToRow();
        this.scheduleRender(true);
        break;

      case "animateAppScroll":
        this.appScroll?.finish();
        this.scheduleRender(true);
        break;

      case "cols":
      case "rows":
        this.resize(this.options.cols, this.options.rows);
        break;
    }
  }

  private setScreenReaderMode(enabled: boolean): void {
    if (!enabled) {
      this.screenReaderRenderListener?.dispose();
      this.screenReaderRenderListener = null;
      this.screenReaderMirror?.dispose();
      this.screenReaderMirror = null;
      return;
    }
    if (this.screenReaderMirror || !this.element) return;
    this.screenReaderMirror = new ScreenReaderMirror(
      this.element.ownerDocument,
      this.element,
      () => this.readVisibleRows(),
      () => this.readVisibleTopRow(),
    );
    this.screenReaderRenderListener = this.onRender(() => this.screenReaderMirror?.requestSync());
  }

  /** Buffer row at the top of the view. The alternate screen has no history. */
  private readVisibleTopRow(): number {
    if (this._state?.isAlternateScreen()) return 0;
    const origin =
      this._state?.getScrollbackIdentity?.()?.origin ?? this.wasmTerm?.getFirstRow() ?? 0;
    return origin + this.getScrollbackLength() - Math.floor(this.viewportY);
  }

  /** Text of the rows on screen, top to bottom; scrolled-back views read the scrollback. */
  private readVisibleRows(): string[] {
    const buffer = this.buffer.active;
    const rows: string[] = [];
    // A frame can bring another size than the one the host asked for.
    const count = this.renderer?.gridSize.rows ?? this.rows;
    for (let y = 0; y < count; y++) {
      rows.push(buffer.getLine(buffer.viewportY + y)?.translateToString(true) ?? "");
    }
    return rows;
  }

  /**
   * Handle font changes (fontSize or fontFamily)
   * Updates canvas size to match new font metrics and forces a full re-render
   */
  private handleFontChange(): void {
    if (!this.renderer || !this._state || !this.canvas) return;

    // Clear any active selection since pixel positions have changed
    if (this.selectionManager) {
      this.selectionManager.clearSelection();
    }

    this.renderer.resize(this.cols, this.rows);
    this.scheduleRender(true);
    this.syncCellSize();
    this.processTerminalResponses();
  }

  /** Tells the engine how large the renderer draws a cell, for programs that ask for pixels. */
  private syncCellSize(): void {
    if (this.renderer)
      this.wasmTerm?.setCellSize(this.renderer.charWidth, this.renderer.charHeight);
  }

  /**
   * Parse a CSS color string to 0xRRGGBB format.
   * Returns `undefined` if the color is omitted or invalid so the VT engine
   * keeps its default color rather than substituting black (`0x000000`).
   */
  private parseColorToHex(color?: string): number | undefined {
    if (!color) return undefined;

    if (color.startsWith("#")) {
      let hex = color.slice(1);
      if (hex.length === 3) {
        hex = hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2];
      }
      if (!/^[0-9a-fA-F]{6}$/.test(hex)) return undefined;
      const value = Number.parseInt(hex, 16);
      return Number.isNaN(value) ? undefined : value;
    }

    const match = color.match(/rgb\((\d+),\s*(\d+),\s*(\d+)\)/);
    if (match) {
      const r = Number.parseInt(match[1], 10);
      const g = Number.parseInt(match[2], 10);
      const b = Number.parseInt(match[3], 10);
      if (r > 255 || g > 255 || b > 255) return undefined;
      return (r << 16) | (g << 8) | b;
    }

    return undefined;
  }

  /** The colors of the theme that the engine needs: programs ask for them, and cells carry them. */
  private engineColors(): VtTerminalColors {
    const theme = this.options.theme;

    // Palette order: black, red, green, yellow, blue, magenta, cyan, white,
    //        brightBlack, brightRed, brightGreen, brightYellow, brightBlue, brightMagenta, brightCyan, brightWhite
    const palette: (number | undefined)[] = [
      this.parseColorToHex(theme?.black),
      this.parseColorToHex(theme?.red),
      this.parseColorToHex(theme?.green),
      this.parseColorToHex(theme?.yellow),
      this.parseColorToHex(theme?.blue),
      this.parseColorToHex(theme?.magenta),
      this.parseColorToHex(theme?.cyan),
      this.parseColorToHex(theme?.white),
      this.parseColorToHex(theme?.brightBlack),
      this.parseColorToHex(theme?.brightRed),
      this.parseColorToHex(theme?.brightGreen),
      this.parseColorToHex(theme?.brightYellow),
      this.parseColorToHex(theme?.brightBlue),
      this.parseColorToHex(theme?.brightMagenta),
      this.parseColorToHex(theme?.brightCyan),
      this.parseColorToHex(theme?.brightWhite),
    ];

    return {
      fgColor: this.parseColorToHex(theme?.foreground ?? DEFAULT_THEME.foreground),
      bgColor: this.parseColorToHex(theme?.background ?? DEFAULT_THEME.background),
      cursorColor: this.parseColorToHex(theme?.cursor ?? DEFAULT_THEME.cursor),
      palette: palette.some((entry) => entry !== undefined) ? palette : undefined,
    };
  }

  private createEngineTerminal(): VtTerminal {
    const vt = this.engine!.createTerminal(this.cols, this.rows, {
      scrollbackLimit: this.options.scrollback,
      imageStorageLimit: this.options.imageStorageLimit,
      ...this.engineColors(),
    });
    this.allowClipboard(vt);
    this.reportEvents(vt);
    vt.setWindowsPty(this.options.windowsPty === true);
    return vt;
  }

  private reportEvents(vt: VtTerminal): void {
    vt.setReportedEvents({
      notifications: this.options.kittyNotifications,
      unknownSequences: this.options.unknownSequences,
    });
  }

  private allowClipboard(vt: VtTerminal): void {
    const provider = this.options.clipboardProvider;
    vt.setClipboardAccess({
      write: typeof provider?.writeText === "function",
      read: typeof provider?.readText === "function",
    });
  }

  private subscribeToStateSource(): void {
    this.stateTitleSubscription?.dispose();
    this.stateRenderSubscription?.dispose();
    this.stateTitleSubscription = undefined;
    this.stateRenderSubscription = undefined;
    if (!this._state) return;

    this.stateTitleSubscription = this._state.onTitleChange?.((title) => {
      if (title !== this.currentTitle) {
        this.currentTitle = title;
        this.titleChangeEmitter.fire(title);
      }
    });

    // The general invalidation event covers frames plus async visual work, such as image
    // decode and scrollback page residency. A source written in JavaScript may lack it.
    if (typeof this._state.onRenderInvalidated !== "function") {
      throw new TypeError(
        "Terminal state source must implement onRenderInvalidated(listener) for event-driven rendering",
      );
    }
    this.stateRenderSubscription = this._state.onRenderInvalidated(() => {
      this.buffers._announceActive();
      this.scheduleRender();
    });
  }

  /**
   * Mount the terminal into a parent element and start render scheduling.
   *
   * Creates the canvas, renderer, input handler, selection, search, and the
   * built-in link providers, then begins rendering. Call once; throws if the
   * terminal is already open, or if neither a state source (`options.state`)
   * nor a WASM instance (`options.engine`) was provided to the constructor.
   *
   * On the frame backend, the canvas stays blank until the first frame is
   * applied via the state source's `onFrame()`.
   *
   * @param parent The container element to render into.
   */
  open(parent: HTMLElement): void {
    if (this.isOpen) {
      throw new Error("Terminal is already open");
    }
    if (this.isDisposed) {
      throw new Error("Terminal has been disposed");
    }

    this._hostElement = parent;
    this.isOpen = true;

    try {
      const document = parent.ownerDocument;
      const root = document.createElement("div");
      root.dataset.termsplitTerminalRoot = "";
      root.style.position = "relative";
      root.style.display = "block";
      root.style.width = "100%";
      root.style.height = "100%";
      root.style.userSelect = "none";
      root.style.webkitUserSelect = "none";
      root.draggable = false;
      parent.appendChild(root);
      this.element = root;
      this.updateFocusHighlight();

      // Wire the renderer-facing state source. In frame mode a state source is
      // supplied and drives the renderer; the per-pane WASM VT is never read or
      // written, so we don't allocate it (saves WASM memory per pane). In WASM
      // mode we create the VT and wrap it. Note: the WASM *module* (KeyEncoder,
      // used by InputHandler) is initialised separately and is unaffected here.
      if (this.backend === "frames") {
        this._state = this.initialStateSource!;
      } else {
        this.wasmTerm = this.createEngineTerminal();
        this._state = this.engine!.wrapStateSource(this.wasmTerm);
      }
      this.applyCssCursor();

      this.subscribeToStateSource();

      this.canvas = document.createElement("canvas");
      this.canvas.setAttribute("aria-hidden", "true");
      this.canvas.style.display = "block";
      this.canvas.style.userSelect = "none";
      this.canvas.style.webkitUserSelect = "none";
      this.canvas.style.touchAction = "none";
      this.canvas.draggable = false;
      root.appendChild(this.canvas);

      // The textarea is the one intentional focus, input, clipboard, and
      // accessibility surface. Its events bubble through the owned root.
      this.textarea = document.createElement("textarea");
      this.textarea.setAttribute("autocorrect", "off");
      this.textarea.setAttribute("autocapitalize", "off");
      this.textarea.setAttribute("spellcheck", "false");
      this.textarea.setAttribute("inputmode", "text");
      this.textarea.setAttribute("enterkeyhint", "enter");
      this.textarea.setAttribute("tabindex", "0"); // Allow focus for mobile keyboard
      this.textarea.setAttribute("aria-label", this.options.accessibilityLabel);
      this.textarea.setAttribute("aria-multiline", "true");
      this.textarea.style.position = "absolute";
      this.textarea.style.left = "0";
      this.textarea.style.top = "0";
      this.textarea.style.width = "1px";
      this.textarea.style.height = "1px";
      // iOS zooms focused form controls whose computed font is below 16px,
      // even when the control is visually hidden.
      this.textarea.style.fontSize = "16px";
      this.textarea.style.padding = "0";
      this.textarea.style.border = "none";
      this.textarea.style.margin = "0";
      this.textarea.style.opacity = "0";
      this.textarea.style.clipPath = "inset(50%)";
      // WKWebView paints the native caret ignoring the textarea's opacity, and
      // the clip above is defeated when container padding offsets the textarea —
      // leaking a phantom blinking cursor down the pane's left edge. caret-color
      // suppresses it regardless of clip or position.
      this.textarea.style.caretColor = "transparent";
      this.textarea.style.userSelect = "text";
      this.textarea.style.webkitUserSelect = "text";
      this.textarea.style.overflow = "hidden";
      this.textarea.style.whiteSpace = "nowrap";
      this.textarea.style.resize = "none";
      this.textarea.style.pointerEvents = "none";
      root.appendChild(this.textarea);

      // Focus textarea on interaction - preventDefault before focus
      const textarea = this.textarea;
      this.canvas.addEventListener("mousedown", (ev) => {
        ev.preventDefault();
        if (this.nativeSelectionSuppressed) return;
        textarea.focus({ preventScroll: true });
      });
      // Mobile: touchend with preventDefault to suppress iOS caret. A touch that
      // has become a scroll cannot be cancelled, and browsers log an error if asked.
      this.canvas.addEventListener("touchend", (ev) => {
        if (ev.cancelable) ev.preventDefault();
        if (this.nativeSelectionSuppressed || this.touchDragged) return;
        textarea.focus({ preventScroll: true });
      });
      // IME candidate windows open next to the textarea, so it moves to the caret for the
      // length of a composition and returns to its corner afterwards.
      textarea.addEventListener("compositionstart", () => {
        if (!this.options.disableStdin) this.scrollToCursorOnInput();
        this.showComposition(textarea, "");
      });
      textarea.addEventListener("compositionupdate", (ev) =>
        this.showComposition(textarea, ev.data),
      );
      textarea.addEventListener("compositionend", () => {
        textarea.style.left = "0";
        textarea.style.top = "0";
        this.compositionView?.remove();
        this.compositionView = undefined;
      });

      const Renderer = this.options.renderer === "webgpu" ? WebGPURenderer : CanvasRenderer;
      this.renderCoordinator = this.options.renderCoordinator || undefined;
      this.renderer = new Renderer(this.canvas, {
        fontSize: this.options.fontSize,
        fontFamily: this.options.fontFamily,
        stemDarkening: this.options.stemDarkening,
        colorSpace: this.options.colorSpace,
        lineHeight: this.options.lineHeight,
        fontMetrics: this.options.fontMetrics,
        cursorStyle: this.options.cursorStyle,
        cursorBlink: this.options.cursorBlink,
        theme: this.options.theme,
        transparentBackground: this.options.transparentBackground,
        allowTransparency: this.options.allowTransparency,
        onRequestRender: () => this.scheduleRender(),
      });

      // Canvas keeps its independent scheduling unless explicitly opted in.
      // Acquire the shared policy only once WebGPU is actually available; a
      // browser that cannot acquire a device retains the Canvas baseline.
      const renderer = this.renderer;
      if (renderer instanceof WebGPURenderer && this.options.renderCoordinator === undefined) {
        void renderer.ready.then(
          (ready) => {
            if (!ready || this.isDisposed || !this.isOpen || this.renderer !== renderer) return;
            this.cancelPendingPaint();
            this.renderCoordinator = getSharedRenderCoordinator();
            if (this.renderRequested || this.hasActiveVisualAnimation()) this.scheduleRender();
          },
          () => {
            // An acquisition failure keeps the independent Canvas policy.
          },
        );
      }

      // Frame-adoption resizes bypass Terminal.resize entirely; the renderer
      // callback keeps the scaled presentation in step with the true grid.
      this.renderer.onGridResize = () => this.updateGridPresentation();
      const view = this.canvas.ownerDocument.defaultView;
      if (view) this.watchDevicePixelRatio(view);
      const canvas = this.canvas;
      this.appScroll = new AppScrollAnimator({
        root,
        canvas,
        rendererOptions: () => ({
          fontSize: this.options.fontSize,
          fontFamily: this.options.fontFamily,
          stemDarkening: this.options.stemDarkening,
          colorSpace: this.options.colorSpace,
          lineHeight: this.options.lineHeight,
          fontMetrics: this.options.fontMetrics,
          theme: this.options.theme,
          transparentBackground: this.options.transparentBackground,
          allowTransparency: this.options.allowTransparency,
        }),
        cellSize: () => this.renderer!.getMetrics(),
        durationMs: () =>
          this.options.animateAppScroll ? this.options.smoothScrollDuration || 100 : 0,
        requestFrame: () => this.scheduleRender(),
      });
      if (typeof ResizeObserver !== "undefined") {
        this._presentObserver = new ResizeObserver(() => {
          if (this._sizeAuthority === "remote") this.updateGridPresentation();
        });
        this._presentObserver.observe(root);
      }

      // The listeners of `onSizePresentation`, `onScroll` and `onRender` run inside this method and
      // may dispose the terminal.
      this.renderer.resize(this.cols, this.rows);
      if (this.isDisposed) return;

      // Apply any focus state set before the renderer existed.
      this.renderer.setFocused(this._focused);
      this.renderer.setRenderVisible(this.renderHostVisible);

      // Frame backend (no local engine): emit structured key events + literal text for the
      // producer to encode/write; both gated on disableStdin (mirrors the onData gate). WASM
      // backend: encode locally and emit via onData.
      const frameBackend = this.backend === "frames";
      this.inputHandler = new InputHandler(
        this.engine ?? null,
        this.textarea,
        (data: string) => {
          if (this.options.disableStdin) {
            return;
          }
          this.scrollToCursorOnInput();
          this.dataEmitter.fire(data);
        },
        () => {
          this.bellEmitter.fire();
        },
        (keyEvent: IKeyEvent) => {
          this.keyEmitter.fire(keyEvent);
        },
        (event) => (this.customKeyEventHandler?.(event) ?? true) && !this.scrollByKey(event),
        () => this._state?.getKeyOptions?.() ?? 0,
        // Bracketed-paste-aware sink: paste() wraps with \x1b[200~/201~ when
        // DEC mode 2004 is set, raw otherwise.
        (text: string) => this.paste(text),
        frameBackend
          ? (ev: TerminalKeyInput) => {
              if (this.options.disableStdin) return;
              this.scrollToCursorOnInput();
              this.keyInputEmitter.fire(ev);
            }
          : undefined,
        frameBackend
          ? (text: string) => {
              if (this.options.disableStdin) return;
              this.scrollToCursorOnInput();
              this.textInputEmitter.fire(text);
            }
          : undefined,
        // Live Kitty keyboard flags accessor across both frames and WASM
        // backends so classifyKey stays synchronized with negotiated Kitty
        // enhancement levels.
        () => this._state?.getKittyFlags?.() ?? 0,
        // Copy-chord gate: Ctrl+Shift+C is claimed for copy only while a
        // selection exists; otherwise the chord goes to the application.
        () => this.hasSelection(),
        this.options.onPasteImage
          ? (file: File | null) => {
              if (!this.options.disableStdin) this.options.onPasteImage?.(file);
            }
          : undefined,
        () => this.selectionManager?.copySelection(),
      );

      // Pass the renderer-facing state source (not the WASM terminal) so selection and copy
      // read the same buffer the renderer shows. In frame mode the WASM terminal is blank.
      this.selectionManager = new SelectionManager(
        this,
        this.renderer,
        this._state!,
        this.textarea,
        () => this.scheduleRender(),
        // The SelectionManager stages copy/context-menu text in the same
        // hidden textarea the InputHandler mirrors for soft-keyboard diffing;
        // resync the mirror after each of its programmatic writes.
        () => this.inputHandler?.notifyExternalTextareaWrite(),
        ({ col, absoluteRow }) => {
          const vt = this.wasmTerm;
          if (!vt || !this.options.clickMovesCursor || this.options.disableStdin) return;
          const keys = vt.promptClick({ row: vt.getFirstRow() + absoluteRow, column: col });
          if (keys) this.dataEmitter.fire(keys);
        },
      );

      this.renderer.setSelectionManager(this.selectionManager);

      this.selectionManager.onSelectionChange(() => {
        this.selectionChangeEmitter.fire();
      });

      // Link detection (detector, providers, hover/click handling, cache
      // invalidation) lives in LinkAddon, loaded by loadDefaultAddons() below.

      // Setup mouse event handling for mouse-report + scrollbar drag. The link
      // hover/click listeners are owned by LinkAddon (it adds its own mousemove/
      // mouseleave/click on the same element).
      // Use capture phase to intercept scrollbar clicks before SelectionManager
      root.addEventListener("mousedown", this.handleMouseDown, { capture: true });
      root.addEventListener("mousemove", this.handleMouseMove);

      // Setup document-level mouseup for scrollbar drag (so drag works even outside canvas)
      document.addEventListener("mouseup", this.handleMouseUp);

      // Use capture phase to ensure we get the event before browser scrolling
      root.addEventListener("wheel", this.handleWheel, { passive: false, capture: true });
      root.addEventListener("touchstart", this.handleTouchStart, { passive: true });
      root.addEventListener("touchmove", this.handleTouchMove, { passive: false });

      // DECSET 1004 focus reporting. focusin/focusout BUBBLE (focus/blur do not),
      // so a focus landing on the hidden textarea (focused by the canvas mousedown
      // handler) propagates up to the renderer-owned root and is observed.
      this.focusInListener = () => {
        this.hasDomFocus = true;
        this.updateFocusHighlight();
        this.handleFocusReport(true);
      };
      this.focusOutListener = (event) => {
        const next = event.relatedTarget;
        const NodeCtor = root.ownerDocument.defaultView?.Node;
        if (NodeCtor && next instanceof NodeCtor && root.contains(next)) return;
        this.hasDomFocus = false;
        this.updateFocusHighlight();
        this.handleFocusReport(false);
      };
      root.addEventListener("focusin", this.focusInListener);
      root.addEventListener("focusout", this.focusOutListener);
      this.setScreenReaderMode(this.options.screenReaderMode);

      // A frame source can show the alternate screen already.
      this.buffers._announceActive();
      if (this.isDisposed) return;

      // Paint once synchronously so open() returns with a complete canvas, then
      // switch to explicit invalidations. No idle animation frame is retained.
      this.forceScheduledRender = false;
      if (this.renderHostVisible) this.performRender(true);
      else this.pauseScheduledPaint();
      if (this.isDisposed) return;
      this.observeRenderVisibility(parent);

      // Addons loaded BEFORE open() ran activate() with no element, so any
      // element-bound listeners (e.g. LinkAddon hover/click) were skipped. Bind
      // them now that the element exists. Default addons are loaded just below —
      // after the element exists — so they bind during their own activate().
      for (const addon of this.addons) {
        (addon as { reattach?: (el: HTMLElement) => void }).reattach?.(root);
      }

      this.loadDefaultAddons();

      // The host asked for this focus, not the user: suppress the DECSET 1004 report of it.
      if (this.options.autoFocus) {
        this.suppressNextFocusReport = true;
        this.focus(); // focusin (sync, or the delayed retry) -> handleFocusReport swallows it
        // Disarm AFTER focus()'s delayed retry (queued above, so it runs
        // first): when the synchronous focus fails, the retry's focusin must
        // still be swallowed. handleFocusReport self-disarms on the swallow;
        // this timer only cleans up when neither attempt landed.
        setTimeout(() => {
          this.suppressNextFocusReport = false;
        }, 0);
      }
    } catch (error) {
      this.isOpen = false;
      const cleanupErrors: unknown[] = [];
      this.disposeAddons(cleanupErrors);
      this.cleanupComponents(cleanupErrors);
      if (cleanupErrors.length > 0) {
        throw new AggregateError(
          [error, ...cleanupErrors],
          "Failed to open terminal and clean up the partial mount",
        );
      }
      const message = error instanceof Error ? error.message : String(error);
      const wrapped = new Error(`Failed to open terminal: ${message}`);
      (wrapped as Error & { cause?: unknown }).cause = error;
      throw wrapped;
    }
  }

  /** Move the one renderer-owned root to a new host without touching either host's content. */
  reattach(container: HTMLElement): void {
    if (this.isDisposed) {
      throw new Error("Terminal has been disposed");
    }
    const root = this.element;
    if (!root) {
      this.open(container);
      return;
    }
    if (this._hostElement === container) return;
    if (root.ownerDocument !== container.ownerDocument) {
      throw new Error("Terminal cannot be reattached across documents");
    }

    container.appendChild(root);
    this._hostElement = container;
    this.applyCssCursor();
    this.observeRenderVisibility(container);
    this.scheduleRender(true);
  }

  /**
   * Writes program output to the terminal. The optional callback runs after the output is parsed. A
   * string is encoded as UTF-8, and with `convertEol` each LF becomes CRLF. The call returns after
   * parsing, so a large write blocks the page for that time. The terminal paints later, but a picture
   * in synchronized output (mode 2026) that a paint already waits for is painted as soon as the
   * output completes it, inside this call.
   */
  write(data: string | Uint8Array, callback?: () => void): void {
    this.assertOpen();

    if (this.options.convertEol && typeof data === "string") {
      data = data.replace(/\n/g, "\r\n");
    }

    this.writeInternal(data, callback);
  }

  private writeInternal(data: string | Uint8Array, callback?: () => void): void {
    // Note: We intentionally do NOT clear selection on write - most modern terminals
    // preserve selection when new data arrives. Selection is cleared by user actions
    // like clicking or typing, not by incoming data.

    // Frame mode receives output as FrameUpdate values. Pretending write()
    // succeeded loses both the bytes and its completion callback, so reject the
    // unsupported direction explicitly.
    if (this.backend === "frames") throw this.unsupportedFrameOperation("write");
    const vt = this.wasmTerm;
    if (!vt) throw new Error("Terminal WASM backend is not initialized");
    this.syncCellSize();

    // The engine refuses one call above its input limit. Responses are read after
    // each piece, so their queue stays bounded however large the write is.
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
    // A paint that waits for a picture has to come before the output of the next one.
    const end =
      this.pictureTimer === undefined && !this.pictureOverdue
        ? 0
        : pictureEnd(this.pictureTail, bytes);
    if (end > 0 && end < bytes.byteLength) {
      this.writeInternal(bytes.subarray(0, end));
      if (this.wasmTerm === vt) this.writeInternal(bytes.subarray(end), callback);
      return;
    }
    const tailLength = PICTURE_END.length - 1;
    this.pictureTail = (this.pictureTail + latin1.decode(bytes.subarray(-tailLength))).slice(
      -tailLength,
    );
    let offset = 0;
    do {
      vt.write(bytes.subarray(offset, offset + WASM_WRITE_CHUNK_BYTES));
      offset += WASM_WRITE_CHUNK_BYTES;

      // Process any responses generated by the terminal (e.g., DSR cursor position)
      // These need to be sent back to the PTY via onData
      this.processTerminalResponses();
      if (this.wasmTerm !== vt) return;
    } while (offset < bytes.byteLength);

    // Drain typed BEL and OSC 0/2 title effects emitted by the VT parser so
    // OSC terminators never trigger bells and chunk-split or Uint8Array titles work.
    // Re-check `this.wasmTerm === vt` after each listener in case a callback
    // disposes or resets the terminal mid-write.
    const bellCount = Math.min(vt.takeBellCount(), 64);
    if (bellCount > 0 && this.bellEmitter.hasListeners) {
      for (let i = 0; i < bellCount; i++) {
        this.bellEmitter.fire();
        if (this.wasmTerm !== vt) return;
      }
    }
    for (let title = vt.takeTitle(); title !== null; title = vt.takeTitle()) {
      if (title !== this.currentTitle) {
        this.currentTitle = title;
        this.titleChangeEmitter.fire(title);
        if (this.wasmTerm !== vt) return;
      }
    }
    for (let event = vt.takeEvent(); event !== null; event = vt.takeEvent()) {
      this.passOn(event);
      if (this.wasmTerm !== vt) return;
    }

    this.buffers._announceActive();
    if (this.wasmTerm !== vt) return;

    this.searchAddon?.followRows();
    if (this.wasmTerm !== vt) return;

    // WASM-mode write() is the content-change signal for the link cache. Frame mode
    // invalidates via frames instead.
    this.linkAddon?.invalidateFromDirty(true, []);

    // Auto-scroll to bottom on new output (xterm.js behavior)
    if (this.viewportY !== 0) {
      this.scrollToBottom();
    }

    // The alternate screen has none and counts its own rows.
    const kept = vt.getScrollbackLength();
    if (kept > 0) {
      const historyRows = vt.getFirstRow() + kept;
      if (historyRows > this.historyRows) this.waitToCompact();
      this.historyRows = historyRows;
    }
    this.scheduleRender();
    if ((this.pictureTimer !== undefined || end > 0) && !this.waitsForPicture()) {
      this.cancelPendingPaint();
      this.flushScheduledRender(performance.now());
    }
    if (callback) {
      requestAnimationFrame(callback);
    }
  }

  private passOn(event: VtTerminalEvent): void {
    switch (event.type) {
      case "notification":
        this.notificationEmitter.fire({
          title: event.title,
          body: event.body,
          ...(event.kitty && { kitty: event.kitty }),
        });
        break;
      case "notification-close":
        this.notificationCloseEmitter.fire(event.id);
        break;
      case "unknown-sequence": {
        const { kind, content, truncated, terminator } = event;
        this.unknownSequenceEmitter.fire({ kind, content, truncated, terminator });
        break;
      }
      case "progress":
        if (event.state === 0 && this.progressState === 0) break;
        this.progressState = event.state;
        this.progressEmitter.fire({ state: event.state, value: event.value });
        break;
      case "directory":
        this.directoryChangeEmitter.fire(event.uri);
        break;
      case "clipboard-write":
      case "clipboard-read":
        this.queueClipboardRequest(event);
        break;
    }
  }

  /** A text takes the place of one that still waits for the same selection. */
  private queueClipboardRequest(request: VtClipboardRequest): void {
    const requests = this.clipboardRequests;
    const write = request.type === "clipboard-write";
    const older = requests.findIndex(
      (other, i) =>
        i > 0 && write && other.type === request.type && other.selection === request.selection,
    );
    if (older > 0) {
      requests[older] = request;
    } else if (write || requests.length < MAX_CLIPBOARD_REQUESTS) {
      requests.push(request);
      if (requests.length === 1) void this.runClipboardRequests();
    }
  }

  private async askClipboard<T>(
    ask: (provider: IClipboardProvider) => T | Promise<T>,
  ): Promise<T | undefined> {
    const provider = this.options.clipboardProvider;
    try {
      return provider && (await ask(provider));
    } catch (error) {
      if (this.isDisposed) return undefined;
      console.error("[Terminal] clipboard provider failed", error);
      this.listenerErrorEmitter.fire({ event: "clipboard", error });
      return undefined;
    }
  }

  /** One at a time: the last text has to win, and a program tells the answers apart by their order. */
  private async runClipboardRequests(): Promise<void> {
    const requests = this.clipboardRequests;
    while (this.clipboardRequests === requests && requests.length > 0) {
      const [request] = requests;
      const text = await this.askClipboard((provider) =>
        request.type === "clipboard-write"
          ? provider.writeText?.(request.selection, request.text)
          : provider.readText?.(request.selection),
      );
      if (this.clipboardRequests !== requests || !this.wasmTerm) return;
      requests.shift();
      if (request.type === "clipboard-write") continue;
      this.wasmTerm.answerClipboard(request, typeof text === "string" ? text : "");
      this.processTerminalResponses();
    }
  }

  /**
   * Tells the program that the user clicked on its notification, when `kitty.reportClick` asks for it. `button`
   * is the number of the button, or 0 for the notification itself. Don't call it when the program has ended:
   * the shell would take the answer as typed.
   */
  notificationActivated(id: string, button = 0): void {
    this.wasmTerm?.notificationActivated(id, button);
    this.processTerminalResponses();
  }

  /**
   * Tells the program that its notification is gone, for whatever reason, when `kitty.reportClose` asks for
   * it. One that another with the same id replaced isn't gone. Don't call it when the program has ended.
   */
  notificationClosed(id: string): void {
    this.wasmTerm?.notificationClosed(id);
    this.processTerminalResponses();
  }

  /** Same as `write()`, followed by CRLF. */
  writeln(data: string | Uint8Array, callback?: () => void): void {
    if (typeof data === "string") {
      this.write(data + "\r\n", callback);
    } else {
      const newData = new Uint8Array(data.length + 2);
      newData.set(data);
      newData[data.length] = 0x0d;
      newData[data.length + 1] = 0x0a;
      this.write(newData, callback);
    }
  }

  /**
   * Paste text into terminal (triggers bracketed paste if supported)
   */
  paste(data: string): void {
    this.assertOpen();

    if (this.options.disableStdin) {
      return;
    }

    // Wrap with bracketed-paste markers when DEC mode 2004 is active (read from the frame
    // mode bits). Frame backend: route the (already-wrapped) bytes through the text emitter
    // so paste shares the keystroke funnel in the actor FIFO. WASM backend: emit via onData.
    const bracketed = this._state!.hasBracketedPaste();
    // Without bracketed paste, a line feed is sent as a carriage return, as xterm and libghostty do.
    const safe = data.replace(UNSAFE_PASTE_CHARS, " ");
    const sanitized = bracketed ? safe : safe.replace(/\n/g, "\r");
    const out = bracketed ? "\x1b[200~" + sanitized + "\x1b[201~" : sanitized;
    if (this.backend === "frames") {
      this.textInputEmitter.fire(out);
    } else {
      this.dataEmitter.fire(out);
    }
  }

  /**
   * Input data into terminal (as if typed by user)
   *
   * @param data - Data to input
   * @param wasUserInput - If true, emits input to the active backend (default:
   * false for compatibility with callers that use input() as a local write)
   */
  input(data: string, wasUserInput: boolean = false): void {
    this.assertOpen();

    if (this.options.disableStdin) {
      return;
    }

    if (wasUserInput) {
      this.scrollToCursorOnInput();
      if (this.backend === "frames") {
        this.textInputEmitter.fire(data);
      } else {
        this.dataEmitter.fire(data);
      }
    } else {
      this.write(data);
    }
  }

  /**
   * Sets the grid to `cols` by `rows`. With the remote size authority the size is only proposed;
   * see `sizeAuthority`.
   */
  resize(cols: number, rows: number): void {
    this.assertOpen();
    validateGridDimensions(cols, rows, "Terminal.resize");
    this.renderer!.validateResize(cols, rows);

    if (this._sizeAuthority === "remote") {
      // Another device owns the session size. Record the local fit as a
      // proposal (hosts read it for claims and mismatch chips) and refresh
      // the scaled presentation — never mutate the shared grid from here.
      this._fitProposal = { cols, rows };
      this.updateGridPresentation();
      return;
    }

    if (cols === this.cols && rows === this.rows) {
      return;
    }

    // Resize the WASM terminal (WASM mode only). In frame mode the authoritative
    // resize goes to the producer; there is no local VT. The engine can refuse the
    // size, so it comes before anything here changes.
    this.syncCellSize();
    const report = this.wasmTerm ? this.resizeEngine(this.wasmTerm, cols, rows) : undefined;
    // It wrote the rows of the scrollback anew, and there can be fewer of them now.
    if (this.historyRows > 0) {
      this.historyRows = 1;
      this.waitToCompact();
    }
    this.resolvedOptions.cols = cols;
    this.resolvedOptions.rows = rows;
    this.cols = cols;
    this.rows = rows;
    if (!this.wasmTerm) {
      (this._state as IStateSource & { resize?: (cols: number, rows: number) => void })?.resize?.(
        cols,
        rows,
      );
    }

    this.renderer!.resize(cols, rows);

    report?.();
    if (this.isDisposed) return;
    this.resizeEmitter.fire({ cols, rows });
    this.scheduleRender(true);
    // After the host heard of it, so that the PTY has the size that the program reads.
    this.processTerminalResponses();
  }

  /**
   * Keeps the selection on its text, and the first row of a view that is scrolled back. Returns what tells
   * the listeners of both, who can dispose the terminal.
   */
  private resizeEngine(vt: VtTerminal, cols: number, rows: number): () => void {
    this.reconcileViewportForScrollback();
    const part = this.viewportY % 1;
    const top: BufferPoint = {
      row: vt.getFirstRow() + vt.getScrollbackLength() - Math.floor(this.viewportY),
      column: 0,
    };
    const points = this.viewportY > 0 ? [top] : [];
    const resize = (ends: BufferPoint[]) => vt.resize(cols, rows, [...points, ...ends]);
    let reportSelection = () => {};
    if (this.selectionManager) reportSelection = this.selectionManager.resizeWith(resize);
    else resize([]);
    if (points.length === 0) return reportSelection;

    const length = this.getScrollbackLength();
    const offset = vt.getFirstRow() + length - top.row;
    const next = offset > 0 ? Math.min(length, offset + part) : 0;
    this.lastScrollbackLength = length;
    if (next === this.viewportY) return reportSelection;
    this.shiftViewportTarget(next, length);
    this.viewportY = next;
    return () => {
      reportSelection();
      if (!this.isDisposed) this.scrollEmitter.fire(next);
    };
  }

  /**
   * Declare who owns the session's authoritative grid from this view.
   * "remote" switches the view to presentation mode: local fits become
   * proposals, and the authoritative grid renders scaled-to-fit and
   * letterboxed instead of clipped.
   */
  setSizeAuthority(authority: TerminalSizeAuthority): void {
    if (this._sizeAuthority === authority) return;
    this._sizeAuthority = authority;
    if (authority === "local") {
      this._fitProposal = null;
      if (this.canvas) this.canvas.style.transformOrigin = "";
      this.presentTransform = "";
      this.syncCanvasTransform();
      this._presentScale = 1;
      this.presentOrigin = { x: 0, y: 0 };
    }
    this.updateGridPresentation();
  }

  /** Which view owns the session's size: `local` or `remote`. */
  get sizeAuthority(): TerminalSizeAuthority {
    return this._sizeAuthority;
  }

  /** The local fit last proposed while in remote authority, if any. */
  get fittedDimensions(): { cols: number; rows: number } | null {
    return this._fitProposal ? { ...this._fitProposal } : null;
  }

  /** Current grid presentation (also delivered via onSizePresentation). */
  get sizePresentation(): TerminalSizePresentation | null {
    return this._lastPresentation;
  }

  /** Recompute the scaled/letterboxed canvas presentation. Cheap; safe to
   * call on every renderer resize and container resize. */
  private updateGridPresentation(): void {
    if (!this.canvas || !this.renderer || !this.element) return;
    const gridCols = this.renderer.gridSize.cols;
    const gridRows = this.renderer.gridSize.rows;
    if (this._sizeAuthority === "remote") {
      const cssWidth = Number.parseFloat(this.canvas.style.width) || 0;
      const cssHeight = Number.parseFloat(this.canvas.style.height) || 0;
      const containerWidth = this.element.clientWidth;
      const containerHeight = this.element.clientHeight;
      let scale = 1;
      let translateX = 0;
      let translateY = 0;
      if (cssWidth > 0 && cssHeight > 0 && containerWidth > 0 && containerHeight > 0) {
        scale = Math.min(1, containerWidth / cssWidth, containerHeight / cssHeight);
        translateX = Math.max(0, (containerWidth - cssWidth * scale) / 2);
        translateY = Math.max(0, (containerHeight - cssHeight * scale) / 2);
      }
      this._presentScale = scale;
      this.presentOrigin = { x: translateX, y: translateY };
      this.canvas.style.transformOrigin = "0 0";
      this.presentTransform =
        scale === 1 && translateX === 0 && translateY === 0
          ? ""
          : `translate(${translateX}px, ${translateY}px) scale(${scale})`;
      this.syncCanvasTransform();
    }
    const presentation: TerminalSizePresentation = {
      authority: this._sizeAuthority,
      gridCols,
      gridRows,
      fitCols: this._fitProposal?.cols ?? null,
      fitRows: this._fitProposal?.rows ?? null,
      scale: this._presentScale,
    };
    const previous = this._lastPresentation;
    if (
      previous &&
      previous.authority === presentation.authority &&
      previous.gridCols === presentation.gridCols &&
      previous.gridRows === presentation.gridRows &&
      previous.fitCols === presentation.fitCols &&
      previous.fitRows === presentation.fitRows &&
      previous.scale === presentation.scale
    ) {
      return;
    }
    this._lastPresentation = presentation;
    this.sizePresentationEmitter.fire(presentation);
  }

  /** Clears the screen and moves the cursor home. Throws on the frame backend. */
  clear(): void {
    this.assertOpen();
    if (this.backend === "frames") throw this.unsupportedFrameOperation("clear");
    this.wasmTerm!.write("\x1b[2J\x1b[H");
    this.scheduleRender(true);
  }

  /**
   * Resets the terminal as a hard reset does: clears the screen and the scrollback, leaves the
   * alternate screen, and restores the colors that a program replaced with OSC 10, 11 or 12. The
   * selection is cleared. Throws on the frame backend.
   */
  reset(): void {
    this.assertOpen();
    if (this.backend === "frames") throw this.unsupportedFrameOperation("reset");

    this.clipboardRequests = [];
    // CAN ends an unfinished sequence. RIS keeps the default colors that a program has replaced.
    this.writeInternal("\x18\x1bc\x1b]110\x07\x1b]111\x07\x1b]112\x07");
    // The listeners of `onProgress` may dispose.
    if (this.isDisposed) return;
    this.selectionManager?.clearSelection();
    this.stopWaitingForPicture();
    this.currentTitle = "";
    this.renderer!.clear();
    this.scheduleRender(true);
  }

  private unsupportedFrameOperation(operation: TerminalBackendOperation): Error {
    return new UnsupportedBackendOperationError(operation, this.backend);
  }

  /** Moves keyboard focus to the terminal. Does nothing while native selection is suppressed. */
  focus(): void {
    if (this.nativeSelectionSuppressed) return;
    if (this.isOpen && this.textarea) {
      this.textarea.focus({ preventScroll: true });

      // Also schedule a delayed focus as backup to ensure it sticks (some
      // browsers drop the synchronous one when the DOM isn't fully settled).
      // Skipped when focus intentionally landed elsewhere in the meantime —
      // the retry must not steal it back from the embedder.
      setTimeout(() => {
        if (this.isDisposed || this.nativeSelectionSuppressed) return;
        if (!this.mayRetryFocus()) return;
        this.textarea?.focus({ preventScroll: true });
      }, 0);
    }
  }

  /** Whether {@link focus}'s delayed retry may still claim focus: only when
   * nothing else took it (activeElement is null or the body) or focus stayed
   * inside this terminal. */
  private mayRetryFocus(): boolean {
    const textarea = this.textarea;
    if (!textarea) return false;
    const doc = textarea.ownerDocument;
    const active = doc.activeElement;
    if (active === null || active === doc.body || active === textarea) return true;
    return this.element?.contains(active) ?? false;
  }

  /**
   * Focus the hidden text control that receives software-keyboard and IME
   * input. Embedders may use this instead of {@link focus} when opening a
   * terminal on a touch device; whether the OS keyboard may appear without a
   * tap remains controlled by the embedding WebView/browser.
   */
  focusInput(): void {
    if (this.nativeSelectionSuppressed) return;
    if (this.isOpen && this.textarea) {
      this.textarea.focus();

      // Match focus()'s settled-DOM retry. In particular, a terminal view can
      // become visible immediately before this call on mobile.
      setTimeout(() => {
        if (this.nativeSelectionSuppressed) return;
        this.textarea?.focus();
      }, 0);
    }
  }

  /** Removes keyboard focus from the terminal. */
  blur(): void {
    if (this.isOpen && this.textarea) {
      this.textarea.blur();
    }
  }

  /**
   * Drop soft-keyboard text buffered in the hidden textarea (and the sent
   * mirror the input handler diffs against). Embedders must call this before
   * injecting out-of-band input that moves the PTY line state (e.g. a native
   * toolbar sending keys or paste straight to the producer), so the next
   * soft-keyboard diff does not resolve against a line that no longer exists.
   */
  public resetInputBuffer(): void {
    this.inputHandler?.resetBufferedInput();
  }

  /**
   * Clears the selection and stops native selection in the terminal until
   * `restoreNativeSelection()`.
   */
  public suppressNativeSelection(): void {
    this.nativeSelectionSuppressed = true;
    this.clearSelection();
    this.lastMouseReportCell = null;

    this.element?.ownerDocument.getSelection()?.removeAllRanges();

    if (this.textarea) {
      try {
        this.textarea.setSelectionRange(0, 0);
      } catch {
        // Ignore unsupported states on detached or non-text input implementations.
      }
      this.textarea.blur();
    }
  }

  /** Allows native selection in the terminal again after `suppressNativeSelection()`. */
  public restoreNativeSelection(): void {
    this.nativeSelectionSuppressed = false;
  }

  /**
   * Activates an addon. When its `activate()` throws, the addon is disposed and the error is
   * rethrown. When it disposes the terminal, the addon is disposed as well. Throws after
   * `dispose()`.
   */
  loadAddon(addon: ITerminalAddon): void {
    if (this.isDisposed) {
      throw new Error("Terminal has been disposed");
    }
    try {
      addon.activate(this);
    } catch (error) {
      try {
        addon.dispose();
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          "Terminal addon activation failed and its cleanup also failed",
        );
      }
      throw error;
    }
    if (this.isDisposed) {
      addon.dispose();
      return;
    }
    this.addons.push(addon);
    // Wire the convenience accessors (term.search / registerLinkProvider) to a
    // manually-loaded built-in addon, so opting a default out and loading your
    // own replacement still works. Most-recently-loaded wins.
    if (addon instanceof SearchAddon) this.searchAddon = addon;
    if (addon instanceof LinkAddon) this.linkAddon = addon;
  }

  /**
   * The selected text, or an empty string. On the frame backend, rows that have not been fetched
   * yet are missing from the text.
   */
  public getSelection(): string {
    return this.selectionManager?.getSelection() || "";
  }

  /** Whether text is selected. */
  public hasSelection(): boolean {
    return this.selectionManager?.hasSelection() || false;
  }

  public clearSelection(): void {
    this.selectionManager?.clearSelection();
  }

  /**
   * Set visibility known by the embedder (for example a maximized-away pane).
   * This gates paints and GPU resource demand independently of focus and the
   * terminal's own layout/intersection observers. Safe before open().
   */
  public setRenderVisible(visible: boolean): void {
    if (this.isDisposed || this.renderHostVisible === visible) return;
    this.renderHostVisible = visible;
    if (visible) this.scheduleRender(true);
    else this.pauseScheduledPaint();
  }

  /**
   * Set pane focus. Unfocused panes render a hollow cursor with blink suppressed
   * (matching Ghostty). Focus is a per-view render concern, so it never touches
   * the PTY/producer. Safe to call before open(); applied when the renderer exists.
   */
  public setFocused(focused: boolean): void {
    this._focused = focused;
    this.renderer?.setFocused(focused);
    if (!focused) {
      this.hideScrollbarImmediately();
    }
  }

  /**
   * Enable or disable the DOM focus highlight. The default is off. This only
   * controls the visual/CSS hook; keyboard focus, DECSET 1004 reports, and the
   * canvas cursor's focused state remain independent.
   */
  public setFocusHighlight(enabled: boolean): void {
    this.options.focusHighlight = enabled;
  }

  private updateFocusHighlight(): void {
    const root = this.element;
    if (!root) return;

    root.toggleAttribute(FOCUSED_ATTRIBUTE, this.hasDomFocus);
    root.toggleAttribute(FOCUS_HIGHLIGHT_ENABLED_ATTRIBUTE, this.options.focusHighlight);

    if (!this.hasDomFocus || !this.options.focusHighlight) {
      root.style.outline = "";
      root.style.outlineOffset = "";
      return;
    }

    const color = this.options.theme.cursor ?? this.options.theme.foreground ?? "#ffffff";
    const computedStyle = root.ownerDocument.defaultView?.getComputedStyle(root);
    const customOutline = computedStyle
      ?.getPropertyValue("--termsplit-terminal-focus-outline")
      .trim();
    const customOffset = computedStyle
      ?.getPropertyValue("--termsplit-terminal-focus-outline-offset")
      .trim();
    root.style.outline = customOutline || `2px solid ${color}`;
    root.style.outlineOffset = customOffset || "-2px";
  }

  /** Selects all text in the buffer: the scrollback and the screen. */
  public selectAll(): void {
    this.selectionManager?.selectAll();
  }

  /** Selects `length` cells from `column` on `row`, in buffer coordinates. */
  public select(column: number, row: number, length: number): void {
    this.selectionManager?.select(column, row, length);
  }

  /** Selects the buffer rows from `start` to `end`, inclusive. */
  public selectLines(start: number, end: number): void {
    this.selectionManager?.selectLines(start, end);
  }

  /**
   * Get the current viewport Y position.
   *
   * This is the number of lines scrolled back from the bottom of the
   * scrollback buffer. It may be fractional during smooth scrolling.
   */
  public getViewportY(): number {
    return this.viewportY;
  }

  /** Position of the selection in buffer coordinates, or `undefined` when nothing is selected. */
  public getSelectionPosition(): IBufferRange | undefined {
    return this.selectionManager?.getSelectionPosition();
  }

  /**
   * Sets a handler that sees every keydown first. When it returns `false`, the terminal leaves the
   * event alone.
   */
  public attachCustomKeyEventHandler(
    customKeyEventHandler: (event: KeyboardEvent) => boolean,
  ): void {
    this.customKeyEventHandler = customKeyEventHandler;
  }

  /**
   * Scrolls for Shift+PageUp and Shift+PageDown and returns whether it did. On the alternate screen,
   * which has no scrollback, the program gets these keys.
   */
  private scrollByKey(event: KeyboardEvent): boolean {
    if (!event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return false;
    if (event.key !== "PageUp" && event.key !== "PageDown") return false;
    if (!this._state || this._state.isAlternateScreen()) return false;
    event.preventDefault();
    const page = Math.max(1, this.rows - 1);
    this.scrollLines(event.key === "PageUp" ? -page : page);
    return true;
  }

  /**
   * Attach a custom wheel event handler
   * Returns true to prevent default handling
   */
  public attachCustomWheelEventHandler(
    customWheelEventHandler?: (event: WheelEvent) => boolean,
  ): void {
    this.customWheelEventHandler = customWheelEventHandler;
  }

  /**
   * Register a custom link provider
   * Multiple providers can be registered to detect different types of links
   *
   * @example
   * ```typescript
   * term.registerLinkProvider({
   *   provideLinks(y, callback) {
   *     // Detect URLs, file paths, etc.
   *     callback(detectedLinks);
   *   }
   * });
   * ```
   */
  public registerLinkProvider(provider: ILinkProvider): void {
    if (!this.linkAddon) {
      throw new Error("Link addon is not loaded (disabled via disableDefaultAddons).");
    }
    this.linkAddon.registerProvider(provider);
  }

  /** Let the host try a detected link's menu before showing its terminal menu. */
  public openLinkContextMenu(event: MouseEvent): Promise<boolean> {
    return this.linkAddon?.openContextMenu(event) ?? Promise.resolve(false);
  }

  /**
   * Refresh the link cache for the rows a producer frame changed.
   *
   * The detector is wired automatically to a state source's onFrameApplied
   * metadata hook. This public frame-shaped variant remains for embedders that
   * dispatch frames themselves. Delegates to LinkAddon.invalidateFromDirty (a
   * no-op when the link addon is disabled).
   */
  public invalidateLinkRowsForFrame(frame: {
    payload:
      | { Full: unknown[] }
      | { Incremental: { y: number }[] }
      | { Scroll: unknown }
      | { Binary: { kind: 0 | 1 | 2; row_count: number; row_meta: Uint32Array } };
  }): void {
    if ("Binary" in frame.payload) {
      const bin = frame.payload.Binary;
      if (bin.kind !== 1) {
        this.linkAddon?.invalidateFromDirty(true, []);
      } else {
        const dirty: number[] = new Array(bin.row_count);
        for (let i = 0; i < bin.row_count; i++) dirty[i] = bin.row_meta[i * 2] & 0xffff;
        this.linkAddon?.invalidateFromDirty(false, dirty);
      }
      return;
    }
    if ("Full" in frame.payload || "Scroll" in frame.payload) {
      this.linkAddon?.invalidateFromDirty(true, []);
    } else {
      this.linkAddon?.invalidateFromDirty(
        false,
        frame.payload.Incremental.map((r) => r.y),
      );
    }
  }

  /**
   * Scroll viewport by a number of lines
   * @param amount Number of lines to scroll (positive = down, negative = up)
   */
  public scrollLines(amount: number): void {
    if (!this._state) {
      throw new Error("Terminal not open");
    }

    // viewportY = 0 means at bottom (no scroll). viewportY > 0 means scrolled up into
    // history. Scrolling up (amount < 0) increases viewportY and scrolling down decreases
    // it, so amount is subtracted.
    this.reconcileViewportForScrollback();
    this.scrollToOffset(this.viewportY - amount);
  }

  /**
   * Scroll viewport by a number of pages
   * @param amount Number of pages to scroll (positive = down, negative = up)
   */
  public scrollPages(amount: number): void {
    this.scrollLines(amount * this.rows);
  }

  /** Scrolls to the oldest line of the scrollback. */
  public scrollToTop(): void {
    this.scrollToOffset(this.getScrollbackLength());
  }

  /** Scrolls to the newest output. */
  public scrollToBottom(): void {
    this.cancelSmoothScroll();
    if (this.viewportY !== 0) {
      this.viewportY = 0;
      this.targetViewportY = 0;
      this.scrollEmitter.fire(this.viewportY);
      if (this.getScrollbackLength() > 0) {
        this.showScrollbar();
      }
      this.scheduleRender();
    }
  }

  /**
   * Moves the textarea to the caret and shows the text of the running IME composition there. The
   * program gets the text only when the composition ends, so nothing else can show it before.
   */
  private showComposition(textarea: HTMLTextAreaElement, text: string): void {
    const cursor = this._state?.getCursor();
    if (!this.renderer || !cursor) return;
    const scale = this._presentScale;
    const cellWidth = this.renderer.charWidth * scale;
    const cellHeight = this.renderer.charHeight * scale;
    const gridWidth = this.renderer.gridSize.cols * cellWidth;
    const origin = this.presentOrigin;
    const left = origin.x + cursor.x * cellWidth;
    textarea.style.left = `${left}px`;
    textarea.style.top = `${origin.y + cursor.y * cellHeight}px`;
    if (this.options.disableStdin || (!text && !this.compositionView)) return;

    let view = this.compositionView;
    if (!view) {
      view = textarea.ownerDocument.createElement("div");
      view.dataset.termsplitComposition = "";
      view.setAttribute("aria-hidden", "true");
      textarea.after(view);
      this.compositionView = view;
    }
    const theme = { ...DEFAULT_THEME, ...this.options.theme };
    Object.assign(view.style, {
      position: "absolute",
      left: textarea.style.left,
      top: textarea.style.top,
      overflow: "hidden",
      maxWidth: `${gridWidth}px`,
      whiteSpace: "pre",
      lineHeight: `${cellHeight}px`,
      fontFamily: this.options.fontFamily,
      fontSize: `${this.options.fontSize * scale}px`,
      textDecoration: "underline",
      color: theme.foreground,
      backgroundColor: theme.background,
      pointerEvents: "none",
    });
    view.textContent = text;
    // Near the right edge the text moves to the left, so that its end stays in view.
    const room = origin.x + gridWidth - view.offsetWidth;
    if (room < left) view.style.left = `${Math.max(origin.x, room)}px`;
  }

  /**
   * Snap the viewport back to the live cursor when the user produces input
   * while scrolled into history. Mirrors xterm's scrollOnUserInput: typing
   * should reveal what you're typing, not strand you in scrollback. A no-op at
   * the bottom — scrollToBottom self-guards on viewportY.
   */
  private scrollToCursorOnInput(): void {
    this.scrollToBottom();
  }

  /**
   * Scrolls so that buffer row `line` is at the top of the view. Rows count from the oldest
   * scrollback row (0) down to the screen. The position is clamped, so a row below the screen
   * scrolls to the bottom.
   */
  public scrollToLine(line: number): void {
    this.scrollToOffset(this.getScrollbackLength() - line);
  }

  /**
   * Scrolls to `offset` rows above the bottom of the scrollback, clamped to the scrollback.
   * Returns whether the view moved.
   */
  private scrollToOffset(offset: number): boolean {
    this.reconcileViewportForScrollback();
    const scrollbackLength = this.getScrollbackLength();
    this.cancelSmoothScroll();
    const newViewportY = Math.max(0, Math.min(scrollbackLength, Math.round(offset)));

    if (newViewportY === this.viewportY) return false;
    this.viewportY = newViewportY;
    this.targetViewportY = newViewportY;
    this.scrollEmitter.fire(this.viewportY);

    if (scrollbackLength > 0) {
      this.showScrollbar();
    }
    this.scheduleRender();
    return true;
  }

  /**
   * Scroll the viewport to the previous (-1) or next (+1) OSC 133 prompt row
   * (semantic mark 1), counting from the row currently at the top of the
   * viewport. The found prompt is scrolled to the viewport top, clamped to
   * the bottom for prompts on the visible screen.
   *
   * Scans the visible screen plus whatever scrollback rows are RESIDENT
   * (already fetched) — it never triggers a page fetch, so unpaged history is
   * simply unmarked for navigation purposes. Returns true only when the view
   * moved: false when no prompt exists in the requested direction, or when the
   * view already shows the prompt at the bottom.
   */
  public jumpToPrompt(direction: -1 | 1): boolean {
    this.reconcileViewportForScrollback();
    if (!this._state) return false;

    // Alt screen has no scrollback (matches the search/revealRow mapping).
    const sb = this._state.isAlternateScreen() ? 0 : this._state.getScrollbackLength();
    const { rows } = this._state.getDimensions();
    const totalRows = sb + rows;

    // Semantic of an ABSOLUTE row: history rows answer from resident pages
    // (getScrollbackRowSemantic never fetches), screen rows from the frame.
    const semanticAt = (absoluteRow: number): number =>
      absoluteRow < sb
        ? (this._state!.getScrollbackRowSemantic?.(absoluteRow) ?? 0)
        : (this._state!.getRowSemantic?.(absoluteRow - sb) ?? 0);

    // Absolute row at the viewport top: viewportY 0 = bottom, sb = top of
    // history (same floored split the renderer uses for fractional scroll).
    const currentTop = sb - Math.floor(this.viewportY);

    if (direction === -1) {
      for (let r = Math.min(currentTop, totalRows) - 1; r >= 0; r--) {
        if (semanticAt(r) === 1) return this.scrollToOffset(sb - r);
      }
    } else {
      for (let r = currentTop + 1; r < totalRows; r++) {
        // Screen-row prompts clamp to the bottom (viewportY can't go below 0).
        if (semanticAt(r) === 1) return this.scrollToOffset(Math.max(0, sb - r));
      }
    }
    return false;
  }

  /**
   * Smoothly scroll to a target viewport position
   * @param targetY Target viewport Y position (in lines, can be fractional)
   */
  private smoothScrollTo(targetY: number): void {
    if (!this._state) return;

    const scrollbackLength = this.getScrollbackLength();
    const maxScroll = scrollbackLength;

    const newTarget = Math.max(0, Math.min(maxScroll, targetY));

    const duration = this.options.smoothScrollDuration ?? 100;
    if (duration === 0) {
      this.viewportY = newTarget;
      this.targetViewportY = newTarget;
      this.scrollEmitter.fire(Math.floor(this.viewportY));

      if (scrollbackLength > 0) {
        this.showScrollbar();
      }
      this.scheduleRender();
      return;
    }

    this.targetViewportY = newTarget;

    // Let the running animation continue toward the updated target. Restarting it would make
    // continuous scrolling choppy.
    if (this.scrollAnimationActive) {
      this.scheduleRender();
      return;
    }
    this.scrollAnimationActive = true;
    this.lastScrollStepTime = undefined;
    // Update the viewport in the wheel/input turn to keep input responsive, then let
    // the shared scheduler paint and advance later steps. Waiting for the first rAF
    // makes rapid wheel input feel one frame behind even though no extra canvas work
    // is required here.
    this.advanceSmoothScroll();
    this.scheduleRender();
  }

  /**
   * Advance smooth scrolling immediately before the shared scheduled paint,
   * as a time-based ease-out, without a second rAF loop.
   */
  private advanceSmoothScroll(now = performance.now()): void {
    if (!this._state || !this.scrollAnimationActive) {
      return;
    }

    const duration = this.options.smoothScrollDuration ?? 100;

    const distance = this.targetViewportY - this.viewportY;
    const absDistance = Math.abs(distance);

    if (absDistance < 0.01) {
      this.viewportY = this.targetViewportY;
      this.scrollEmitter.fire(Math.floor(this.viewportY));

      const scrollbackLength = this.getScrollbackLength();
      if (scrollbackLength > 0) {
        this.showScrollbar();
      }

      this.scrollAnimationActive = false;
      this.lastScrollStepTime = undefined;
      return;
    }

    // Exponential ease-out over real time: ~98% of the distance within
    // `duration`. The first step runs in the input turn as one 60Hz frame.
    const dt =
      this.lastScrollStepTime === undefined
        ? 1000 / 60
        : Math.min(Math.max(now - this.lastScrollStepTime, 0), 100);
    this.lastScrollStepTime = now;
    this.viewportY += distance * (1 - Math.exp((-4 * dt) / duration));

    // Use floor to convert the fractional viewport position to an integer for the API.
    const intViewportY = Math.floor(this.viewportY);
    this.scrollEmitter.fire(intViewportY);

    const scrollbackLength = this.getScrollbackLength();
    if (scrollbackLength > 0) {
      this.showScrollbar();
    }
  }

  private cancelSmoothScroll(): void {
    this.cancelWheelClick();
    if (this.scrollSettleTimer !== undefined) {
      clearTimeout(this.scrollSettleTimer);
      this.scrollSettleTimer = undefined;
    }
    this.scrollAnimationActive = false;
    this.lastScrollStepTime = undefined;
  }

  /** Once the wheel is quiet, glide a between-rows viewport to the nearest row. */
  private scheduleScrollSettle(): void {
    if (this.scrollSettleTimer !== undefined) clearTimeout(this.scrollSettleTimer);
    this.scrollSettleTimer = setTimeout(() => {
      this.scrollSettleTimer = undefined;
      const row = Math.round(this.targetViewportY);
      if (row !== this.targetViewportY) this.smoothScrollTo(row);
    }, SCROLL_SETTLE_MS);
  }

  /** Hit-testing assumes whole rows: land a between-rows viewport before a click. */
  private snapViewportToRow(): void {
    if (Number.isInteger(this.viewportY) && !this.scrollAnimationActive) return;
    this.cancelSmoothScroll();
    const row = Math.round(this.viewportY);
    this.viewportY = row;
    this.targetViewportY = row;
    this.scrollEmitter.fire(row);
    this.scheduleRender();
  }

  /** Compose the passive-view transform with the renderer's sub-row offset. */
  private syncCanvasTransform(): void {
    if (!this.canvas || !this.element) return;
    const offset = this.renderer?.pixelScrollOffset ?? 0;
    const transform = offset
      ? `${this.presentTransform} translateY(${offset}px)`.trim()
      : this.presentTransform;
    if (this.lastCanvasTransform !== transform) {
      this.lastCanvasTransform = transform;
      this.canvas.style.transform = transform;
    }
    // The rows+1 strip overhangs the root while translated.
    const overflow = offset ? "hidden" : "";
    if (this.lastRootOverflow !== overflow) {
      this.lastRootOverflow = overflow;
      this.element.style.overflow = overflow;
    }
  }

  /**
   * Dispose terminal and clean up resources. Teardown is best-effort and never
   * throws, which keeps framework unmount paths safe. Inspect
   * `lastDisposalErrors` or use `disposeOrThrow()` in diagnostics/tests when a
   * cleanup failure should be fatal.
   */
  dispose(): void {
    if (this.isDisposed) {
      return;
    }

    this.isDisposed = true;
    this.isOpen = false;

    this._presentObserver?.disconnect();
    this._presentObserver = undefined;

    this.cancelPendingPaint();
    this.scrollAnimationActive = false;
    this.scrollbarFade = undefined;

    const errors: unknown[] = [];
    this.disposeAddons(errors);
    this.cleanupComponents(errors);
    for (const emitter of [
      this.dataEmitter,
      this.controlDataEmitter,
      this.resizeEmitter,
      this.bellEmitter,
      this.selectionChangeEmitter,
      this.keyEmitter,
      this.titleChangeEmitter,
      this.notificationEmitter,
      this.notificationCloseEmitter,
      this.unknownSequenceEmitter,
      this.progressEmitter,
      this.directoryChangeEmitter,
      this.scrollEmitter,
      this.renderEmitter,
      this.cursorMoveEmitter,
      this.keyInputEmitter,
      this.textInputEmitter,
      this.listenerErrorEmitter,
    ]) {
      this.runCleanup(errors, () => emitter.dispose());
    }
    this.disposalErrors = errors;
    if (errors.length > 0) {
      console.error(
        "[Terminal] disposal completed with cleanup errors",
        new AggregateError(errors, "Terminal disposal completed with cleanup errors"),
      );
    }
  }

  /** Cleanup failures captured by the first dispose attempt. */
  public get lastDisposalErrors(): readonly unknown[] {
    return this.disposalErrors;
  }

  /** Dispose and throw an AggregateError after every cleanup has been attempted. */
  public disposeOrThrow(): void {
    this.dispose();
    if (this.disposalErrors.length > 0) {
      throw new AggregateError(
        [...this.disposalErrors],
        "Terminal disposal completed with cleanup errors",
      );
    }
  }

  /**
   * Re-anchoring moves the viewport with its content; move an in-flight smooth
   * scroll's target by the same amount. A scroll heading to the bottom keeps
   * landing there so it follows new output.
   */
  private shiftViewportTarget(next: number, len: number): void {
    if (!this.scrollAnimationActive) this.targetViewportY = next;
    else if (this.targetViewportY > 0)
      this.targetViewportY = Math.max(
        0,
        Math.min(len, this.targetViewportY + next - this.viewportY),
      );
  }

  /**
   * Keep the scroll offset valid and anchored when the scrollback length
   * changes — either new lines appended while scrolled up, or a resize that
   * reflows history (changing scrollback_total). Without this:
   *   - appended lines make a scrolled-up view drift, and
   *   - a resize that shrinks the reflowed scrollback below the current
   *     viewportY leaves it out of range, so the renderer computes
   *     negative/out-of-range scrollback offsets → blank/broken rows that
   *     persist until the user manually scrolls.
   * Preserves the absolute top line where possible (so the viewed content does
   * not jump), then clamps to [0, scrollbackLength]. Only adjusts while scrolled
   * up (viewportY > 0); at the bottom we stay pinned to the bottom. Runs each
   * scheduled paint so a post-reflow / post-append frame self-corrects, and before
   * a scroll, whose position counts from the current length.
   */
  private reconcileViewportForScrollback(): void {
    const len = this._state ? this._state.getScrollbackLength() : 0;
    const identity = this._state?.getScrollbackIdentity?.() ?? null;
    if (
      this.viewportY > 0 &&
      identity &&
      this.lastScrollbackIdentity &&
      identity.epoch === this.lastScrollbackIdentity.epoch
    ) {
      // Preserve the absolute top row, including while a full ring evicts:
      // ring-relative length can stay constant while origin advances.
      const previousTop =
        this.lastScrollbackIdentity.origin + this.lastScrollbackLength - this.viewportY;
      const clampedTop = Math.max(identity.origin, Math.min(identity.origin + len, previousTop));
      const next = Math.max(0, Math.min(len, identity.origin + len - clampedTop));
      if (next !== this.viewportY) {
        this.shiftViewportTarget(next, len);
        this.viewportY = next;
        this.scrollEmitter.fire(this.viewportY);
      }
    } else if (
      this.viewportY > 0 &&
      identity &&
      this.lastScrollbackIdentity &&
      identity.epoch !== this.lastScrollbackIdentity.epoch
    ) {
      // Reflow/reset replaced line identity wholesale. Preserve bottom-follow
      // exactly; for a scrolled viewport retain the nearest valid bottom
      // distance instead of reusing an out-of-range ring offset.
      const next = Math.max(0, Math.min(len, this.viewportY));
      if (next !== this.viewportY) {
        this.viewportY = next;
        this.targetViewportY = next;
        this.scrollEmitter.fire(this.viewportY);
      }
    } else if (this.viewportY > 0 && len !== this.lastScrollbackLength) {
      // Legacy source fallback: approximate the top row from ring length.
      const delta = len - this.lastScrollbackLength;
      const next = Math.max(0, Math.min(len, this.viewportY + delta));
      if (next !== this.viewportY) {
        this.shiftViewportTarget(next, len);
        this.viewportY = next;
        this.scrollEmitter.fire(this.viewportY);
      }
    } else if (this.viewportY > len) {
      // Safety clamp for any path that left viewportY past the current length.
      this.viewportY = len;
      this.targetViewportY = Math.min(this.targetViewportY, len);
      this.scrollEmitter.fire(this.viewportY);
    }
    this.lastScrollbackLength = len;
    this.lastScrollbackIdentity = identity;
  }

  /**
   * Load the built-in addons (search, links) unless opted out via
   * options.disableDefaultAddons. Called at the end of open().
   */
  private loadDefaultAddons(): void {
    const disabled = new Set(this.options.disableDefaultAddons ?? []);
    // Skip a default if it's opted out OR already wired (e.g. the consumer
    // loadAddon'd their own before open()) — loadAddon sets the field.
    if (!disabled.has("search") && !this.searchAddon) {
      this.loadAddon(new SearchAddon());
    }
    if (!disabled.has("links") && !this.linkAddon) {
      this.loadAddon(new LinkAddon(this.options.urlLinks));
    }
  }

  /** Queue one paint; repeated invalidations before the callback are coalesced. */
  private scheduleRender(forceAll = false): void {
    if (this.isDisposed || !this.isOpen || !this.renderer || !this._state) return;
    this.renderRequested = true;
    this.forceScheduledRender ||= forceAll;

    if (!this.renderHostVisible || !this.renderIntersectionVisible) return;
    if (!this.renderLayoutVisible) {
      // ResizeObserver is authoritative when available and will schedule the
      // recovery paint itself. Avoid a synchronous layout read on every
      // invalidation while the pane is hidden.
      if (this.renderResizeObserver) return;
      const el = this.element;
      const hasLayout = !!el && (el.offsetWidth > 0 || el.offsetHeight > 0);
      if (!hasLayout) return;
      this.hasEverHadLayout = true;
      this.renderLayoutVisible = true;
    }
    this.renderer.setRenderVisible(true);
    if (this.animationFrameId !== undefined) return;
    this.animationFrameId = this.renderCoordinator
      ? this.renderCoordinator.request(this.flushScheduledRender, this.isRenderFocused)
      : requestAnimationFrame(this.flushScheduledRender);
  }

  private flushScheduledRender = (timestamp: number): void => {
    if (this.isDisposed || !this.isOpen || !this.renderer || !this._state) {
      this.animationFrameId = undefined;
      return;
    }
    if (!this.renderHostVisible || !this.renderIntersectionVisible) {
      this.animationFrameId = undefined;
      return;
    }

    if (this.renderResizeObserver) {
      if (!this.renderLayoutVisible) {
        this.paintSkippedWhileHidden = true;
        this.animationFrameId = undefined;
        return;
      }
    } else {
      // Compatibility fallback: offsetWidth/Height are trusted as a hidden
      // signal only after this host has had a real layout box. DOM-only test
      // environments without ResizeObserver stay paintable.
      const el = this.element;
      const hasLayout = !!el && (el.offsetWidth > 0 || el.offsetHeight > 0);
      if (hasLayout) {
        this.hasEverHadLayout = true;
        this.renderLayoutVisible = true;
      } else if (this.hasEverHadLayout) {
        this.renderLayoutVisible = false;
        this.paintSkippedWhileHidden = true;
        this.animationFrameId = undefined;
        return;
      }
    }

    if (!this.forceScheduledRender && !this.paintSkippedWhileHidden && this.waitsForPicture()) {
      this.animationFrameId = undefined;
      return;
    }

    // Animation state is advanced immediately before the one shared paint, so
    // smooth scroll and scrollbar fades never run a second render loop.
    this.renderRequested = false;
    this.advanceVisualAnimations(timestamp);
    this.renderRequested = false; // animation mutations are consumed below
    const forceAll = this.forceScheduledRender || this.paintSkippedWhileHidden;
    this.forceScheduledRender = false;
    this.paintSkippedWhileHidden = false;

    try {
      this.performRender(forceAll);
    } catch (err) {
      // Keep dirty/force state pending. A later frame, blink, resize, or other
      // invalidation retries, without turning one persistent error into a new
      // perpetual 60 Hz failure loop.
      this.renderRequested = true;
      // render() may already have consumed renderer-owned one-shot dirty state
      // before throwing, so make the eventual recovery paint authoritative.
      this.forceScheduledRender = true;
      console.error("[Terminal] scheduled render failed; waiting for next invalidation:", err);
      this.animationFrameId = undefined;
      return;
    }

    if (this.hasActiveVisualAnimation()) this.scheduleRender();
  };

  private performRender(forceAll: boolean): void {
    this.reconcileViewportForScrollback();
    this.selectionManager?.followText();
    if (!this.renderer || !this._state) return;
    // Whole rows unless pixel scrolling is on. Scaled passive views always use
    // whole rows; their letterbox transform is computed from the grid's canvas.
    const viewportY =
      this.options.pixelScroll && this._sizeAuthority !== "remote"
        ? this.viewportY
        : Math.floor(this.viewportY);
    const nextImage = this._state.advanceImages?.(performance.now()) ?? null;
    this.appScroll?.beforePaint(this._state, performance.now());
    this.renderer.render(this._state, forceAll, viewportY, this._state, this.scrollbarOpacity);
    // A frame of another size tells the listeners of `onSizePresentation`, which may dispose.
    if (this.isDisposed) return;
    this.scheduleImage(nextImage);
    this.syncCanvasTransform();
    this.applyCssCursor();

    // This paint shows every change made so far. What the listeners below change needs another.
    this.cancelPendingPaint();
    this.renderRequested = false;
    const rows = this._state.getDimensions().rows;
    const cursor = this._state.getCursor();
    if (cursor.x !== this.lastCursorX || cursor.y !== this.lastCursorY) {
      this.lastCursorX = cursor.x;
      this.lastCursorY = cursor.y;
      this.cursorMoveEmitter.fire();
    }
    // Render completion is intentionally emitted only after the renderer has
    // returned. Input latency diagnostics use this boundary; frame application
    // alone is not proof that the user-visible canvas was painted.
    this.renderEmitter.fire({ start: 0, end: Math.max(0, rows - 1) });
  }

  /** Whether a paint has to wait because the program is in the middle of a picture (mode 2026). */
  private waitsForPicture(): boolean {
    if (!this.wasmTerm?.getMode(2026)) {
      this.stopWaitingForPicture();
      return false;
    }
    if (this.pictureOverdue) return false;
    this.pictureTimer ??= setTimeout(() => {
      this.pictureTimer = undefined;
      this.pictureOverdue = true;
      this.scheduleRender();
    }, PICTURE_WAIT_MS);
    return true;
  }

  /**
   * Paints again when the next picture of an animated image is due. While no image is in view, the next
   * paint for another reason is early enough.
   */
  private scheduleImage(delay: number | null): void {
    clearTimeout(this.imageTimer);
    this.imageTimer = undefined;
    if (delay === null || !this.renderer?.showsImages) return;
    this.imageTimer = setTimeout(() => {
      this.imageTimer = undefined;
      this.scheduleRender();
    }, delay);
  }

  private waitToCompact(): void {
    this.historyChangedAt = performance.now();
    this.compactTimer ??= setTimeout(this.compactScrollback, COMPACT_QUIET_MS);
  }

  /** Makes the scrollback smaller in short steps once it has been the same for a while. */
  private readonly compactScrollback = (): void => {
    this.compactTimer = undefined;
    let wait = COMPACT_QUIET_MS - (performance.now() - this.historyChangedAt);
    if (wait <= 0) {
      try {
        if (!this.wasmTerm?.compactScrollback()) return;
      } catch {
        // The engine restarted without this terminal, which the next call of the page reports.
        return;
      }
      wait = 0;
    }
    this.compactTimer = setTimeout(this.compactScrollback, wait);
  };

  private stopWaitingForPicture(): void {
    clearTimeout(this.pictureTimer);
    this.pictureTimer = undefined;
    this.pictureOverdue = false;
  }

  private hasActiveVisualAnimation(): boolean {
    return (
      this.scrollAnimationActive || this.scrollbarFade !== undefined || !!this.appScroll?.active
    );
  }

  private advanceVisualAnimations(timestamp: number): void {
    this.advanceSmoothScroll(timestamp);
    this.advanceScrollbarFade(timestamp);
    this.appScroll?.advance(timestamp);
  }

  /** Pause paints outside the viewport and force one complete paint on return. */
  private observeRenderVisibility(element: HTMLElement): void {
    this.renderIntersectionObserver?.disconnect();
    this.renderResizeObserver?.disconnect();
    this.renderIntersectionObserver = undefined;
    this.renderResizeObserver = undefined;
    this.renderIntersectionVisible = true;
    this.renderLayoutVisible = true;

    const view = element.ownerDocument.defaultView;
    if (view?.IntersectionObserver) {
      this.renderIntersectionObserver = new view.IntersectionObserver((entries) => {
        // One delivery can hold several changes, the newest last.
        const entry = entries[entries.length - 1];
        const visible = entry.isIntersecting && entry.intersectionRatio > 0;
        if (visible === this.renderIntersectionVisible) return;
        this.renderIntersectionVisible = visible;
        if (visible) {
          this.paintSkippedWhileHidden = true;
          this.scheduleRender(true);
        } else {
          this.pauseScheduledPaint();
        }
      });
      this.renderIntersectionObserver.observe(element);
    }

    if (view?.ResizeObserver) {
      this.renderResizeObserver = new view.ResizeObserver((entries) => {
        const entry = entries.find((candidate) => candidate.target === element);
        if (!entry) return;
        const hasLayout = entry.contentRect.width > 0 || entry.contentRect.height > 0;
        if (hasLayout) {
          this.hasEverHadLayout = true;
          const becameVisible = !this.renderLayoutVisible;
          this.renderLayoutVisible = true;
          if (becameVisible) {
            this.paintSkippedWhileHidden = true;
            this.scheduleRender(true);
          }
        } else {
          this.renderLayoutVisible = false;
          this.pauseScheduledPaint();
        }
      });
      this.renderResizeObserver.observe(element);
    }
  }

  private pauseScheduledPaint(): void {
    this.renderer?.setRenderVisible(false);
    this.paintSkippedWhileHidden = true;
    this.cancelPendingPaint();
  }

  private cancelPendingPaint(): void {
    if (this.animationFrameId !== undefined) {
      if (this.renderCoordinator) this.renderCoordinator.cancel(this.animationFrameId);
      else cancelAnimationFrame(this.animationFrameId);
      this.animationFrameId = undefined;
    }
  }

  /**
   * Get a line from native WASM scrollback buffer
   * Implements IScrollbackProvider
   */
  public getScrollbackLine(offset: number): TerminalCell[] | null {
    if (!this._state) return null;
    return this._state.getScrollbackLine(offset);
  }

  /**
   * Get scrollback length from native WASM
   * Implements IScrollbackProvider
   */
  public getScrollbackLength(): number {
    if (!this._state) return 0;
    return this._state.getScrollbackLength();
  }

  private runCleanup(errors: unknown[], cleanup: () => void): void {
    try {
      cleanup();
    } catch (error) {
      errors.push(error);
    }
  }

  private disposeAddons(errors: unknown[]): void {
    const addons = this.addons;
    this.addons = [];
    this.searchAddon = undefined;
    this.linkAddon = undefined;
    for (const addon of addons) {
      this.runCleanup(errors, () => addon.dispose());
    }
  }

  /**
   * Follows the window's device pixel ratio, which changes when the window
   * moves to a display with another scale or the page zooms. A `resolution`
   * query matches only the current ratio, so every change re-arms it.
   */
  private watchDevicePixelRatio(view: Window): void {
    if (this.isDisposed || typeof view.matchMedia !== "function") return;
    const query = view.matchMedia(`(resolution: ${view.devicePixelRatio || 1}dppx)`);
    const onChange = () => {
      this.devicePixelRatioWatch = undefined;
      if (this.isDisposed || !this.renderer) return;
      try {
        this.renderer.setDevicePixelRatio(view.devicePixelRatio || 1);
        this.appScroll?.resetOverlay();
        this.scheduleRender(true);
      } catch {
        // A backing store over the canvas budget keeps the current ratio.
      } finally {
        this.watchDevicePixelRatio(view);
      }
    };
    query.addEventListener("change", onChange, { once: true });
    this.devicePixelRatioWatch = () => query.removeEventListener("change", onChange);
  }

  private cleanupComponents(errors: unknown[] = []): void {
    this.clipboardRequests = [];
    const ownerDocument = this.element?.ownerDocument ?? this._hostElement?.ownerDocument;
    const devicePixelRatioWatch = this.devicePixelRatioWatch;
    this.devicePixelRatioWatch = undefined;
    if (devicePixelRatioWatch) this.runCleanup(errors, devicePixelRatioWatch);
    const titleSubscription = this.stateTitleSubscription;
    this.stateTitleSubscription = undefined;
    if (titleSubscription) this.runCleanup(errors, () => titleSubscription.dispose());
    const renderSubscription = this.stateRenderSubscription;
    this.stateRenderSubscription = undefined;
    if (renderSubscription) this.runCleanup(errors, () => renderSubscription.dispose());
    const intersectionObserver = this.renderIntersectionObserver;
    const resizeObserver = this.renderResizeObserver;
    this.renderIntersectionObserver = undefined;
    this.renderResizeObserver = undefined;
    if (intersectionObserver) this.runCleanup(errors, () => intersectionObserver.disconnect());
    if (resizeObserver) this.runCleanup(errors, () => resizeObserver.disconnect());
    this.runCleanup(errors, () => this.cancelPendingPaint());
    this.renderRequested = false;
    this.forceScheduledRender = false;
    this.scrollAnimationActive = false;
    this.scrollbarFade = undefined;

    const selectionManager = this.selectionManager;
    this.selectionManager = undefined;
    if (selectionManager) this.runCleanup(errors, () => selectionManager.dispose());

    const inputHandler = this.inputHandler;
    this.inputHandler = undefined;
    if (inputHandler) this.runCleanup(errors, () => inputHandler.dispose());

    const renderer = this.renderer;
    this.renderer = undefined;
    if (renderer) this.runCleanup(errors, () => renderer.dispose());

    // Remove event listeners. The link hover/click listeners are owned and
    // removed by LinkAddon.dispose() (run via the addons loop in dispose()).
    if (this.element) {
      const root = this.element;
      this.runCleanup(errors, () =>
        root.removeEventListener("wheel", this.handleWheel, {
          capture: true,
        } as EventListenerOptions),
      );
      this.runCleanup(errors, () =>
        root.removeEventListener("mousedown", this.handleMouseDown, { capture: true }),
      );
      this.runCleanup(errors, () => root.removeEventListener("touchstart", this.handleTouchStart));
      this.runCleanup(errors, () => root.removeEventListener("touchmove", this.handleTouchMove));
      this.runCleanup(errors, () => root.removeEventListener("mousemove", this.handleMouseMove));
      const focusInListener = this.focusInListener;
      const focusOutListener = this.focusOutListener;
      this.focusInListener = undefined;
      this.focusOutListener = undefined;
      if (focusInListener) {
        this.runCleanup(errors, () => root.removeEventListener("focusin", focusInListener));
      }
      if (focusOutListener) {
        this.runCleanup(errors, () => root.removeEventListener("focusout", focusOutListener));
      }
    }

    // Remove the document-level mouseup (added in open() for scrollbar drag).
    // dispose() clears isOpen before cleanup runs, and the open() error path has
    // already cleared it too, so we can't gate on isOpen here — removeEventListener
    // is a safe no-op when the listener was never added.
    if (ownerDocument) {
      this.runCleanup(errors, () =>
        ownerDocument.removeEventListener("mouseup", this.handleMouseUp),
      );
    }

    if (this.scrollbarHideTimeout) {
      const timeout = this.scrollbarHideTimeout;
      this.scrollbarHideTimeout = undefined;
      this.runCleanup(errors, () => {
        const view = ownerDocument?.defaultView;
        if (view) view.clearTimeout(timeout);
        else globalThis.clearTimeout(timeout);
      });
    }
    this.runCleanup(errors, () => this.stopWaitingForPicture());
    this.runCleanup(errors, () => clearTimeout(this.imageTimer));
    this.runCleanup(errors, () => this.cancelScrollbarFade());
    this.runCleanup(errors, () => this.cancelSmoothScroll());
    this.runCleanup(errors, () => this.appScroll?.dispose());

    const wasmTerm = this.wasmTerm;
    this.wasmTerm = undefined;
    clearTimeout(this.compactTimer);
    this.compactTimer = undefined;
    if (wasmTerm) {
      this.runCleanup(errors, () => this._state?.dispose?.());
      this.runCleanup(errors, () => wasmTerm.free());
    }

    this._state = undefined;
    this.hasDomFocus = false;
    if (this.isDisposed) {
      this.initialStateSource = undefined;
      this.engine = undefined;
    }
    this.setScreenReaderMode(false);
    const root = this.element;
    this.element = undefined;
    this._hostElement = undefined;
    this.canvas = undefined;
    this.textarea = undefined;
    if (root?.parentNode) {
      this.runCleanup(errors, () => root.parentNode?.removeChild(root));
    }
  }

  private assertOpen(): void {
    if (this.isDisposed) {
      throw new Error("Terminal has been disposed");
    }
    if (!this.isOpen) {
      throw new Error("Terminal must be opened before use. Call terminal.open(parent) first.");
    }
  }

  /**
   * Handle mouse move for mouse-report emission and scrollbar dragging. Link
   * hover is owned by LinkAddon, which adds its own mousemove listener.
   */
  private handleMouseMove = (e: MouseEvent): void => {
    if (!this.canvas || !this.renderer || !this._state) return;

    // Report motion to the app when the matching tracking mode is set. Drag
    // (button held) needs 1002/1003; bare move needs 1003. tryEmitMouseReport
    // returns false when the predicate is off, so we fall through to local
    // scrollbar-drag / link-hover handling for non-tracking apps.
    const held = heldButton(e);
    const motionKind = held === MouseButton.None ? MouseEventKind.Move : MouseEventKind.Drag;
    if (this.tryEmitMouseReport(e, motionKind, held)) {
      return;
    }

    if (this.isDraggingScrollbar) {
      this.processScrollbarDrag(e);
    }
  };

  /**
   * Whether Terminal itself consumes this mousemove — an active scrollbar drag,
   * or a motion the app is tracking (DECSET 1002/1003; Shift bypasses).
   * Non-emitting: safe to call alongside handleMouseMove, which still emits the
   * actual mouse report.
   */
  public consumesMouseMove(e: MouseEvent): boolean {
    if (this.isDraggingScrollbar) return true;
    if (!this._state || e.shiftKey) return false;
    return heldButton(e) === MouseButton.None
      ? this._state.hasAnyMotionMouse()
      : this._state.hasButtonMotionMouse();
  }

  /** Whether the user is dragging the scrollbar. */
  public isScrollbarDragging(): boolean {
    return this.isDraggingScrollbar;
  }

  /** Sets the CSS cursor of the terminal, or `null` for the default cursor. */
  public setCursorOverride(cursor: string | null): void {
    this.cursorOverride = cursor;
    this.applyCssCursor();
  }

  private desiredCssCursor(): string {
    if (this.cursorOverride) return this.cursorOverride;
    if (this.isDraggingScrollbar) return "default";
    const hasMouseTracking =
      typeof this._state?.hasMouseTracking === "function" && this._state.hasMouseTracking();
    return hasMouseTracking ? "default" : "text";
  }

  private applyCssCursor(): void {
    if (!this.element) return;
    const next = this.desiredCssCursor();
    if (this.lastRootCursor !== next) {
      this.lastRootCursor = next;
      this.element.style.cursor = next;
    }
  }

  /**
   * Map a mouse event to an absolute buffer cell ({col, bufferRow}), accounting
   * for viewport scroll and the alt-screen (no history). Returns null off-grid.
   * Mirrors the renderer's mapping, with the extra row between rows, so hit-testing
   * matches what is painted.
   */
  public pixelToBufferCell(e: MouseEvent): { col: number; bufferRow: number } | null {
    if (!this.canvas || !this.renderer || !this._state) return null;
    const rect = this.canvas.getBoundingClientRect();
    // Screen offsets are in presentation space; unscale before cell math so
    // hit-testing stays correct under remote-authority scaling.
    const col = Math.floor((e.clientX - rect.left) / this._presentScale / this.renderer.charWidth);
    const viewportRow = Math.floor(
      (e.clientY - rect.top) / this._presentScale / this.renderer.charHeight,
    );
    // Host padding/letterboxing can receive clicks outside the painted grid.
    // In a scrolled viewport those coordinates can otherwise alias a valid,
    // invisible buffer row and activate its link.
    const { cols, rows } = this.renderer.gridSize;
    const stripTop = this.renderer.stripViewportY;
    if (
      !Number.isFinite(col) ||
      !Number.isFinite(viewportRow) ||
      col < 0 ||
      col >= cols ||
      viewportRow < 0 ||
      viewportRow >= (stripTop === null ? rows : rows + 1)
    )
      return null;
    const sb = this._state.isAlternateScreen() ? 0 : this._state.getScrollbackLength();
    const viewportY = stripTop ?? Math.max(0, Math.floor(this.getViewportY()));
    // The painted strip can still show rows that were cleared since.
    return { col, bufferRow: Math.max(0, sb - viewportY + viewportRow) };
  }

  /**
   * Encode and emit a mouse report when the app has enabled the relevant
   * tracking mode for THIS event kind. Returns true when a report was emitted
   * (caller then short-circuits its local behaviour).
   *
   * Gating (live getMode(1000/1002/1003) all alias hasMouseTracking(), so each
   * kind must check its own predicate):
   *   - Press/Release: hasMouseTracking(); X10 has no release.
   *   - Drag (button held + move): hasButtonMotionMouse() (1002/1003).
   *   - Move (no button + move): hasAnyMotionMouse() (1003).
   *   - Wheel: hasMouseTracking().
   * Holding Shift bypasses reporting (local selection), and an active scrollbar
   * drag never reports. A mousedown landing on the scrollbar gutter is NOT
   * reported so local scrollbar handling keeps the click.
   */
  private tryEmitMouseReport(e: MouseEvent, kind: MouseEventKind, button: MouseButton): boolean {
    if (!this.canvas || !this.renderer || !this._state) return false;
    if (e.shiftKey) return false;
    if (this.isDraggingScrollbar) return false;
    if (
      this.localLinkMouseDown &&
      (kind === MouseEventKind.Drag ||
        kind === MouseEventKind.Move ||
        (kind === MouseEventKind.Release && button === MouseButton.Left))
    )
      return false;

    switch (kind) {
      case MouseEventKind.Press:
      case MouseEventKind.Wheel:
        if (!this._state.hasMouseTracking()) return false;
        break;
      case MouseEventKind.Release:
        if (!this._state.hasMouseTracking()) return false;
        if (this._state.isX10Mouse()) return false;
        break;
      case MouseEventKind.Drag:
        if (!this._state.hasButtonMotionMouse()) return false;
        break;
      case MouseEventKind.Move:
        if (!this._state.hasAnyMotionMouse()) return false;
        break;
    }

    const rect = this.canvas.getBoundingClientRect();
    // Some events (notably WheelEvent under happy-dom) omit client coords; treat
    // a missing/non-finite coordinate as the canvas origin so we report cell 0,0
    // rather than NaN bytes.
    const clientX = Number.isFinite(e.clientX) ? e.clientX : rect.left;
    const clientY = Number.isFinite(e.clientY) ? e.clientY : rect.top;
    // Unscale into terminal space so cell and SGR-Pixel reports stay correct
    // under remote-authority presentation scaling.
    const mouseX = (clientX - rect.left) / this._presentScale;

    // Scrollbar gutter guard for the initial mousedown: mirror handleMouseDown's
    // hit-test (rightmost 8px). isDraggingScrollbar is only set AFTER a drag
    // begins, so it cannot guard the first click — this does.
    if (kind === MouseEventKind.Press) {
      const scrollbackLength = this._state.getScrollbackLength();
      if (scrollbackLength > 0) {
        const scrollbarX = rect.width / this._presentScale - 8; // width 8 matches the renderer
        if (mouseX >= scrollbarX) return false;
      }
    }

    // During a sub-row scroll the canvas begins with an extra row above the grid.
    const gridTop = this.renderer.stripViewportY === null ? 0 : this.renderer.charHeight;
    const mouseY = (clientY - rect.top) / this._presentScale - gridTop;
    // SGR-Pixels (1016) reports terminal-space pixels; every other mode reports cells.
    // Pixel coords feed the encoder raw (no +1, see mouse.ts). The canvas grid starts
    // at its top-left with no padding, so CSS px mouseX/mouseY are terminal-space.
    const pixel = this._state.getMode(1016, false) === true;
    // A drag and its release can lie outside the canvas: cells end at the last one of the grid.
    const { cols, rows } = this._state.getDimensions();
    const col = pixel
      ? Math.max(0, Math.round(mouseX))
      : Math.max(0, Math.min(cols - 1, Math.floor(mouseX / this.renderer.charWidth)));
    const row = pixel
      ? Math.max(0, Math.round(mouseY))
      : Math.max(0, Math.min(rows - 1, Math.floor(mouseY / this.renderer.charHeight)));

    // Suppress duplicate motion reports for the same cell — a tracking app
    // (1002/1003) only cares about cell transitions, and a browser fires a
    // mousemove per pixel. Pixel mode (1016) is exempt: it reports raw motion.
    // The event is still "consumed" (return true) so local hover/scroll stays
    // suppressed while tracking is active.
    const isMotion = kind === MouseEventKind.Drag || kind === MouseEventKind.Move;
    const sgr = this._state.getMode(1006, false) === true;
    const reportCell = [
      col,
      row,
      cols,
      rows,
      pixel,
      sgr,
      this._state.hasButtonMotionMouse(),
      this._state.hasAnyMotionMouse(),
    ].join();
    if (isMotion && !pixel && reportCell === this.lastMouseReportCell) return true;

    // X10 reports carry no modifier bits.
    const x10 = this._state.isX10Mouse();
    const mods = x10
      ? { shift: false, alt: false, ctrl: false }
      : { shift: e.shiftKey, alt: e.altKey, ctrl: e.ctrlKey };

    const bytes = encodeMouseReport({ kind, button, col, row, mods, sgr, pixel });
    if (bytes === null) return false;
    this.emitControlData(bytes);
    this.lastMouseReportCell = reportCell;
    return true;
  }

  /**
   * Emit DECSET 1004 focus reports (ESC[I focus-in / ESC[O focus-out) to the PTY
   * when the app enabled focus-event tracking. Driven by bubbling focusin/focusout
   * on the renderer-owned root so the hidden-textarea focus is observed.
   *
   * When autoFocus is enabled, its attach-time focus is suppressed so it does
   * not send a phantom ESC[I.
   */
  private handleFocusReport(focused: boolean): void {
    if (focused && this.suppressNextFocusReport) {
      this.suppressNextFocusReport = false;
      return;
    }
    if (!this._state?.hasFocusEvents()) return;
    this.emitControlData(focused ? "\x1b[I" : "\x1b[O");
  }

  /** Route already-encoded terminal reports without UTF-8 re-encoding bytes. */
  private emitControlData(data: string): void {
    if (this.backend === "wasm") {
      this.dataEmitter.fire(data);
      return;
    }
    this.controlDataEmitter.fire(controlStringToBytes(data));
  }

  /**
   * Normalize a browser wheel delta into terminal lines for normal scrollback.
   * Positive means scroll down; negative means scroll up.
   */
  private wheelDeltaToLines(e: WheelEvent): number {
    if (e.deltaMode === WheelEvent.DOM_DELTA_PIXEL) {
      const lineHeight = this.renderer?.getMetrics()?.height ?? 20;
      return e.deltaY / lineHeight;
    }
    if (e.deltaMode === WheelEvent.DOM_DELTA_LINE) {
      return e.deltaY;
    }
    if (e.deltaMode === WheelEvent.DOM_DELTA_PAGE) {
      return e.deltaY * this.rows;
    }
    return e.deltaY / 33;
  }

  /**
   * Alternate-scroll maps wheel intent to arrow-key taps. Browser wheel events are
   * usually pixel deltas, where a traditional mouse notch is around 100-120 px; 33 px
   * per tap gives about three arrows per notch while still letting fractional
   * touchpad deltas accumulate.
   */
  private wheelDeltaToAlternateArrowLines(e: WheelEvent): number {
    if (e.deltaMode === WheelEvent.DOM_DELTA_PIXEL) {
      return e.deltaY / 33;
    }
    if (e.deltaMode === WheelEvent.DOM_DELTA_LINE) {
      return e.deltaY;
    }
    if (e.deltaMode === WheelEvent.DOM_DELTA_PAGE) {
      return e.deltaY * this.rows;
    }
    return e.deltaY / 33;
  }

  /**
   * Mouse-tracking wheel reports are discrete terminal button events (64/65/66/67).
   * Trackpads deliver many small pixel deltas, so accumulate fractional ticks
   * instead of turning every nonzero browser event into a full terminal report.
   */
  private wheelDeltaToMouseTrackingTicks(e: WheelEvent, axis: "x" | "y"): number {
    const delta = axis === "x" ? e.deltaX : e.deltaY;
    if (e.deltaMode === WheelEvent.DOM_DELTA_PIXEL) {
      return delta / 33;
    }
    if (e.deltaMode === WheelEvent.DOM_DELTA_LINE) {
      return delta;
    }
    if (e.deltaMode === WheelEvent.DOM_DELTA_PAGE) {
      return delta * this.rows;
    }
    return delta / 33;
  }

  private consumeMouseTrackingWheelTicks(
    axis: "x" | "y",
    deltaTicks: number,
    gestureStart: boolean,
  ): number {
    if (axis === "x") {
      const [whole, remainder] = splitWheelTicks(
        this.mouseTrackingWheelRemainderX,
        deltaTicks,
        gestureStart,
      );
      this.mouseTrackingWheelRemainderX = remainder;
      return whole;
    }
    const [whole, remainder] = splitWheelTicks(
      this.mouseTrackingWheelRemainderY,
      deltaTicks,
      gestureStart,
    );
    this.mouseTrackingWheelRemainderY = remainder;
    return whole;
  }

  private cancelWheelClick(): void {
    if (this.wheelClickTimer === undefined) return;
    clearTimeout(this.wheelClickTimer);
    this.wheelClickTimer = undefined;
  }

  private emitSyntheticArrowKey(direction: "up" | "down"): void {
    const key = direction === "up" ? Key.UP : Key.DOWN;

    // Frame backend: let the producer's key encoder apply DECCKM and the Kitty keyboard
    // protocol. This intentionally emits a press only: alternate-scroll sends arrow
    // bytes, not a full physical key lifecycle. Avoiding a paired release prevents
    // asynchronous transport reordering between the two events.
    if (!this.wasmTerm) {
      this.keyInputEmitter.fire({ action: KeyAction.PRESS, key, mods: Mods.NONE });
      return;
    }

    // WASM/web backend: emit the same bytes a bare arrow key would produce. The
    // normal/application cursor split is the only mode-dependent piece for
    // unmodified arrows.
    const applicationCursor = this._state?.getMode(1, false) === true;
    if (direction === "up") {
      this.dataEmitter.fire(applicationCursor ? "\x1bOA" : "\x1b[A");
    } else {
      this.dataEmitter.fire(applicationCursor ? "\x1bOB" : "\x1b[B");
    }
  }

  /** Y of the finger that drives the scrollback, or null when no single finger is down. */
  private touchScrollY: number | null = null;
  /** True once the touch that is ending has scrolled; such a touch does not focus the terminal. */
  private touchDragged = false;

  // One finger drags the same path a wheel uses: the scrollback, mouse reports
  // to a program that asked for them, or arrow keys on the alternate screen.
  // Touch selection is not supported.
  private handleTouchStart = (e: TouchEvent): void => {
    this.touchScrollY = e.touches.length === 1 ? e.touches[0]!.clientY : null;
    this.touchDragged = false;
  };

  private handleTouchMove = (e: TouchEvent): void => {
    if (this.touchScrollY === null || e.touches.length !== 1) return;
    const { clientX, clientY } = e.touches[0]!;
    const deltaY = this.touchScrollY - clientY;
    this.touchScrollY = clientY;
    if (deltaY !== 0) this.touchDragged = true;
    e.preventDefault();
    this.handleWheel(
      new WheelEvent("wheel", {
        deltaY,
        deltaMode: WheelEvent.DOM_DELTA_PIXEL,
        clientX,
        clientY,
      }),
    );
  };

  private handleWheel = (e: WheelEvent): void => {
    e.preventDefault();
    e.stopPropagation();
    const gestureStart = e.timeStamp - this.lastWheelTimeStamp > WHEEL_GESTURE_GAP_MS;
    this.lastWheelTimeStamp = e.timeStamp;

    if (this.customWheelEventHandler && this.customWheelEventHandler(e)) {
      return;
    }

    // Mouse tracking active (any screen): report wheel as buttons 64/65
    // (vertical) and 66/67 (horizontal), then stop. An axis with delta 0 carries
    // no intent, so skip it to avoid spurious reports to the tracking app.
    if (this._state?.hasMouseTracking() && !e.shiftKey) {
      this.alternateWheelLineRemainder = 0;
      const verticalTicks = this.consumeMouseTrackingWheelTicks(
        "y",
        this.wheelDeltaToMouseTrackingTicks(e, "y"),
        gestureStart,
      );
      if (verticalTicks !== 0) {
        // Snapshot the screen before the app can answer the reports.
        this.appScroll?.noteInput(verticalTicks > 0 ? 1 : -1, this._state!, performance.now());
        const button = verticalTicks < 0 ? MouseButton.WheelUp : MouseButton.WheelDown;
        const ticks = Math.min(Math.abs(verticalTicks), 5);
        for (let i = 0; i < ticks; i++) {
          this.tryEmitMouseReport(e, MouseEventKind.Wheel, button);
        }
      }
      const horizontalTicks = this.consumeMouseTrackingWheelTicks(
        "x",
        this.wheelDeltaToMouseTrackingTicks(e, "x"),
        gestureStart,
      );
      if (horizontalTicks !== 0) {
        const button = horizontalTicks < 0 ? MouseButton.WheelLeft : MouseButton.WheelRight;
        const ticks = Math.min(Math.abs(horizontalTicks), 5);
        for (let i = 0; i < ticks; i++) {
          this.tryEmitMouseReport(e, MouseEventKind.Wheel, button);
        }
      }
      return;
    }

    this.mouseTrackingWheelRemainderX = 0;
    this.mouseTrackingWheelRemainderY = 0;

    const isAltScreen = this._state?.isAlternateScreen() ?? false;

    // Alt-scroll (DEC 1007, default on) translates wheel to arrow taps on the
    // alternate screen. A program can disable it (`1007l`) to take raw scroll;
    // when off we swallow the wheel (the alt screen has no scrollback to pan).
    if (isAltScreen && this._state?.getMode(1007, false) === false) {
      this.alternateWheelLineRemainder = 0;
      return;
    }

    if (isAltScreen) {
      const deltaLines = this.wheelDeltaToAlternateArrowLines(e);
      if (deltaLines === 0) return;

      const [wholeLines, remainder] = splitWheelTicks(
        this.alternateWheelLineRemainder,
        deltaLines,
        gestureStart,
      );
      this.alternateWheelLineRemainder = remainder;
      if (wholeLines === 0) return;

      const direction = wholeLines > 0 ? "down" : "up";
      this.appScroll?.noteInput(wholeLines > 0 ? 1 : -1, this._state!, performance.now());
      const count = Math.min(Math.abs(wholeLines), 5);
      for (let i = 0; i < count; i++) {
        this.emitSyntheticArrowKey(direction);
      }
    } else {
      this.alternateWheelLineRemainder = 0;
      const deltaLines = this.wheelDeltaToLines(e);
      // A follow-up event means the pending gesture start was a stream.
      this.cancelWheelClick();

      if (deltaLines !== 0) {
        // deltaY > 0 = scroll down (decrease viewportY)
        // deltaY < 0 = scroll up (increase viewportY)
        this.reconcileViewportForScrollback();
        // Accumulate on a glide's pending target so no distance is dropped.
        const base = this.scrollAnimationActive ? this.targetViewportY : this.viewportY;
        this.smoothScrollTo(base - deltaLines);
        if (this.isDisposed) return;
        // A lone slow wheel click is ~0.25 rows on macOS; once no follow-up
        // arrives, finish it as a full click like Ghostty. Streams never lift.
        if (gestureStart && Math.abs(deltaLines) < WHEEL_CLICK_ROWS) {
          const rest = Math.sign(deltaLines) * WHEEL_CLICK_ROWS - deltaLines;
          this.wheelClickTimer = setTimeout(() => {
            this.wheelClickTimer = undefined;
            const pending = this.scrollAnimationActive ? this.targetViewportY : this.viewportY;
            this.smoothScrollTo(pending - rest);
          }, WHEEL_CLICK_MS);
        }
        if (this.options.pixelScroll) this.scheduleScrollSettle();
      }
    }
  };

  /** Cmd/Ctrl-left gestures belong to local links, including the release if
   * the user lets go of the modifier first. Never send the same click to a TUI. */
  private localLinkMouseDown = false;

  /** Bits of the buttons whose press was reported. The release is heard on the whole document, and
   * the program only gets that of a press it knows. */
  private reportedButtons = 0;

  private handleMouseDown = (e: MouseEvent): void => {
    if (this.options.pixelScroll) this.snapViewportToRow();
    if (!this.canvas || !this.renderer || !this._state) return;
    if (e.button === 0 && !this.nativeSelectionSuppressed) {
      this.textarea?.focus({ preventScroll: true });
    }

    if (e.button === 0) {
      this.localLinkMouseDown = !!this.linkAddon && (e.metaKey || e.ctrlKey);
      if (this.localLinkMouseDown) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
    }

    // Mouse tracking takes precedence over scrollbar/selection. A gutter click,
    // a Shift-held click, or an active scrollbar drag returns false here and
    // falls through to the local scrollbar handling below.
    if (
      e.button <= MouseButton.Right &&
      this.tryEmitMouseReport(e, MouseEventKind.Press, e.button)
    ) {
      this.reportedButtons |= 1 << e.button;
      // A leftover local selection (e.g. Shift-made) would otherwise never
      // clear: stopPropagation below suppresses SelectionManager's own
      // mousedown, which is the normal click-to-clear path.
      this.selectionManager?.clearSelection();
      e.preventDefault();
      e.stopPropagation();
      return;
    }

    // The focus and mouse reports above may have made a listener dispose the terminal.
    const scrollbackLength = this.getScrollbackLength();
    if (scrollbackLength === 0) return;

    const rect = this.canvas.getBoundingClientRect();
    const mouseX = e.clientX - rect.left;
    const mouseY = e.clientY - rect.top;

    // Match the renderer's scrollbar logic. The rect dimensions are already in CSS pixels.
    const canvasWidth = rect.width;
    const canvasHeight = rect.height;
    const scrollbarWidth = 8;
    const scrollbarX = canvasWidth - scrollbarWidth;
    const scrollbarPadding = 4;

    if (mouseX >= scrollbarX && mouseX <= scrollbarX + scrollbarWidth) {
      // Prevent default and stop propagation to prevent text selection
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation(); // Stop SelectionManager from seeing this event

      const scrollbarTrackHeight = canvasHeight - scrollbarPadding * 2;
      const visibleRows = this.renderer.gridSize.rows;
      const totalLines = scrollbackLength + visibleRows;
      const thumbHeight = Math.max(20, (visibleRows / totalLines) * scrollbarTrackHeight);
      const scrollPosition = this.viewportY / scrollbackLength;
      const thumbY = scrollbarPadding + (scrollbarTrackHeight - thumbHeight) * (1 - scrollPosition);

      if (mouseY >= thumbY && mouseY <= thumbY + thumbHeight) {
        this.isDraggingScrollbar = true;
        this.applyCssCursor();
        this.scrollbarDragStart = mouseY;
        this.scrollbarDragStartViewportY = this.viewportY;

        if (this.canvas) {
          this.canvas.style.userSelect = "none";
          this.canvas.style.webkitUserSelect = "none";
        }
      } else {
        const relativeY = mouseY - scrollbarPadding;
        const scrollFraction = 1 - relativeY / scrollbarTrackHeight; // Inverted: top = 1, bottom = 0
        const targetViewportY = Math.round(scrollFraction * scrollbackLength);
        this.scrollToOffset(Math.max(0, Math.min(scrollbackLength, targetViewportY)));
      }
    }
  };

  private handleMouseUp = (e?: MouseEvent): void => {
    if (e) {
      // Report release (button irrelevant in SGR). Falls through either way so
      // any active scrollbar-drag flag is still cleared below.
      if (this.reportedButtons & (1 << e.button)) {
        this.tryEmitMouseReport(e, MouseEventKind.Release, e.button);
      }
      this.reportedButtons &= ~(1 << e.button);
    }
    if (!e || e.button === 0) this.localLinkMouseDown = false;

    if (this.isDraggingScrollbar) {
      this.isDraggingScrollbar = false;
      this.applyCssCursor();
      this.scrollbarDragStart = null;

      if (this.canvas) {
        this.canvas.style.userSelect = "none";
        this.canvas.style.webkitUserSelect = "none";
      }

      if (this.scrollbarVisible && this.getScrollbackLength() > 0) {
        this.showScrollbar();
      }
    }
  };

  private processScrollbarDrag(e: MouseEvent): void {
    if (!this.canvas || !this.renderer || !this._state || this.scrollbarDragStart === null) return;

    const scrollbackLength = this._state.getScrollbackLength();
    if (scrollbackLength === 0) return;

    const rect = this.canvas.getBoundingClientRect();
    const mouseY = e.clientY - rect.top;

    const deltaY = mouseY - this.scrollbarDragStart;

    // The rect height is already in CSS pixels.
    const canvasHeight = rect.height;
    const scrollbarPadding = 4;
    const scrollbarTrackHeight = canvasHeight - scrollbarPadding * 2;
    const visibleRows = this.renderer.gridSize.rows;
    const totalLines = scrollbackLength + visibleRows;
    const thumbHeight = Math.max(20, (visibleRows / totalLines) * scrollbarTrackHeight);
    const travel = scrollbarTrackHeight - thumbHeight;
    if (travel <= 0) return;

    // Note: thumb moves in opposite direction to viewport (thumb down = scroll down = viewportY decreases)
    const scrollFraction = -deltaY / travel;
    const viewportDelta = Math.round(scrollFraction * scrollbackLength);

    const newViewportY = this.scrollbarDragStartViewportY + viewportDelta;
    this.scrollToOffset(Math.max(0, Math.min(scrollbackLength, newViewportY)));
  }

  private showScrollbar(): void {
    if (this.isDisposed) return;
    if (this.scrollbarHideTimeout) {
      window.clearTimeout(this.scrollbarHideTimeout);
      this.scrollbarHideTimeout = undefined;
    }

    if (!this.scrollbarVisible) {
      this.scrollbarVisible = true;
      this.scrollbarOpacity = 0;
      this.fadeInScrollbar();
    } else {
      this.cancelScrollbarFade();
      this.scrollbarOpacity = 1;
      this.scheduleRender();
    }

    if (!this.isDraggingScrollbar) {
      this.scrollbarHideTimeout = window.setTimeout(() => {
        this.hideScrollbar();
      }, this.SCROLLBAR_HIDE_DELAY_MS);
    }
  }

  private hideScrollbar(): void {
    if (this.scrollbarHideTimeout) {
      window.clearTimeout(this.scrollbarHideTimeout);
      this.scrollbarHideTimeout = undefined;
    }

    if (this.scrollbarVisible) {
      this.fadeOutScrollbar();
    }
  }

  private cancelScrollbarFade(): void {
    this.scrollbarFade = undefined;
  }

  private hideScrollbarImmediately(): void {
    if (this.scrollbarHideTimeout) {
      window.clearTimeout(this.scrollbarHideTimeout);
      this.scrollbarHideTimeout = undefined;
    }

    this.cancelScrollbarFade();

    if (!this.scrollbarVisible && this.scrollbarOpacity === 0) return;

    this.scrollbarVisible = false;
    this.scrollbarOpacity = 0;
    this.scheduleRender();
  }

  private fadeInScrollbar(): void {
    this.cancelScrollbarFade();
    this.scrollbarFade = {
      startOpacity: this.scrollbarOpacity,
      targetOpacity: 1,
    };
    this.scheduleRender();
  }

  private fadeOutScrollbar(): void {
    this.cancelScrollbarFade();
    this.scrollbarFade = {
      startOpacity: this.scrollbarOpacity,
      targetOpacity: 0,
    };
    this.scheduleRender();
  }

  private advanceScrollbarFade(timestamp: number): void {
    const fade = this.scrollbarFade;
    if (!fade) return;
    fade.startTime ??= timestamp;
    const elapsed = Math.max(0, timestamp - fade.startTime);
    const progress = Math.min(elapsed / this.SCROLLBAR_FADE_DURATION_MS, 1);
    this.scrollbarOpacity = fade.startOpacity + (fade.targetOpacity - fade.startOpacity) * progress;
    if (progress < 1) return;

    this.scrollbarOpacity = fade.targetOpacity;
    if (fade.targetOpacity === 0) this.scrollbarVisible = false;
    this.scrollbarFade = undefined;
  }

  /**
   * Process any pending terminal responses and emit them via onData.
   *
   * This handles escape sequences that require the terminal to send a response
   * back to the PTY, such as:
   * - DSR 6 (cursor position): Shell sends \x1b[6n, terminal responds with \x1b[row;colR
   * - DSR 5 (operating status): Shell sends \x1b[5n, terminal responds with \x1b[0n
   *
   * Without this, shells like nushell that rely on cursor position queries
   * will hang waiting for a response that never comes.
   */
  private processTerminalResponses(): void {
    const vt = this.wasmTerm;
    if (!vt) return;

    for (let chunks = 0; this.wasmTerm === vt && vt.hasResponse(); chunks++) {
      if (chunks >= MAX_WASM_RESPONSE_CHUNKS_PER_WRITE) {
        throw new RangeError(
          `Terminal generated more than ${MAX_WASM_RESPONSE_CHUNKS_PER_WRITE} response chunks for one write`,
        );
      }
      const response = vt.readResponse();
      if (response === null) {
        throw new Error("Terminal reported a pending response but returned no bytes");
      }
      // Preserve ordering and drain the complete queue. One write can generate
      // more than the WASM wrapper's fixed response-buffer chunk.
      this.dataEmitter.fire(response);
      if (this.wasmTerm !== vt) return;
    }
  }

  /**
   * Query terminal mode state
   *
   * @param mode Mode number (e.g., 2004 for bracketed paste)
   * @param isAnsi True for ANSI modes, false for DEC modes (default: false)
   * @returns true if mode is enabled
   */
  public getMode(mode: number, isAnsi: boolean = false): boolean {
    this.assertOpen();
    return this._state!.getMode(mode, isAnsi);
  }

  /** Whether the program enabled bracketed paste (mode 2004). Throws before `open()`. */
  public hasBracketedPaste(): boolean {
    this.assertOpen();
    return this._state!.hasBracketedPaste();
  }

  /** Whether the program enabled focus reporting (mode 1004). Throws before `open()`. */
  public hasFocusEvents(): boolean {
    this.assertOpen();
    return this._state!.hasFocusEvents();
  }

  /** Whether the program asked for mouse events. Throws before `open()`. */
  public hasMouseTracking(): boolean {
    this.assertOpen();
    return this._state!.hasMouseTracking();
  }
}
