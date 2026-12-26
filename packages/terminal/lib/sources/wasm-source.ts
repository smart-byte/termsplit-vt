/**
 * WasmStateSource lives in `../ghostty`, co-located with VtTerminal so `terminal.ts`
 * can build it via `ghostty.wrapStateSource()` without a value import. This module is a
 * back-compat re-export for existing importers (sources/factory.ts, the /wasm entry, tests).
 */

export { WasmStateSource } from "../vt-engine";
