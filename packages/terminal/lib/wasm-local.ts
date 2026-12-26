// Browser-only entry. Import leaf modules to keep the frame adapter out of minimal site builds.
import { VtEngine, type WasmSource } from "./vt-engine";
import { Terminal } from "./terminal";
import type { ITerminalCommonOptions } from "./interfaces";

// Shared module-level instance that backs the init() and getEngine() globals.
let engineInstance: VtEngine | null = null;

/**
 * Load the WASM module once. Call before getEngine()/createWasmTerminal().
 * Idempotent. `source` locates the binary when the bundler does not copy it
 * (see VtEngine.load()).
 */
export async function init(source?: WasmSource): Promise<void> {
  if (engineInstance) return;
  engineInstance = await VtEngine.load(source);
}

/**
 * Get the initialized shared VtEngine instance. Throws if init() wasn't called.
 */
export function getEngine(): VtEngine {
  if (!engineInstance) {
    throw new Error(
      "@termsplit/terminal/wasm not initialized. Call init() before getEngine().\n" +
        "Example:\n" +
        '  import { init, getEngine, Terminal } from "@termsplit/terminal/wasm";\n' +
        "  await init();\n" +
        "  const term = new Terminal({ engine: getEngine() });\n\n" +
        "For test isolation, load a dedicated instance instead:\n" +
        '  import { VtEngine } from "@termsplit/terminal/wasm";\n' +
        "  const engine = await VtEngine.load();\n" +
        "  const term = new Terminal({ engine });",
    );
  }
  return engineInstance;
}

/**
 * Convenience for the WASM backend: init() the shared module and build a Terminal bound to
 * it. The main entry does not offer this because it must stay WASM-free.
 */
export async function createWasmTerminal(options: ITerminalCommonOptions = {}): Promise<Terminal> {
  await init();
  return new Terminal({ ...options, engine: getEngine() });
}

export type { Terminal };
export { Key, KeyAction, KeyEncoderOption, Mods } from "./types";
export { WebGPURenderer } from "./webgpu-renderer";
