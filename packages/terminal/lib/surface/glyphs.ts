import { CanvasRenderer, type RendererOptions } from "../renderer";
import type { AcceleratedCell } from "../renderers/frame-accelerator";
import { ATLAS_BITS, ATLAS_SIZE } from "../renderers/webgpu-resources";
import { getWebGPUResourceLimits } from "../webgpu-config";
import { ANSWER_WORDS } from "./views";

const REQUEST_WORDS = 10;
const REQUEST_GREY = 3;
const LAYERS = ["mask", "tint", "text"] as const;
const ANSWER_TILE = 0;
const ANSWER_OTHER_KIND = 1;
const NO_COLOR = 0xffffffff;
/** The number of a page has six bits in a cell, and 32 pages are 128 MiB. */
const MAX_PAGES = 32;
const MAX_TILES = 1 << 19;

/** Above the numbers that `webgpu-cells.ts` gives to fonts. */
let fontCount = 1 << 24;

export interface Font {
  renderer: CanvasRenderer;
  number: number;
  /** Size of a cell in device pixels. */
  width: number;
  height: number;
}

/** The characters that the terminals of a surface show, in the pages of one texture. */
export class Glyphs {
  texture: GPUTexture;
  /** There was no room for a character. It is missing in the picture. */
  full = false;
  readonly created = performance.now();
  private readonly fonts = new Map<number, Font>();
  private readonly byNumber = new Map<number, Font>();
  private measured?: CanvasRenderer;
  private disposed = false;
  private readonly tiles = new Map<string, number[]>();
  private readonly sheet: CanvasRenderingContext2D;
  private readonly maxPages: number;
  private page = 0;
  private x = 0;
  private y = 0;
  private shelf = 0;
  /** Rows of the sheet that the texture does not have. */
  private from = ATLAS_SIZE;
  private to = 0;

  constructor(
    private readonly device: GPUDevice,
    private readonly options: RendererOptions,
    readonly ratio: number,
  ) {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = ATLAS_SIZE;
    this.sheet = canvas.getContext("2d")!;
    const pages = Math.floor(getWebGPUResourceLimits().atlasBytes / (ATLAS_SIZE * ATLAS_SIZE * 4));
    this.maxPages = Math.min(MAX_PAGES, pages, device.limits.maxTextureArrayLayers);
    this.texture = this.pages(1);
  }

  /** Size of a cell in CSS pixels. */
  metrics(fontSize: number): { width: number; height: number } {
    if (this.measured) this.measured.setFontSize(fontSize);
    else this.measured = this.renderer(fontSize);
    const { width, height } = this.measured.getMetrics();
    if (this.disposed) this.dispose();
    return { width, height: Math.round(height * this.ratio) / this.ratio };
  }

  get fontCount(): number {
    return this.fonts.size;
  }

  font(fontSize: number): Font {
    let font = this.fonts.get(fontSize);
    if (font) return font;
    const { ratio } = this;
    const renderer = this.renderer(fontSize);
    const number = ++fontCount;
    renderer["rasterKey"] = `surface/${number}`;
    const { width, height } = renderer.getMetrics();
    font = { renderer, number, width: width * ratio, height: Math.round(height * ratio) };
    this.fonts.set(fontSize, font);
    this.byNumber.set(number, font);
    return font;
  }

  private renderer(fontSize: number): CanvasRenderer {
    return new CanvasRenderer(document.createElement("canvas"), {
      ...this.options,
      fontSize,
      devicePixelRatio: this.ratio,
    });
  }

  /** Answers the requests of a `WasmSurface`. */
  answers(requests: Uint32Array): Uint32Array {
    const answers: number[] = [];
    for (let at = 0; at < requests.length; ) {
      const words = requests.subarray(at, at + REQUEST_WORDS);
      const scalars = requests.subarray(at + REQUEST_WORDS, at + REQUEST_WORDS + words[8]);
      at += REQUEST_WORDS + words[8];
      const font = this.byNumber.get(words[9]);
      if (words[0] === REQUEST_GREY) {
        const grey = font?.renderer["tintGrey"](words[4]) ?? -1;
        const rule = font?.renderer["coverageProbe"]().classes.ruleNumber ?? 0;
        answers.push(grey < 0 ? NO_COLOR : grey * 0x010101, 0, 0, 0, 0, rule);
      } else answers.push(...this.tile(font, words, scalars));
    }
    return Uint32Array.from(answers, (word) => word >>> 0);
  }

  /** Brings the texture up to date with the sheet. */
  upload(): void {
    if (this.to <= this.from) return;
    this.device.queue.copyExternalImageToTexture(
      { source: this.sheet.canvas, origin: [0, this.from] },
      { texture: this.texture, origin: [0, this.from, this.page], premultipliedAlpha: true },
      [ATLAS_SIZE, this.to - this.from],
    );
    this.from = ATLAS_SIZE;
    this.to = 0;
  }

