import type { RendererOptions } from "../renderer";
import {
  acquireRendererDevice,
  releaseRendererDevice,
  type RendererDevice,
} from "../renderers/webgpu-device";
import { ATLAS_BITS, ATLAS_SIZE, BLINK_MASK, TINT_MASK } from "../renderers/webgpu-resources";
import { registerTerminalCanvasReplay, unregisterTerminalCanvasReplay } from "../webgpu-config";
import { Glyphs } from "./glyphs";
import { PLACE_WORDS, SPOT_WORDS, type Painter, type Update } from "./views";

const VIEW_WORDS = 12;
const CELL_WORDS = 4;
const CELL_BYTES = 16;
/** Bytes between the `Kind`s of two draws, which WebGPU wants. */
const KIND_STRIDE = 256;
const KIND_BYTES = 32;
const BLINK_MS = 530;
/** Characters that do not fit are missing, rather than that all of them are drawn again and again. */
const FULL_MS = 1000;
/** So many fonts, each with a canvas, may be left over from views that were zoomed. */
const SPARE_FONTS = 256;
/** A GPU that fails this often within so many milliseconds is gone for good. */
const MAX_FAILURES = 3;
const FAILURES_MS = 10_000;

const shader = `
struct Kind { size: vec2f, cells: u32, first: u32, views: u32, hidden: u32 }
struct View { place: vec2f, cell: vec2f, cols: u32, rows: u32, first: u32, unused: u32, clip: vec4f }
@group(0) @binding(0) var<uniform> kind: Kind;
@group(0) @binding(1) var<storage, read> views: array<View>;
@group(0) @binding(2) var<storage, read> cells: array<vec4u>;
@group(0) @binding(3) var<storage, read> order: array<u32>;
@group(0) @binding(4) var atlas: texture_2d_array<f32>;
struct Vertex {
  @builtin(position) position: vec4f, @location(0) uv: vec2f,
  @location(1) @interpolate(flat) color: vec4f, @location(2) @interpolate(flat) page: i32,
}
fn rgb(color: u32) -> vec4f {
  return vec4f(unpack4x8unorm(color).bgr, 1);
}
// The backgrounds of all cells of the views come first, then what is on them.
@vertex fn vertex(@builtin(vertex_index) v: u32, @builtin(instance_index) i: u32) -> Vertex {
  let corner = vec2f(f32((0x32u >> v) & 1u), f32((0x2cu >> v) & 1u));
  let count = kind.views * kind.cells;
  let glyph = i >= count;
  let n = select(i, i - count, glyph);
  let shown = views[order[kind.first + n / kind.cells]];
  let at = n % kind.cells;
  let col = at % shown.cols;
  let cell = cells[shown.first + at];
  var origin = shown.place + vec2f(floor(f32(col) * shown.cell.x + 0.5), f32(at / shown.cols) * shown.cell.y);
  var size: vec2f;
  var uv = vec2f(0);
  var out: Vertex;
  if (glyph) {
    out.page = i32(cell.z >> 26u);
    uv = vec2f(f32(cell.x & ${ATLAS_SIZE - 1}u), f32((cell.x >> ${ATLAS_BITS}u) & ${ATLAS_SIZE - 1}u));
    origin.x += f32(bitcast<i32>(cell.x) >> ${2 * ATLAS_BITS}u);
    size = vec2f(f32(cell.y & 65535u), f32(cell.y >> 16u));
    if ((cell.w & ${BLINK_MASK}u) != 0u && kind.hidden != 0u) { size.x = 0; }
    out.color = select(vec4f(1), rgb(cell.w), (cell.w & ${TINT_MASK}u) != 0u);
  } else {
    out.page = -1;
    let edge = floor(f32(col + ((cell.z >> 24u) & 3u)) * shown.cell.x + 0.5);
    size = vec2f(shown.place.x + edge - origin.x, shown.cell.y);
    out.color = rgb(cell.z);
  }
  let start = max(origin, shown.clip.xy);
  let stop = max(start, min(origin + size, shown.clip.zw));
  let pixel = mix(start, stop, corner);
  out.uv = uv + pixel - origin;
  out.position = vec4f(pixel / kind.size * vec2f(2, -2) + vec2f(-1, 1), 0, 1);
  return out;
}
@fragment fn fragment(in: Vertex) -> @location(0) vec4f {
  if (in.page < 0) { return in.color; }
  return textureLoad(atlas, vec2i(in.uv), in.page, 0) * in.color;
}`;

