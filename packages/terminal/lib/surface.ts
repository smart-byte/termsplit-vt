/**
 * Entry point for many terminals on one canvas (`@termsplit/terminal/surface`).
 *
 * `Terminal` has a canvas of its own, which the page styles like every other element. A
 * `TerminalSurface` draws any number of terminals of `@termsplit/terminal/wasm` as views with a
 * place on one canvas instead. It only shows them: input, selection and links are up to the page.
 */

import type { RendererOptions } from "./renderer";
import { ElementPlaces } from "./surface/elements";
import { SurfacePainter } from "./surface/painter";
import { Views, type Painter, type Update } from "./surface/views";
import { VtTerminal, VtTerminalGroup } from "./vt-engine";

/** Where and how a surface shows a terminal. Lengths are in CSS pixels from its upper left corner. */
export interface TerminalPlace {
  /** Default: 0. */
  left?: number;
  /** Default: 0. */
  top?: number;
  /**
   * Where the view is instead of `left`, `top` and `clip`: in this element of the page, as far as
   * its ancestors do not clip it. The surface looks for its place with each `render()`, until the
   * view moves to `element: undefined`. Not for terminals of a worker.
   */
  element?: Element;
  /**
   * Default: the font size of the surface. Characters that are larger than 1,024 device pixels,
   * with the space of a cell on each side, do not show.
   */
  fontSize?: number;
  /** Views with a higher order cover the others. Those that overlap need different ones. Default: 0. */
  order?: number;
  /** The part of the surface in which the view shows. Default: everywhere. */
  clip?: { left: number; top: number; right: number; bottom: number };
  /** Whether the cursor shows, as a block that does not blink. Default: true. */
  cursor?: boolean;
}

/** A terminal, or one of a group by its index. */
export type SurfaceTerminal = VtTerminal | { group: VtTerminalGroup; index: number };

/** A terminal on a surface. What is changed here shows with the next `render()`. */
export interface TerminalView {
  /** Changes the given parts of the place. */
  move(place: Partial<TerminalPlace>): void;
  /** Takes the terminal off the surface. Do this before you free it. */
  remove(): void;
}

/** The font of a surface, as for `Terminal`. Colors come from the terminals. */
export interface SurfaceOptions extends Pick<
  RendererOptions,
  "fontSize" | "fontFamily" | "fontMetrics" | "lineHeight" | "stemDarkening" | "devicePixelRatio"
> {
  /** Called when the GPU is gone for good. The surface shows nothing from then on. */
  onLost?: () => void;
}

const DEFAULT_FONT_SIZE = 15;

function addTo(
  views: Views,
  terminal: SurfaceTerminal,
  place: TerminalPlace,
  elements?: ElementPlaces,
): TerminalView {
  const { group, index } = "group" in terminal ? terminal : { group: terminal, index: 0 };
  // Each copy of the package has a WebAssembly module of its own, with the same numbers.
  if (!(group instanceof VtTerminal || group instanceof VtTerminalGroup))
    throw new TypeError("The terminal comes from another copy of @termsplit/terminal");
  const spot = views.add(() => group.number(index), place);
  if (place.element) elements?.set(spot, place.element);
  let removed = false;
  return {
    move: (to) => {
      if (removed) throw new Error("TerminalView.move() called after remove()");
      if ("element" in to) elements?.set(spot, to.element);
      views.move(spot, to);
      elements?.moved(spot);
    },
    remove: () => {
      if (removed) return;
      elements?.set(spot, undefined);
      views.remove(spot);
      removed = true;
    },
  };
}

/** Shows any number of terminals on one canvas. */
export class TerminalSurface {
  private readonly views: Views;
  private readonly elements: ElementPlaces;
  private size?: [width: number, height: number];

  private constructor(
    canvas: HTMLCanvasElement,
    private readonly painter: SurfacePainter,
    private readonly fontSize: number,
  ) {
    const own = painter.connect(() => {
      this.views.forget();
      // The next call of the program reports what is wrong.
      this.render().catch(() => {});
    });
    this.views = new Views(own, fontSize);
    this.elements = new ElementPlaces(canvas, this.views);
  }

  /** Resolves to `undefined` where WebGPU is missing or fails, or the canvas has another context. */
  static async create(
    canvas: HTMLCanvasElement,
    options: SurfaceOptions = {},
  ): Promise<TerminalSurface | undefined> {
    const { onLost, ...font } = options;
    let surface: TerminalSurface | undefined;
    const onRatio = () => {
      try {
        if (surface?.size) surface.resize(...surface.size);
      } catch {
        // Too large for the GPU at this zoom: the browser stretches the pixels that there are.
      }
    };
    const painter = await SurfacePainter.create(canvas, font, onRatio, () => onLost?.());
    const { fontSize = DEFAULT_FONT_SIZE } = options;
    surface = painter && new TerminalSurface(canvas, painter, fontSize);
    return surface;
  }

