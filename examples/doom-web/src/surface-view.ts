import { TerminalSurface } from "@termsplit/terminal/surface";
import { cellFont } from "./cell-font";
import { wholeParam } from "./options";
import type { Cell, Reply, Request } from "./surface.worker";
import { count as formatCount, say, shared } from "./text";

/** What the wall needs from a picture. `TileView` has the same members. */
export interface Picture {
  /** `surface` for a `TerminalSurface`, `tiles` for the terminal renderer. */
  readonly name: "surface" | "tiles";
  /** Size of a terminal in device pixels. */
  readonly cell: { width: number; height: number };
  /** Milliseconds in the workers, and on the main thread, for the last picture. */
  readonly workMs: number;
  readonly copyMs: number;
  readonly gpu: boolean;
  start(progress: HTMLElement): Promise<void>;
  /** Writes the output and returns the function that shows it. */
  prepare(data: Uint8Array, offsets: Uint32Array): Promise<() => void>;
  snapshot(terminal: number): Promise<Uint8Array>;
}

/**
 * The longest wait for a worker before the view gives up. A band that stops replying must not hold
 * back every later frame in the wall.
 */
const WAIT_MS = 20_000;
/**
 * The longest wait for a band of terminals to be created. Creating thousands of terminals takes
 * several times as long on a loaded machine; the start text shows the count meanwhile.
 */
const START_WAIT_MS = 120_000;
/** Terminals that a `VtTerminalGroup` can have. */
const GROUP = 16_384;

/** The wall as terminals of one cell on a `TerminalSurface`. Workers have the terminals. */
export class SurfaceView implements Picture {
  readonly name = "surface";
  workMs = 0;
  copyMs = 0;
  /** Called once the GPU is lost for good: the view draws nothing after it. */
  onGone?: () => void;
  private readonly bands: { first: number; end: number; worker: Worker }[] = [];
  /** Resolves when the last picture that was prepared shows. */
  private shown: Promise<void> = Promise.resolve();
  private gone = false;

  private readonly host = document.createElement("div");
  private surface!: TerminalSurface;

  private constructor(
    private readonly across: number,
    private readonly down: number,
    private width: number,
  ) {}

  /** `width` is the width of a terminal in device pixels. Resolves to `undefined` without WebGPU. */
  static async create(
    stage: HTMLElement,
    across: number,
    down: number,
    width: number,
  ): Promise<SurfaceView | undefined> {
    const canvas = document.createElement("canvas");
    const view = new SurfaceView(across, down, width);
    view.host.append(canvas);
    // The cells of `cellFont` for any font size: 0.602 em wide and 1.2 times as high.
    const height = 0.602 * 1.2;
    const surface = await TerminalSurface.create(canvas, {
      fontFamily: "Menlo, monospace",
      // Cells are whole pixels wide, so the surface counts in device pixels.
      devicePixelRatio: 1,
      fontMetrics: { unitsPerEm: 1, ascent: height, descent: 0, lineGap: 0 },
      onLost: () => {
        view.gone = true;
        view.onGone?.();
      },
    });
    if (!surface) return undefined;
    view.surface = surface;
    stage.replaceChildren(view.host);
    view.fit();
    return view;
  }

  get cell(): { width: number; height: number } {
    return { width: this.width, height: cellFont(this.width).cellHeight };
  }

  get gpu(): boolean {
    return !this.gone;
  }