/** Views that one call draws: they have the same order and the same number of cells. */
interface Kind {
  order: number;
  cells: number;
  /** Where their numbers begin in `Source.order`. */
  first: number;
  views: number;
}

/** The views of one thread. */
interface Source {
  /** Has every row packed again. */
  forget: () => void;
  /** How often that happened. An update from before does not fit the glyphs. */
  forgotten: number;
  /** What its cells show characters of. */
  glyphs?: Glyphs;
  places: Float32Array;
  sizes: Float64Array;
  spots: Uint32Array;
  kinds: Kind[];
  /** `kinds` and the buffers `views` and `order` are not up to date. */
  stale: boolean;
  blinks: boolean;
  cells?: GPUBuffer;
  views?: GPUBuffer;
  order?: GPUBuffer;
  binding?: GPUBindGroup;
  texture?: GPUTexture;
}

/** Draws the views of all threads on one canvas. */
export class SurfacePainter {
  /** Whether `draw` would make another picture than the last time. */
  changed = true;
  private readonly sources = new Set<Source>();
  /** Missing while the GPU is lost, and after `dispose`. */
  private shared?: RendererDevice;
  private pipeline!: GPURenderPipeline;
  private glyphs!: Glyphs;
  private uniform?: GPUBuffer;
  /** The largest canvas in device pixels, also while the GPU is lost. */
  private most = 0;
  private hidden = false;
  private blinking?: number;
  private readonly failures: number[] = [];
  private renewing?: number;
  private ratioWatch?: AbortController;
  private disposed = false;