  /** Shows a terminal of this thread from the next `render()` on. */
  add(terminal: SurfaceTerminal, place: TerminalPlace): TerminalView {
    return addTo(this.views, terminal, place, this.elements);
  }

  /**
   * Shows the terminals that a `TerminalSurfacePort` at the other end of `port` has. The place of
   * their views is on this surface, too. When the worker ends, they stay on it until the function
   * that this returns is called.
   */
  connect(port: MessagePort): () => void {
    const painter = this.painter.connect(() => port.postMessage({ id: 0 }));
    port.onmessage = async ({ data: { id, name, value } }: MessageEvent<Call>) => {
      try {
        port.postMessage({ id, value: await painter[name](value as never) });
      } catch (error) {
        port.postMessage({ id, error: String(error) });
      }
    };
    return () => {
      port.onmessage = null;
      painter.disconnect();
    };
  }

  /**
   * Draws the picture with everything that changed in the terminals of this thread, and with what
   * the ports have handed over. Call it in an animation frame after output, not for each write. It
   * can run in every frame, since it draws nothing when nothing changed.
   */
  async render(): Promise<void> {
    this.elements.update();
    await this.views.render();
    if (this.painter.changed) this.painter.draw();
  }

  /** Gives the canvas a size in CSS pixels. */
  resize(width: number, height: number): void {
    this.size = [width, height];
    this.painter.resize(width, height);
  }

  /** Size of a cell in CSS pixels, to find out how many of them fit a place. */
  getMetrics(fontSize = this.fontSize): { width: number; height: number } {
    return this.painter.metrics(fontSize);
  }

  /** Lets go of the canvas. The terminals stay with their owner. */
  dispose(): void {
    this.views.dispose();
    this.painter.dispose();
  }
}

type Call = { id: number; name: keyof Painter; value: unknown };
type Reply = { id: number; value?: unknown; error?: string };

/**
 * The part of a surface for the terminals of a worker, which then parses and packs their output
 * beside the page. The page passes the other end of `port` to `TerminalSurface.connect()`.
 */
export class TerminalSurfacePort {
  private readonly views: Views;
  private readonly calls = new Map<number, (reply: Reply) => void>();
  private count = 0;

  /** `fontSize` is the default for the views of this thread. */
  constructor(
    private readonly port: MessagePort,
    options: Pick<SurfaceOptions, "fontSize"> = {},
  ) {
    const painter: Painter = {
      fonts: (sizes) => this.call("fonts", sizes),
      tiles: (requests) => this.call("tiles", requests, [requests.buffer]),
      update: (update: Update) =>
        this.call("update", update, [update.cells.buffer, update.ranges.buffer]),
    };
    this.views = new Views(painter, options.fontSize ?? DEFAULT_FONT_SIZE);
    port.onmessage = ({ data }: MessageEvent<Reply>) => {
      if (data.id) {
        this.calls.get(data.id)?.(data);
        this.calls.delete(data.id);
        return;
      }
      this.views.forget();
      this.render().catch(() => {});
    };
  }

  /** Shows a terminal of this thread, as `TerminalSurface.add()` does. */
  add(terminal: SurfaceTerminal, place: TerminalPlace): TerminalView {
    return addTo(this.views, terminal, place);
  }

  /**
   * Hands over what changed. When it resolves, the next `TerminalSurface.render()` of the page has
   * all of it.
   */
  render(): Promise<void> {
    return this.views.render();
  }

  /** Lets go of the port, for a worker that goes on. The page has to disconnect its end, too. */
  dispose(): void {
    this.port.onmessage = null;
    this.views.dispose();
    for (const answer of this.calls.values()) answer({ id: 0, error: "the part is disposed of" });
    this.calls.clear();
  }

  private call<T>(name: Call["name"], value: unknown, transfer: Transferable[] = []): Promise<T> {
    return new Promise((resolve, reject) => {
      const id = ++this.count;
      this.calls.set(id, (reply) =>
        reply.error === undefined ? resolve(reply.value as T) : reject(new Error(reply.error)),
      );
      this.port.postMessage({ id, name, value } satisfies Call, transfer);
    });
  }
}
