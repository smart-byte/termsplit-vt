import { WasmSurface } from "../generated/termsplit_vt_wasm";
import { REQUESTS_FULL } from "../renderers/frame-accelerator";
import type { TerminalPlace } from "../surface";

/** Words about a view that moved: its spot, whether it is shown, left, top, order and the clip. */
export const PLACE_WORDS = 9;
/** Words about the cells of a spot: the first cell, columns and rows. */
export const SPOT_WORDS = 3;
/** Words that answer a request: `ANSWER_*`, place, extent, page, tint, and the rule for greys. */
export const ANSWER_WORDS = 6;
/** Each round answers at least 64 requests, unless their answers are forgotten at once. */
const MAX_ROUNDS = 1024;
const FAR = 1e6;

/** What changed in the views of a thread. */
export interface Update {
  /** `PLACE_WORDS` and the font size of each view that moved. */
  places: Float32Array;
  sizes: Float64Array;
  /** `SPOT_WORDS` of every spot if one of them got other cells. */
  spots?: Uint32Array;
  /** How many cells there are in all. */
  used: number;
  /** First cell and end of each part that changed, and the cells of all parts one after the other. */
  ranges: Uint32Array;
  cells: Uint32Array;
  /** Whether a row of any view has blinking text. */
  blinks: boolean;
  /** How often `Views.forget` was called before the rows were packed. */
  forgotten: number;
}

/** The side of a surface that has the fonts and the GPU, for the views of one thread. */
export interface Painter {
  /** Number and cell width in device pixels of the font for each size. */
  fonts(sizes: Float64Array): Float64Array | Promise<Float64Array>;
  /** Draws the characters that `WasmSurface.requests` names, with `ANSWER_WORDS` for each. */
  tiles(requests: Uint32Array): Uint32Array | Promise<Uint32Array>;
  update(update: Update): void | Promise<void>;
}

interface Shown {
  terminal: () => number;
  place: TerminalPlace;
  /** Terminals that are out of sight are not packed. */
  visible: boolean;
}

/** The views of one thread: packs what changed in their terminals. */
export class Views {
  /** Made with the first terminal: before that, the module may not be loaded. */
  private module?: WasmSurface;
  private readonly shown: (Shown | undefined)[] = [];
  private readonly free = new Set<number>();
  private moved = new Set<number>();
  private readonly fonts = new Map<number, [number: number, width: number]>();
  private running?: Promise<void>;
  private again?: Promise<void>;
  private disposed = false;
  private forgotten = 0;
  /** Value of `forgotten` that the module knows of, or -1 to pack everything again. */
  private known = 0;

  constructor(
    private readonly painter: Painter,
    private readonly fontSize: number,
  ) {}

  /** `terminal` returns the number of a live terminal in the module, or throws. */
  add(terminal: () => number, place: TerminalPlace): number {
    const [spot = this.shown.length] = this.free;
    this.free.delete(spot);
    this.shown[spot] = { terminal, place: { ...place }, visible: true };
    this.moved.add(spot);
    return spot;
  }

  move(spot: number, place: Partial<TerminalPlace>): void {
    Object.assign(this.shown[spot]!.place, place);
    this.moved.add(spot);
  }

  show(spot: number, visible: boolean): void {
    this.shown[spot]!.visible = visible;
    this.moved.add(spot);
  }

  remove(spot: number): void {
    this.shown[spot] = undefined;
    // A picture may be in the making, and the terminal may be freed right after this.
    this.module?.clear(spot);
    this.moved.add(spot);
  }

  /** The surface has other fonts and no characters: the next call of `render` packs everything. */
  forget(): void {
    this.forgotten++;
  }

  /** Resolves when the surface has what changed before the call. */
  async render(): Promise<void> {
    if (this.disposed) return;
    if (!this.running) {
      const moved = this.moved;
      this.moved = new Set();
      this.running = this.pack(moved)
        .catch((error: unknown) => {
          if (this.disposed) return;
          this.known = -1;
          for (const spot of moved) this.moved.add(spot);
          throw error;
        })
        .finally(() => (this.running = undefined));
      return this.running;
    }
    this.again ??= this.running
      .catch(() => {})
      .then(() => {
        this.again = undefined;
        return this.render();
      });
    return this.again;
  }

