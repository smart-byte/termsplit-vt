import { cellFont } from "./cell-font";
import { wholeParam } from "./options";
import { count as formatCount, say, shared } from "./text";
import type { Request, Reply } from "./tile.worker";
import {
  CanvasRenderer,
  WebGPURenderer,
  type TerminalCell,
  type IRenderable,
} from "@termsplit/terminal/wasm";

/** A shared terminal viewport. Only decoded VT cells enter the display. */
export class TileView implements IRenderable {
  readonly name = "tiles" as const;
  private readonly width: number;
  private readonly height: number;
  private readonly lines: TerminalCell[][];
  private readonly dirty: Uint8Array;
  private readonly bands: { first: number; end: number; worker: Worker }[] = [];
  workMs = 0;
  copyMs = 0;
  private readonly renderer: CanvasRenderer;

  /** `across` by `down` terminals of `cols` by `rows` cells, each `cell` device pixels wide. */
  constructor(
    stage: HTMLElement,
    private readonly across: number,
    private readonly down: number,
    private readonly cols: number,
    private readonly rows: number,
    gpu: boolean,
    cell: number,
  ) {
    const width = (this.width = across * cols);
    const height = (this.height = down * rows);
    this.lines = Array.from({ length: height }, () => new Array<TerminalCell>(width));
    this.dirty = new Uint8Array(height);
    const host = document.createElement("div");
    host.style.cssText = "position:relative;overflow:hidden";
    host.style.zoom = String(1 / devicePixelRatio);
    const canvas = document.createElement("canvas");
    host.append(canvas);
    stage.replaceChildren(host);
    const Renderer = gpu ? WebGPURenderer : CanvasRenderer;
    this.renderer = new Renderer(canvas, cellFont(cell).options);
    this.renderer.resize(width, height);
    const metrics = this.renderer.getMetrics();
    host.style.width = metrics.width * width + "px";
    host.style.height = metrics.height * height + "px";
  }

  async start(progress: HTMLElement): Promise<void> {
    const available = Math.max(1, (navigator.hardwareConcurrency || 4) - 2);
    const target = wholeParam(
      new URLSearchParams(location.search).get("workers"),
      1,
      64,
      Math.min(12, Math.ceil(this.count / 1024)),
    );
    const n = Math.min(16, available, this.down, target);
    let created = 0;
    progress.textContent = say(shared.startingTerminals, {
      created: 0,
      count: formatCount(this.count),
    });
    try {
      const tasks = [];
      for (let i = 0; i < n; i++) {
        const first = Math.floor((i * this.down) / n) * this.across;
        const end = Math.floor(((i + 1) * this.down) / n) * this.across;
        const worker = new Worker(new URL("./tile.worker.ts", import.meta.url), { type: "module" });
        this.bands.push({ first, end, worker });
        tasks.push(
          this.ask(worker, {
            type: "start",
            cols: this.cols,
            rows: this.rows,
            count: end - first,
          }).then((msg) => {
            if (msg.type !== "ready" || msg.count !== end - first)
              throw Error("Incomplete terminal band");
            created += msg.count;
            progress.textContent = say(shared.startingTerminals, {
              created: formatCount(created),
              count: formatCount(this.count),
            });
          }),
        );
      }
      await Promise.all(tasks);
      if (this.renderer instanceof WebGPURenderer) await this.renderer.ready;
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  dispose(): void {
    for (const { worker } of this.bands) worker.terminate();
    this.renderer.dispose();
  }

  // At most one outstanding request per worker. The producer waits for
  // every band to finish before sending another frame.
  private ask(worker: Worker, message: Request, transfer: Transferable[] = []) {
    return new Promise<Exclude<Reply, { type: "error" }>>((resolve, reject) => {
      worker.onmessage = (e: MessageEvent<Reply>) => {
        if (e.data.type === "error") reject(new Error(e.data.error));
        else resolve(e.data);
      };
      worker.onerror = (e) => reject(new Error(e.message || "Terminal worker failed to load"));
      worker.onmessageerror = () => reject(new Error("Cannot read terminal worker reply"));
      worker.postMessage(message, transfer);
    });
  }

  get workers(): number {
    return this.bands.length;
  }

  get count(): number {
    return this.across * this.down;
  }

  get gpu(): boolean {
    return (
      this.renderer instanceof WebGPURenderer && this.renderer.getGPUStatus().active === "webgpu"
    );
  }

  async prepare(data: Uint8Array, offsets: Uint32Array): Promise<() => void> {
    const replies = await Promise.all(
      this.bands.map(async ({ first, end, worker }) => {
        const base = offsets[first];
        const chunk = data.slice(base, offsets[end]);
        const bounds = offsets.slice(first, end + 1).map((at) => at - base);
        const result = await this.ask(worker, { type: "frame", data: chunk, offsets: bounds }, [
          chunk.buffer,
          bounds.buffer,
        ]);
        if (result.type !== "cells") throw Error("Missing cell snapshot");
        return result;
      }),
    );
    return () => {
      this.workMs = Math.max(...replies.map((r) => r.work));
      const t = performance.now();
      this.bands.forEach(({ first, end }, band) => {
        const { cells, ids } = replies[band];
        let at = 0;
        for (let i = first; i < end; i++) {
          const x = (i % this.across) * this.cols;
          const y = Math.floor(i / this.across) * this.rows;
          for (let j = y; j < y + this.rows; j++) {
            const line = this.lines[j];
            for (let k = x; k < x + this.cols; k++) {
              const id = ids[at++];
              if (id === 0) continue;
              line[k] = cells[id - 1];
              this.dirty[j] = 1;
            }
          }
        }
      });
      this.copyMs = performance.now() - t;
      this.renderer.render(this);
    };
  }

  /** The state of one terminal. Not while a frame is being prepared. */
  async snapshot(terminal: number): Promise<Uint8Array> {
    const band = this.bands.find(({ end }) => terminal < end)!;
    const reply = await this.ask(band.worker, {
      type: "snapshot",
      terminal: terminal - band.first,
    });
    if (reply.type !== "snapshot") throw Error("Missing terminal snapshot");
    return reply.bytes;
  }

  /** Size of a cell in device pixels. */
  get cell(): { width: number; height: number } {
    return this.renderer.getMetrics();
  }

  getLine(y: number) {
    return this.lines[y] ?? null;
  }

  getCursor() {
    // Every stream hides its cursor (DECTCEM).
    return { x: 0, y: 0, visible: false };
  }

  getDimensions() {
    return { cols: this.width, rows: this.height };
  }

  isRowDirty(y: number) {
    return this.dirty[y] === 1;
  }

  clearDirty() {
    this.dirty.fill(0);
  }
}
