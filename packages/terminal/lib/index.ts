/**
 * Public API for @termsplit/terminal — the WASM-free renderer & widget entry.
 *
 * This entry contains NO runtime reference to the WASM module (`vt-engine.ts`
 * and its generated VT WASM artifact). The in-process WASM backend lives
 * behind `@termsplit/terminal/wasm` (`lib/wasm.ts`), and the streamed frame
 * protocol adapter lives behind `@termsplit/terminal/frames` (`lib/frames.ts`).
 */

export { Terminal, UnsupportedBackendOperationError } from "./terminal";
export type {
  TerminalBackendOperation,
  TerminalListenerError,
  TerminalPublicEventName,
  TerminalSizeAuthority,
  TerminalSizePresentation,
} from "./terminal";

export type {
  ITerminalOptions,
  ITerminalCommonOptions,
  ITerminalRuntimeOptions,
  FrameTerminalOptions,
  WasmTerminalOptions,
  TerminalBackend,
  ITheme,
  ITerminalAddon,
  ITerminalCore,
  ITerminalApi,
  ITerminalDecorations,
  DefaultAddonName,
  IDisposable,
  IEvent,
  IBufferRange,
  IBufferLine,
  IBufferCell,
  IKeyEvent,
  IClipboardProvider,
  ITerminalNotification,
  IKittyNotification,
  IKittyNotificationSupport,
  IUnknownSequence,
  ITerminalProgress,
  ClipboardSelectionType,
  IUnicodeVersionProvider,
} from "./interfaces";

export {
  CellFlags,
  Key,
  KeyAction,
  KeyEncoderOption,
  Mods,
  UL_STYLE_MASK,
  UL_STYLE_SHIFT,
  UlStyle,
} from "./types";
export type {
  KeyEvent,
  TerminalCell,
  GraphicsPlacement,
  RGB,
  Cursor,
  TerminalKeyInput,
} from "./types";

export { CanvasRenderer } from "./renderer";
export { WebGPURenderer } from "./webgpu-renderer";
export { RenderCoordinator, getSharedRenderCoordinator } from "./render-coordinator";
export type { RenderCoordinatorOptions } from "./render-coordinator";
export { configureWebGPUResources, prepareTerminalCanvasRead } from "./webgpu-config";
export type { WebGPUResourceLimits, WebGPURendererStatus } from "./webgpu-config";
export type {
  RendererOptions,
  FontMetrics,
  IRenderable,
  IScrollbackProvider,
  TerminalRenderer,
} from "./renderer";
export { TerminalSearch } from "./search";
export type {
  ISearchOptions,
  ISearchDecorationOptions,
  SearchMatch,
  SearchResults,
  TerminalSearchDeps,
} from "./search";
export { fontMetricsMatch } from "./font-fingerprint";
export type { FontFingerprint, FingerprintMetrics } from "./font-fingerprint";
export type { FontUnitMetrics } from "./font-metrics";
export { TERMINAL_RUNTIME_LIMITS } from "./runtime-validation";

export type { IStateSource, RenderScrollDamage } from "./state-source";
export { InputHandler } from "./input-handler";
export { EventEmitter } from "./event-emitter";
export { SelectionManager } from "./selection-manager";
export type { SelectionCoordinates } from "./selection-manager";

export { FitAddon } from "./addons/fit";
export type { ITerminalDimensions } from "./addons/fit";
export { SearchAddon } from "./addons/search-addon";
export { LinkAddon } from "./addons/link-addon";

export { OSC8LinkProvider } from "./providers/osc8-link-provider";
export {
  createBrowserLinkHandler,
  DEFAULT_ALLOWED_URI_SCHEMES,
  isUriSchemeAllowed,
  UrlRegexProvider,
} from "./providers/url-regex-provider";
export type {
  BrowserLinkHandlerOptions,
  LinkActivationBlockedEvent,
  LinkActivationBlockedReason,
  UrlRegexProviderOptions,
} from "./providers/url-regex-provider";
export { LinkDetector } from "./link-detector";
export { rangeHasHyperlink } from "./link-range";
export type { ILink, ILinkActivationTarget, ILinkProvider, IBufferCellPosition } from "./types";
export {
  bufferLineToRowText,
  collectSoftWrappedBufferLine,
  joinSoftWrappedRows,
  positionForLogicalTextIndex,
  rangeForLogicalTextSpan,
  stripLeadingBlanksFromRowText,
} from "./text-extraction";
export type {
  CollectSoftWrappedBufferLineOptions,
  JoinSoftWrappedRowsOptions,
  LogicalRowSegment,
  LogicalRowText,
  RowTextOptions,
  TerminalRowText,
} from "./text-extraction";
