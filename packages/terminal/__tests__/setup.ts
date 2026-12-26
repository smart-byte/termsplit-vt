/**
 * Vitest global setup. happy-dom has no 2D canvas context, so the prototype gets a no-op stub
 * whose measureText returns a fixed 9x16 cell. Tests check terminal logic, not pixels.
 */

import { afterEach, beforeEach } from "vitest";
import { installStrictConsole } from "./strict-console";
import { VtEngine } from "../lib/vt-engine";

installStrictConsole({ afterEach, beforeEach });

// The facade's default binary URL points at a dev server, and tests run
// without one. Load the file from disk once; later VtEngine.load() calls reuse
// it. Vite would rewrite a literal `new URL(…, import.meta.url)` here too.
const wasm = "../lib/generated/termsplit_vt_wasm_bg.wasm";
await VtEngine.load(new URL(wasm, import.meta.url));

const STUB_METRICS: TextMetrics = {
  width: 9,
  actualBoundingBoxAscent: 12,
  actualBoundingBoxDescent: 4,
  actualBoundingBoxLeft: 0,
  actualBoundingBoxRight: 9,
  fontBoundingBoxAscent: 13,
  fontBoundingBoxDescent: 3,
  alphabeticBaseline: 0,
  emHeightAscent: 10,
  emHeightDescent: 2,
  hangingBaseline: 10,
  ideographicBaseline: -2,
};

function makeNoopCtx(canvasEl: HTMLCanvasElement): CanvasRenderingContext2D {
  // A plain object with all the methods the renderer actually calls.
  const ctx: Partial<CanvasRenderingContext2D> & Record<string, unknown> = {
    font: "",
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    globalAlpha: 1,
    textBaseline: "alphabetic" as CanvasTextBaseline,
    textAlign: "left" as CanvasTextAlign,

    // measureText is the only method that must return a value.
    measureText(_text: string): TextMetrics {
      return STUB_METRICS;
    },

    save() {},
    restore() {},
    scale() {},
    translate() {},
    rotate() {},

    beginPath() {},
    closePath() {},
    moveTo() {},
    lineTo() {},
    stroke() {},
    fill() {},
    clip() {},

    fillRect() {},
    clearRect() {},
    strokeRect() {},
    fillText() {},
    strokeText() {},

    get canvas() {
      return canvasEl;
    },
  };

  // Use a Proxy so that any property access we missed still silently succeeds.
  return new Proxy(ctx, {
    get(target, prop) {
      if (prop in target) return (target as Record<string | symbol, unknown>)[prop];
      // Unknown property: return a no-op function so method calls don't throw.
      return () => {};
    },
    set(target, prop, value) {
      (target as Record<string | symbol, unknown>)[prop] = value;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
}

const originalGetContext = HTMLCanvasElement.prototype.getContext;
HTMLCanvasElement.prototype.getContext = function (
  this: HTMLCanvasElement,
  contextId: string,
  ...args: unknown[]
) {
  if (contextId === "2d") {
    return makeNoopCtx(this);
  }
  // Forward non-2d requests (WebGL etc.) to the original — happy-dom will
  // typically return null, which is the correct behavior for those tests.
  return (originalGetContext as (this: HTMLCanvasElement, ...a: unknown[]) => unknown).call(
    this,
    contextId,
    ...args,
  );
} as typeof HTMLCanvasElement.prototype.getContext;