  private constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly context: GPUCanvasContext,
    private readonly options: RendererOptions,
    private readonly onRatio: () => void,
    private readonly onLost: () => void,
  ) {
    registerTerminalCanvasReplay(canvas, () => this.draw());
  }

  static async create(
    canvas: HTMLCanvasElement,
    options: RendererOptions,
    onRatio: () => void,
    onLost: () => void,
  ): Promise<SurfacePainter | undefined> {
    const shared = await acquireRendererDevice();
    if (!shared) return undefined;
    const context = canvas.getContext("webgpu");
    if (!context) {
      releaseRendererDevice(shared);
      return undefined;
    }
    const painter = new SurfacePainter(canvas, context, options, onRatio, onLost);
    try {
      await painter.use(shared);
    } catch {
      painter.dispose();
      return undefined;
    }
    painter.watchRatio();
    return painter;
  }

  get ratio(): number {
    return this.options.devicePixelRatio ?? (window.devicePixelRatio || 1);
  }

  /** Size of a cell in CSS pixels. */
  metrics(fontSize: number): { width: number; height: number } {
    return this.glyphs.metrics(fontSize);
  }

  /**
   * Adds a thread. `forget` has to lead to an update with everything it shows. `disconnect` takes
   * its views away.
   */
  connect(forget: () => void): Painter & { disconnect: () => void } {
    const source: Source = {
      forget,
      forgotten: 0,
      places: new Float32Array(0),
      sizes: new Float64Array(0),
      spots: new Uint32Array(0),
      kinds: [],
      stale: true,
      blinks: false,
    };
    this.sources.add(source);
    return {
      fonts: (sizes) => {
        // Everything is packed again once there is a GPU.
        if (!this.shared) return Float64Array.from([...sizes].flatMap(() => [0, 1]));
        const fonts = [...sizes].map((size) => this.glyphs.font(size));
        if (this.glyphs.fontCount > SPARE_FONTS + this.shownSizes()) this.renewSoon();
        return Float64Array.from(fonts.flatMap(({ number, width }) => [number, width]));
      },
      tiles: (requests) => {
        return this.glyphs.answers(requests);
      },
      update: (update) => this.update(source, update),
      disconnect: () => {
        if (!this.sources.delete(source)) return;
        this.empty(source);
        this.blink();
        if (this.shared && this.glyphs.full) this.renewSoon();
        this.draw();
      },
    };
  }

  resize(width: number, height: number): void {
    const [w, h] = [width, height].map((size) => Math.max(1, Math.round(size * this.ratio)));
    const { most } = this;
    if (!(w <= most && h <= most))
      throw new RangeError(`A surface has at most ${most} device pixels in each direction`);
    this.canvas.style.width = `${width}px`;
    this.canvas.style.height = `${height}px`;
    if (this.canvas.width === w && this.canvas.height === h) return;
    this.canvas.width = w;
    this.canvas.height = h;
    this.draw();
  }

  draw(): void {
    if (!this.shared) return;
    this.changed = false;
    const { device } = this.shared;
    this.glyphs.upload();
    const draws: { source: Source; kind: Kind }[] = [];
    for (const source of this.sources) {
      if (!source.cells || !source.spots.length) continue;
      if (source.stale) this.arrange(source);
      for (const kind of source.kinds) draws.push({ source, kind });
    }
    draws.sort((a, b) => a.kind.order - b.kind.order);
    if (draws.length) this.describe(draws.map(({ kind }) => kind));
    const encoder = device.createCommandEncoder();
    const view = this.context.getCurrentTexture().createView();
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        { view, clearValue: [0, 0, 0, 0], loadOp: "clear" as const, storeOp: "store" as const },
      ],
    });
    pass.setPipeline(this.pipeline);
    for (let from = 0, to: number; from < draws.length; from = to) {
      to = from + 1;
      while (to < draws.length && draws[to].kind.order === draws[from].kind.order) to++;
      // Characters reach into the cells beside them, also into those of another view.
      for (const layer of [0, 1])
        for (let i = from; i < to; i++) {
          const { source, kind } = draws[i];
          const count = kind.views * kind.cells;
          pass.setBindGroup(0, this.binding(source), [i * KIND_STRIDE]);
          pass.draw(6, count, 0, layer * count);
        }
    }
    pass.end();
    device.queue.submit([encoder.finish()]);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    unregisterTerminalCanvasReplay(this.canvas);
    this.ratioWatch?.abort();
    clearInterval(this.blinking);
    this.release();
    this.context.unconfigure();
  }

  /** Takes over the caller's reference to the device, and gives it back if this fails. */
  private async use(shared: RendererDevice): Promise<void> {
    const { device, format } = shared;
    try {
      const pipeline = await pipelineOf(device, format);
      if (this.disposed || shared.failed) throw new Error("the GPU is gone");
      this.context.configure({ device, format, alphaMode: "premultiplied" });
      this.glyphs = new Glyphs(device, this.options, this.ratio);
      this.pipeline = pipeline;
      this.most = device.limits.maxTextureDimension2D;
    } catch (error) {
      releaseRendererDevice(shared);
      throw error;
    }
    this.shared = shared;
    shared.listeners.add(this.onFailure);
  }

  private readonly onFailure = (): void => {
    this.release();
    this.recover().catch(() => this.disposed || this.onLost());
  };

  private async recover(): Promise<void> {
    const now = performance.now();
    while (now - this.failures[0] > FAILURES_MS) this.failures.shift();
    if (this.failures.push(now) > MAX_FAILURES) throw new Error("the GPU fails again and again");
    const shared = await acquireRendererDevice();
    if (!shared) throw new Error("there is no GPU");
    try {
      await this.use(shared);
    } catch (error) {
      if (this.disposed || !shared.failed) throw error;
      return this.recover();
    }
    for (const source of this.sources) this.forget(source);
  }

  /** Lets go of the device and everything that belongs to it. */
  private release(): void {
    const { shared } = this;
    if (!shared) return;
    this.shared = undefined;
    shared.listeners.delete(this.onFailure);
    for (const source of this.sources) this.empty(source);
    this.blink();
    clearTimeout(this.renewing);
    this.renewing = undefined;
    this.glyphs.dispose();
    this.uniform?.destroy();
    this.uniform = undefined;
    releaseRendererDevice(shared);
  }

  private empty(source: Source): void {
    for (const buffer of [source.cells, source.views, source.order]) buffer?.destroy();
    source.cells = source.views = source.order = source.binding = undefined;
    source.blinks = false;
    const { glyphs } = source;
    source.glyphs = undefined;
    this.retire(glyphs);
  }

  private forget(source: Source): void {
    source.forgotten++;
    source.forget();
  }

  /** Draws all characters again. Until a thread has packed its rows, its views keep the old ones. */
  private renew(): void {
    if (!this.shared) return;
    const old = this.glyphs;
    this.glyphs = new Glyphs(this.shared.device, this.options, this.ratio);
    this.retire(old);
    for (const source of this.sources) this.forget(source);
  }

  /** Makes room for the characters that show, though not in every picture if they need more than that. */
  private renewSoon(): void {
    this.renewing ??= window.setTimeout(
      () => {
        this.renewing = undefined;
        this.renew();
      },
      Math.max(0, this.glyphs.created + FULL_MS - performance.now()),
    );
  }

  private shownSizes(): number {
    const sizes = new Set<number>();
    if (this.glyphs.fontCount > SPARE_FONTS)
      for (const source of this.sources) for (const size of source.sizes) sizes.add(size);
    return sizes.size;
  }

  private retire(glyphs: Glyphs | undefined): void {
    if (!glyphs || glyphs === this.glyphs) return;
    for (const source of this.sources) if (source.glyphs === glyphs) return;
    glyphs.dispose();
  }

  private watchRatio(): void {
    if (this.options.devicePixelRatio) return;
    this.ratioWatch = new AbortController();
    matchMedia(`(resolution: ${this.ratio}dppx)`).addEventListener(
      "change",
      () => {
        this.watchRatio();
        this.renew();
        this.onRatio();
      },
      { once: true, signal: this.ratioWatch.signal },
    );
  }

  private update(source: Source, update: Update): void {
    if (this.disposed || !this.sources.has(source)) return;
    const { places, sizes, spots } = update;
    const current = !!this.shared && update.forgotten === source.forgotten;
    for (let i = 0; i < sizes.length; i++) {
      const spot = places[i * PLACE_WORDS];
      // The cells of an outdated update are not used, so what it shows would have those of a view
      // that was there before. The next one places everything again, but for what was removed.
      if (!current && places[i * PLACE_WORDS + 1]) continue;
      if (spot >= source.sizes.length) {
        const room = Math.max(64, (spot + 1) * 2);
        source.places = grown(source.places, new Float32Array(room * PLACE_WORDS));
        source.sizes = grown(source.sizes, new Float64Array(room));
      }
      source.places.set(
        places.subarray(i * PLACE_WORDS, (i + 1) * PLACE_WORDS),
        spot * PLACE_WORDS,
      );
      source.sizes[spot] = sizes[i];
    }
    source.stale ||= sizes.length > 0 || spots !== undefined;
    this.changed ||= source.stale || update.ranges.length > 0;
    if (!current) return;
    if (spots) source.spots = spots;
    const old = source.glyphs;
    if (old !== this.glyphs) {
      source.glyphs = this.glyphs;
      source.stale = true;
      this.retire(old);
    }
    this.copy(source, update);
    source.blinks = update.blinks;
    this.blink();
    // Characters that show may need more than there is. Another atlas only helps after a change.
    const renewed = old && old !== this.glyphs;
    if (this.glyphs.full && !renewed && (update.ranges.length || sizes.length)) this.renewSoon();
    // Nobody else knows that the terminals were packed again.
    if (update.forgotten && old !== this.glyphs) this.draw();
  }

  private copy(source: Source, { used, ranges, cells }: Update): void {
    const { device } = this.shared!;
    const bytes = Math.max(1, used) * CELL_BYTES;
    const most = device.limits.maxStorageBufferBindingSize;
    if (bytes > most)
      throw new RangeError(`The terminals of a thread have ${used} cells, more than the GPU takes`);
    if (!source.cells || source.cells.size < bytes) {
      const old = source.cells;
      source.cells = device.createBuffer({
        size: Math.min(most, Math.ceil(bytes / 64) * 80),
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
      });
      source.binding = undefined;
      if (old) {
        const encoder = device.createCommandEncoder();
        encoder.copyBufferToBuffer(old, 0, source.cells, 0, old.size);
        device.queue.submit([encoder.finish()]);
        old.destroy();
      }
    }
    for (let i = 0, at = 0; i < ranges.length; i += 2) {
      const words = (ranges[i + 1] - ranges[i]) * CELL_WORDS;
      device.queue.writeBuffer(
        source.cells,
        ranges[i] * CELL_BYTES,
        cells as Uint32Array<ArrayBuffer>,
        at,
        words,
      );
      at += words;
    }
  }

  /** Runs the timer while there is blinking text. */
  private blink(): void {
    if ([...this.sources].some((source) => source.blinks)) {
      this.blinking ??= window.setInterval(() => {
        this.hidden = !this.hidden;
        this.draw();
      }, BLINK_MS);
      return;
    }
    clearInterval(this.blinking);
    this.blinking = undefined;
    this.hidden = false;
  }

  /** Sorts the views into kinds. */
  private arrange(source: Source): void {
    const { places, sizes, spots } = source;
    const { ratio } = source.glyphs!;
    const count = Math.min(sizes.length, spots.length / SPOT_WORDS);
    const words = new Uint32Array(count * VIEW_WORDS);
    const floats = new Float32Array(words.buffer);
    const kinds = new Map<string, { order: number; cells: number; spots: number[] }>();
    for (let spot = 0; spot < count; spot++) {
      const place = spot * PLACE_WORDS;
      const [first, cols, rows] = spots.subarray(spot * SPOT_WORDS, (spot + 1) * SPOT_WORDS);
      const cells = cols * rows;
      if (!places[place + 1] || !cells) continue;
      const font = source.glyphs!.font(sizes[spot]);
      const x = Math.round(places[place + 2] * ratio);
      const y = Math.round(places[place + 3] * ratio);
      const order = places[place + 4];
      const at = spot * VIEW_WORDS;
      floats[at] = x;
      floats[at + 1] = y;
      floats[at + 2] = font.width;
      floats[at + 3] = font.height;
      words[at + 4] = cols;
      words[at + 5] = rows;
      words[at + 6] = first;
      // Characters end with their terminal, as they do on a canvas of its own.
      floats[at + 8] = Math.max(x, Math.round(places[place + 5] * ratio));
      floats[at + 9] = Math.max(y, Math.round(places[place + 6] * ratio));
      floats[at + 10] = Math.min(
        x + Math.round(cols * font.width),
        Math.round(places[place + 7] * ratio),
      );
      floats[at + 11] = Math.min(y + rows * font.height, Math.round(places[place + 8] * ratio));
      const key = `${order}/${cells}`;
      const kind = kinds.get(key);
      if (kind) kind.spots.push(spot);
      else kinds.set(key, { order, cells, spots: [spot] });
    }
    const order = new Uint32Array(count);
    let first = 0;
    source.kinds = [...kinds.values()].map((kind) => {
      order.set(kind.spots, first);
      const views = kind.spots.length;
      first += views;
      return { order: kind.order, cells: kind.cells, first: first - views, views };
    });
    source.views = this.stored(source, source.views, words);
    source.order = this.stored(source, source.order, order);
    source.stale = false;
  }

  private stored(
    source: Source,
    old: GPUBuffer | undefined,
    data: Uint32Array<ArrayBuffer>,
  ): GPUBuffer {
    const { device } = this.shared!;
    let buffer = old;
    if (!buffer || buffer.size < data.byteLength) {
      buffer?.destroy();
      source.binding = undefined;
      buffer = device.createBuffer({
        size: data.byteLength,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
    }
    device.queue.writeBuffer(buffer, 0, data);
    return buffer;
  }

  /** Writes what the shader has to know for each draw. */
  private describe(kinds: Kind[]): void {
    const { device } = this.shared!;
    const data = new ArrayBuffer(kinds.length * KIND_STRIDE);
    kinds.forEach(({ cells, first, views }, i) => {
      const { width, height } = this.canvas;
      new Float32Array(data, i * KIND_STRIDE, 2).set([width, height]);
      new Uint32Array(data, i * KIND_STRIDE + 8, 4).set([cells, first, views, Number(this.hidden)]);
    });
    if (!this.uniform || this.uniform.size < data.byteLength) {
      this.uniform?.destroy();
      this.uniform = device.createBuffer({
        size: data.byteLength * 2,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      for (const source of this.sources) source.binding = undefined;
    }
    device.queue.writeBuffer(this.uniform, 0, data);
  }

  private binding(source: Source): GPUBindGroup {
    const { texture } = source.glyphs!;
    if (source.binding && source.texture === texture) return source.binding;
    source.texture = texture;
    source.binding = this.shared!.device.createBindGroup({
      layout: this.pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.uniform!, size: KIND_BYTES } },
        { binding: 1, resource: { buffer: source.views! } },
        { binding: 2, resource: { buffer: source.cells! } },
        { binding: 3, resource: { buffer: source.order! } },
        { binding: 4, resource: texture.createView({ dimension: "2d-array" }) },
      ],
    });
    return source.binding;
  }
}

function pipelineOf(device: GPUDevice, format: GPUTextureFormat): Promise<GPURenderPipeline> {
  const module = device.createShaderModule({ label: "TermSplit surface", code: shader });
  const visibility = GPUShaderStage.VERTEX;
  const layout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility, buffer: { hasDynamicOffset: true } },
      ...[1, 2, 3].map((binding) => ({
        binding,
        visibility,
        buffer: { type: "read-only-storage" as const },
      })),
      {
        binding: 4,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { viewDimension: "2d-array", sampleType: "unfilterable-float" },
      },
    ],
  });
  const over = { srcFactor: "one", dstFactor: "one-minus-src-alpha" } as const;
  return device.createRenderPipelineAsync({
    label: "TermSplit surface",
    layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
    vertex: { module },
    fragment: { module, targets: [{ format, blend: { color: over, alpha: over } }] },
  });
}

function grown<T extends Float32Array | Float64Array>(from: T, to: T): T {
  to.set(from);
  return to;
}
