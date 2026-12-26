/**
 * Test helpers for isolated Terminal instances.
 */

import { VtEngine } from "./vt-engine";
import type { ITerminalCommonOptions } from "./interfaces";
import type { IStateSource } from "./state-source";
import { Terminal } from "./terminal";

type IsolatedTerminalOptions = ITerminalCommonOptions & { state?: IStateSource };

/**
 * Creates a Terminal with exactly one backend. `state` selects the frame backend without
 * loading WASM; otherwise a dedicated VtEngine keeps the test isolated from other tests.
 */
export async function createIsolatedTerminal(
  options: IsolatedTerminalOptions = {},
): Promise<Terminal> {
  const { state, ...commonOptions } = options;
  if (state) {
    return new Terminal({ ...commonOptions, state });
  }
  const engine = await VtEngine.load();
  return new Terminal({ ...commonOptions, engine });
}
