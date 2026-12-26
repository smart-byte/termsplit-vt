import type { FrameUpdate } from "../types/frame";
import { VtEngine, type VtTerminal } from "../vt-engine";
import { WasmStateSource } from "./wasm-source";
import { FrameStateSource } from "./frame-source";

/** Backend that `createStateSource()` builds: `"frames"` needs no WebAssembly, `"wasm"` runs the engine in the page. */
export type StateSourceBackend = "frames" | "wasm";

interface StateSourceDimensions {
  cols?: number;
  rows?: number;
}

/** Options of `createStateSource()`. The `wasm` backend needs a loaded `VtEngine`; the `frames` backend needs none. */
export type CreateStateSourceOptions =
  | (StateSourceDimensions & {
      backend: "frames";
      engine?: never;
    })
  | (StateSourceDimensions & {
      backend: "wasm";
      /** A loaded VtEngine module owned by the caller. */
      engine: VtEngine;
    });

/**
 * A pluggable state-source handle. `kind` tells callers how to feed it:
 *   - "frame": call `feedFrame(frame)` with streamed FrameUpdates.
 *   - "bytes": call `feedBytes(bytes)` with raw PTY output bytes, then `sync()`.
 * The renderer consumes `source` (an IStateSource) identically either way.
 */
export type StateSourceHandle =
  | {
      kind: "frame";
      source: FrameStateSource;
      feedFrame: (frame: FrameUpdate) => void;
      sync: () => void;
      dispose: () => void;
    }
  | {
      kind: "bytes";
      source: WasmStateSource;
      feedBytes: (bytes: Uint8Array) => void;
      /** Sync render state after feeding bytes. */
      sync: () => void;
      dispose: () => void;
    };

/**
 * Creates a state source without a `Terminal`. `frames` returns a FrameStateSource fed with
 * `feedFrame`; `wasm` creates a terminal in the given engine and returns a source fed with raw
 * bytes through `feedBytes`. Throws a TypeError for an unknown backend, for `engine` with `frames`,
 * and for a missing `engine` with `wasm`.
 */
export function createStateSource(opts: CreateStateSourceOptions): StateSourceHandle {
  const backend = (opts as { backend?: unknown })?.backend;
  if (backend !== "frames" && backend !== "wasm") {
    throw new TypeError('createStateSource: `backend` must be "frames" or "wasm"');
  }
  if (backend === "frames") {
    if ((opts as { engine?: VtEngine }).engine !== undefined) {
      throw new TypeError('createStateSource: backend "frames" does not accept `engine`');
    }
    const src = new FrameStateSource(opts.cols ?? 80, opts.rows ?? 24);
    return {
      kind: "frame",
      source: src,
      feedFrame: (frame) => src.onFrame(frame),
      sync: () => {},
      dispose: () => src.dispose(),
    };
  }

  if (!opts.engine) {
    throw new TypeError('createStateSource: backend "wasm" requires a loaded `engine`');
  }
  const vt: VtTerminal = opts.engine.createTerminal(opts.cols ?? 80, opts.rows ?? 24);
  const src = new WasmStateSource(vt);
  return {
    kind: "bytes",
    source: src,
    feedBytes: (bytes) => vt.write(bytes),
    sync: () => {
      src.sync();
    },
    dispose: () => {
      try {
        src.dispose();
      } finally {
        vt.free();
      }
    },
  };
}
