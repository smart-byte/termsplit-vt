/**
 * Entry point for the in-process WASM backend (`@termsplit/terminal/wasm`).
 *
 * Everything re-exported here pulls in `vt-engine.ts` and the generated VT
 * WASM artifact it loads as a separate file. Import from this subpath when the
 * in-process VT runs in the browser; import `@termsplit/terminal` (and
 * optionally `@termsplit/terminal/frames`) when rendering remote or streamed
 * frames so the WASM binary never enters the bundle.
 */

export { init, getEngine, createWasmTerminal } from "./wasm-local";

// Re-export the entire WASM-free root surface so WASM consumers can import
// Terminal, renderers, addons, and types from one entry point.
export * from "./index";

export { VtEngine, VtTerminal, VtTerminalGroup, KeyEncoder, WasmStateSource } from "./vt-engine";
export type {
  BufferPoint,
  WasmSource,
  VtClipboardRead,
  VtTerminalColors,
  VtTerminalConfig,
  VtTerminalEvent,
} from "./vt-engine";
export { DirtyState, KittyKeyFlags } from "./types";
export type { RenderStateCursor, RenderStateColors } from "./types";
export { WasmKeyEncoder } from "./wasm-key-encoder";

export { createStateSource } from "./sources/factory";
export type {
  StateSourceBackend,
  StateSourceHandle,
  CreateStateSourceOptions,
} from "./sources/factory";