  async start(progress: HTMLElement): Promise<void> {
    const count = this.across * this.down;
    const available = Math.max(1, (navigator.hardwareConcurrency || 4) - 2);
    const target = wholeParam(
      new URLSearchParams(location.search).get("workers"),
      1,
      64,
      Math.min(12, Math.ceil(count / 1024)),
    );
    const n = Math.max(Math.ceil(count / GROUP), Math.min(16, available, this.down, target));
    let created = 0;
    const report = () => {
      const values = { created: formatCount(created), count: formatCount(count) };
      progress.textContent = say(shared.startingTerminals, values);
    };
    report();
    try {
      await Promise.all(
        Array.from({ length: n }, async (_, i) => {
          const first = Math.floor((i * this.down) / n) * this.across;
          const end = Math.floor(((i + 1) * this.down) / n) * this.across;
          // Vite only finds the worker when the address is written in the call.
          const worker = new Worker(new URL("./surface.worker.ts", import.meta.url), {
            type: "module",
          });
          this.bands.push({ first, end, worker });
          const { port1, port2 } = new MessageChannel();
          this.surface.connect(port1);
          const { across } = this;
          const [size, cell] = [end - first, this.layout()];
          const request: Request = { type: "start", first, count: size, across, cell, port: port2 };
          const ready = await this.ask(worker, request, "ready", [port2], START_WAIT_MS);
          if (ready.count !== size) throw new Error("Incomplete terminal band");
          created += size;
          report();
        }),
      );
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  dispose(): void {
    for (const { worker } of this.bands) worker.terminate();
    this.bands.length = 0;
    this.surface.dispose();
  }

  async prepare(data: Uint8Array, offsets: Uint32Array): Promise<() => void> {
    const { shown } = this;
    const work = await Promise.all(
      this.bands.map(async ({ first, end, worker }) => {
        const base = offsets[first];
        const chunk = data.slice(base, offsets[end]);
        const bounds = offsets.slice(first, end + 1).map((at) => at - base);
        const write: Request = { type: "write", data: chunk, offsets: bounds };
        const written = await this.ask(worker, write, "done", [chunk.buffer, bounds.buffer]);
        // What a band hands over is part of the next picture, which must not be the one before.
        await shown;
        return written.work + (await this.ask(worker, { type: "render" }, "done")).work;
      }),
    );
    this.workMs = Math.max(...work);
    let done: () => void;
    this.shown = new Promise((resolve) => (done = resolve));
    return () => {
      const began = performance.now();
      void this.surface.render().finally(() => {
        this.copyMs = performance.now() - began;
        done();
      });
    };
  }

  /** The state of one terminal. Not while a frame is being prepared. */
  async snapshot(terminal: number): Promise<Uint8Array> {
    const { worker, first } = this.bands.find(({ end }) => terminal < end)!;
    const request: Request = { type: "snapshot", terminal: terminal - first };
    return (await this.ask(worker, request, "snapshot")).bytes;
  }

  /** Gives the terminals another width in device pixels, which shows with the next picture. */
  resize(width: number): void {
    this.width = width;
    this.fit();
    const cell = this.layout();
    for (const { worker } of this.bands)
      worker.postMessage({ type: "layout", cell } satisfies Request);
  }

  private fit(): void {
    const { width, height } = this.cell;
    this.host.style.zoom = String(1 / devicePixelRatio);
    this.surface.resize(width * this.across, height * this.down);
  }

  private layout(): Cell {
    return { ...this.cell, fontSize: cellFont(this.width).fontSize };
  }

  // At most one outstanding request per worker. The producer waits for every band to finish before
  // sending another frame.
  private ask<T extends Reply["type"]>(
    worker: Worker,
    message: Request,
    type: T,
    transfer: Transferable[] = [],
    ms = WAIT_MS,
  ): Promise<Extract<Reply, { type: T }>> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Terminal worker did not answer in time")),
        ms,
      );
      worker.onmessage = ({ data }: MessageEvent<Reply>) => {
        clearTimeout(timer);
        if (data.type === type) resolve(data as Extract<Reply, { type: T }>);
        else reject(new Error(data.type === "error" ? data.error : `Unexpected ${data.type}`));
      };
      worker.onerror = (e) => reject(new Error(e.message || "Terminal worker failed to load"));
      worker.onmessageerror = () => reject(new Error("Cannot read terminal worker reply"));
      worker.postMessage(message, transfer);
    });
  }
}
