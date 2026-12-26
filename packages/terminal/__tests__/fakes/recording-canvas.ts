/**
 * Canvas2D fake that records draw calls for golden snapshots. Construct it per test with
 * makeFakeCanvas(); it must not replace the global stub in setup.ts.
 */

export interface DrawCall {
  method: string;
  args: unknown[];
}

/**
 * Fixed metrics matching the global no-op stub in setup.ts so that font
 * measurement produces a stable 9×16 monospace cell in tests.
 */
export const monoFontMetrics: TextMetrics = {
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

/**
 * Canvas2D stand-in. Records {method, args} for each meaningful call, returns deterministic
 * TextMetrics from measureText(), and accepts any other property access silently.
 */
export class RecordingCanvasContext {
  readonly calls: DrawCall[] = [];

  // -------------------------------------------------------------------------
  // Internal property store (writable by the renderer via assignments)
  // -------------------------------------------------------------------------

  font: string = "";
  fillStyle: string | CanvasGradient | CanvasPattern = "";
  strokeStyle: string | CanvasGradient | CanvasPattern = "";
  lineWidth: number = 1;
  globalAlpha: number = 1;
  textBaseline: CanvasTextBaseline = "alphabetic";
  textAlign: CanvasTextAlign = "left";

  // Canvas back-reference — set by makeFakeCanvas() after construction.
  canvas!: HTMLCanvasElement;

  private record(method: string, args: unknown[]): void {
    this.calls.push({ method, args });
  }

  // -------------------------------------------------------------------------
  // Measurement (must return a value; deterministic for snapshot stability)
  // -------------------------------------------------------------------------

  measureText(text: string): TextMetrics {
    // We deliberately scale width by text.length so that different cell strings produce
    // distinguishably different metrics.
    return {
      ...monoFontMetrics,
      width: text.length * 9,
      actualBoundingBoxRight: text.length * 9,
    };
  }

  fillRect(x: number, y: number, w: number, h: number): void {
    this.record("fillRect", [x, y, w, h]);
  }

  clearRect(x: number, y: number, w: number, h: number): void {
    this.record("clearRect", [x, y, w, h]);
  }

  strokeRect(x: number, y: number, w: number, h: number): void {
    this.record("strokeRect", [x, y, w, h]);
  }

  fillText(text: string, x: number, y: number, maxWidth?: number): void {
    this.record("fillText", maxWidth !== undefined ? [text, x, y, maxWidth] : [text, x, y]);
  }

  strokeText(text: string, x: number, y: number, maxWidth?: number): void {
    this.record("strokeText", maxWidth !== undefined ? [text, x, y, maxWidth] : [text, x, y]);
  }

  /**
   * Image compositing (Kitty graphics placements). The image argument is
   * recorded by reference so tests can assert WHICH bitmap stub was drawn and
   * in what order relative to text/background calls.
   */
  drawImage(image: unknown, ...coords: number[]): void {
    this.record("drawImage", [image, ...coords]);
  }

  beginPath(): void {
    this.record("beginPath", []);
  }

  closePath(): void {
    this.record("closePath", []);
  }

  moveTo(x: number, y: number): void {
    this.record("moveTo", [x, y]);
  }

  lineTo(x: number, y: number): void {
    this.record("lineTo", [x, y]);
  }

  bezierCurveTo(
    cp1x: number,
    cp1y: number,
    cp2x: number,
    cp2y: number,
    x: number,
    y: number,
  ): void {
    this.record("bezierCurveTo", [cp1x, cp1y, cp2x, cp2y, x, y]);
  }

  quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): void {
    this.record("quadraticCurveTo", [cpx, cpy, x, y]);
  }

  arc(
    x: number,
    y: number,
    radius: number,
    startAngle: number,
    endAngle: number,
    counterclockwise?: boolean,
  ): void {
    this.record(
      "arc",
      counterclockwise !== undefined
        ? [x, y, radius, startAngle, endAngle, counterclockwise]
        : [x, y, radius, startAngle, endAngle],
    );
  }

  stroke(): void {
    this.record("stroke", []);
  }

  fill(fillRule?: CanvasFillRule): void {
    this.record("fill", fillRule ? [fillRule] : []);
  }

  // State and transform methods are no-ops and are not recorded, to keep snapshots lean.

  save(): void {}
  restore(): void {}
  setTransform(...args: number[]): void {
    this.record("setTransform", args);
  }
  scale(_x: number, _y: number): void {}
  translate(_x: number, _y: number): void {}
  rotate(_angle: number): void {}
  clip(): void {}
  setLineDash(segments: number[]): void {
    this.record("setLineDash", [segments]);
  }
}

/**
 * Wraps a RecordingCanvasContext in an HTMLCanvasElement-shaped object with width, height and style.
 */
export function makeFakeCanvas(ctx: RecordingCanvasContext): HTMLCanvasElement {
  const style: Record<string, string> = {};

  const fakeCanvas = {
    width: 0,
    height: 0,
    style: new Proxy(style, {
      get: (_t, p) => style[p as string] ?? "",
      set: (_t, p, v) => {
        style[p as string] = String(v);
        return true;
      },
    }),
    getContext(contextId: string, _options?: unknown): CanvasRenderingContext2D | null {
      if (contextId === "2d") {
        ctx.canvas = fakeCanvas as unknown as HTMLCanvasElement;
        return ctx as unknown as CanvasRenderingContext2D;
      }
      return null;
    },
  } as unknown as HTMLCanvasElement;

  ctx.canvas = fakeCanvas as unknown as HTMLCanvasElement;
  return fakeCanvas;
}