  /** Later requests are answered with nothing, and fonts can still be measured. */
  dispose(): void {
    this.disposed = true;
    for (const { renderer } of this.fonts.values()) renderer.dispose();
    this.fonts.clear();
    this.byNumber.clear();
    this.measured?.dispose();
    this.measured = undefined;
    this.tiles.clear();
    this.sheet.canvas.width = this.sheet.canvas.height = 0;
    this.full = false;
    this.texture.destroy();
  }

  private tile(font: Font | undefined, words: Uint32Array, scalars: Uint32Array): number[] {
    const nothing = Array<number>(ANSWER_WORDS).fill(ANSWER_TILE);
    if (!font) return nothing;
    const [kind, codepoint, flags, width, color, underline, hoverUnderlines, x] = words;
    const start = x * font.width;
    const phase = (start - Math.round(start)).toFixed(6);
    // Terminals of other threads and of other font sizes ask for the same characters.
    const key = `${words.subarray(0, 7)}/${phase}/${words[9]}/${scalars}`;
    const known = this.tiles.get(key);
    if (known) return known;
    const byte = (value: number, shift: number) => (value >>> shift) & 255;
    const ink = kind === 0 ? 0xffffff : color;
    const cell: AcceleratedCell = {
      codepoint,
      flags,
      width,
      fg_r: byte(ink, 16),
      fg_g: byte(ink, 8),
      fg_b: byte(ink, 0),
      bg_r: 0,
      bg_g: 0,
      bg_b: 0,
      hyperlink_id: 0,
      grapheme_len: Math.max(0, scalars.length - 1),
      hoverUnderlines,
    };
    if (underline !== NO_COLOR)
      Object.assign(cell, {
        ul_colored: true,
        ul_r: byte(underline, 16),
        ul_g: byte(underline, 8),
        ul_b: byte(underline, 0),
      });
    const text = scalars.length
      ? String.fromCodePoint(...scalars)
      : String.fromCodePoint(codepoint || 32);
    let slot = undefined as ReturnType<Glyphs["reserve"]>;
    let extent = 0;
    const place = (w: number, h: number) => {
      slot = this.reserve(w, h);
      extent = w | (h << 16);
      return slot ?? { ctx: this.sheet, x: ATLAS_SIZE, y: ATLAS_SIZE };
    };
    const drawn = font.renderer["rasterizeCell"](cell, text, x, LAYERS[kind], "block", place, true);
    let answer = nothing;
    if (drawn && kind < 2 && drawn.monochrome !== true) answer = [ANSWER_OTHER_KIND, 0, 0, 0, 0, 0];
    else if (drawn && slot) {
      const at = slot.x | (slot.y << ATLAS_BITS) | (drawn.offset << (2 * ATLAS_BITS));
      answer = [ANSWER_TILE, at, extent, this.page, Number(kind < 2), 0];
    } else return nothing;
    this.tiles.set(key, answer);
    return answer;
  }

  /** A free rectangle of the sheet. */
  private reserve(width: number, height: number) {
    if (width > ATLAS_SIZE || height > ATLAS_SIZE) return undefined;
    if (this.x + width > ATLAS_SIZE) {
      this.x = 0;
      this.y += this.shelf;
      this.shelf = 0;
    }
    if (this.y + height > ATLAS_SIZE || this.tiles.size === MAX_TILES) {
      if (this.page + 1 === this.maxPages || this.tiles.size === MAX_TILES) {
        this.full = true;
        return undefined;
      }
      this.upload();
      this.x = this.y = this.shelf = 0;
      this.sheet.clearRect(0, 0, ATLAS_SIZE, ATLAS_SIZE);
      this.page++;
      if (this.page === this.texture.depthOrArrayLayers) this.grow();
    }
    const slot = { ctx: this.sheet, x: this.x, y: this.y };
    this.x += width;
    this.shelf = Math.max(this.shelf, height);
    this.from = Math.min(this.from, slot.y);
    this.to = Math.max(this.to, slot.y + height);
    return slot;
  }

  private pages(count: number): GPUTexture {
    return this.device.createTexture({
      size: [ATLAS_SIZE, ATLAS_SIZE, count],
      format: "rgba8unorm",
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.COPY_SRC |
        GPUTextureUsage.RENDER_ATTACHMENT,
    });
  }

  private grow(): void {
    const old = this.texture;
    const count = old.depthOrArrayLayers;
    this.texture = this.pages(Math.min(this.maxPages, count * 2));
    const encoder = this.device.createCommandEncoder();
    encoder.copyTextureToTexture({ texture: old }, { texture: this.texture }, [
      ATLAS_SIZE,
      ATLAS_SIZE,
      count,
    ]);
    this.device.queue.submit([encoder.finish()]);
    old.destroy();
  }
}