  private async pack(changed: Set<number>): Promise<void> {
    if (!changed.size && !this.module) return;
    const module = (this.module ??= new WasmSurface());
    const { forgotten } = this;
    if (this.known !== forgotten) {
      this.fonts.clear();
      this.shown.forEach((shown, spot) => shown && changed.add(spot));
      module.forget();
      this.known = forgotten;
    }
    const [places, sizes] = await this.place(module, [...changed]);
    let spots: Uint32Array | undefined;
    let used = 0;
    let blinks = false;
    const written: number[] = [];
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const packed = module.pack();
      if (packed.spots) spots = packed.spots;
      used = packed.used;
      for (const cell of packed.ranges) written.push(cell);
      ({ blinks } = packed);
      if (!packed.requests) break;
      // The next round forgets the tiles and goes on with the rows that are left.
      if (packed.requests === REQUESTS_FULL) continue;
      // oxlint-disable-next-line no-await-in-loop -- each round packs with the answers of the last one
      const answers = await this.painter.tiles(module.requests(packed.requests));
      for (let i = 0; i < answers.length; i += ANSWER_WORDS) {
        const [answer, place, extent, page, tint, rule] = answers.subarray(i, i + ANSWER_WORDS);
        module.answer(i / ANSWER_WORDS, answer, place, extent, page, tint !== 0);
        if (rule) module.setGreyRule(rule);
      }
    }
    // When cells move together between two rounds, all of them are written again and there are fewer.
    const ranges = written.filter((_, i) => written[i | 1] <= used);
    const cells = copied(module.cells(), ranges);
    // The cells of a view that was removed meanwhile may be those of the one before it.
    for (let at = 0; at < places.length; at += PLACE_WORDS)
      if (!this.shown[places[at]]) places[at + 1] = 0;
    await this.painter.update({
      places,
      sizes,
      spots,
      used,
      ranges: Uint32Array.from(ranges),
      cells,
      blinks,
      forgotten,
    });
  }

  /** Tells the module about the views that moved, and returns what the surface needs to know. */
  private async place(module: WasmSurface, moved: number[]): Promise<[Float32Array, Float64Array]> {
    const sizes = Float64Array.from(
      moved,
      (spot) => this.shown[spot]?.place.fontSize ?? this.fontSize,
    );
    const unknown = [...new Set(sizes)].filter((size) => !this.fonts.has(size));
    if (unknown.length) {
      const fonts = await this.painter.fonts(Float64Array.from(unknown));
      unknown.forEach((size, i) => this.fonts.set(size, [fonts[i * 2], fonts[i * 2 + 1]]));
    }
    const places = new Float32Array(moved.length * PLACE_WORDS);
    moved.forEach((spot, i) => {
      const at = i * PLACE_WORDS;
      places[at] = spot;
      const view = this.shown[spot];
      if (!view?.visible) {
        module.clear(spot);
        if (!view) this.free.add(spot);
        return;
      }
      const { left = 0, top = 0, order = 0, clip, cursor = true } = view.place;
      places.set([1, left, top, order], at + 1);
      places.set(
        clip ? [clip.left, clip.top, clip.right, clip.bottom] : [-FAR, -FAR, FAR, FAR],
        at + 5,
      );
      module.set(spot, view.terminal(), ...this.fonts.get(sizes[i])!, cursor);
    });
    return [places, sizes];
  }

  dispose(): void {
    this.disposed = true;
    this.module?.free();
  }
}

function copied(from: Uint32Array, ranges: number[]): Uint32Array {
  let words = 0;
  for (let i = 0; i < ranges.length; i += 2) words += (ranges[i + 1] - ranges[i]) * 4;
  const cells = new Uint32Array(words);
  for (let i = 0, at = 0; i < ranges.length; i += 2) {
    const part = from.subarray(ranges[i] * 4, ranges[i + 1] * 4);
    cells.set(part, at);
    at += part.length;
  }
  return cells;
}
