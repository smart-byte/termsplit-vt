/** Images (Kitty graphics and Sixel) that the engine keeps, from the program's output to the canvas. */

import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { CanvasRenderer } from "../lib/renderer";
import type { Terminal } from "../lib/terminal";
import { createIsolatedTerminal } from "../lib/test-helpers";
import { VtEngine, type WasmStateSource } from "../lib/vt-engine";
import { makeFakeCanvas, RecordingCanvasContext } from "./fakes/recording-canvas";

const apc = (keys: string, bytes: number[] = []) =>
  `\x1b_G${keys};${btoa(String.fromCharCode(...bytes))}\x1b\\`;
const pixel = (keys: string, rgb: number[]) => apc(`f=24,s=1,v=1,${keys}`, rgb);

interface FakeBitmap {
  pixels: number[];
  closed: boolean;
  close(): void;
}

/** Keeps the bytes that a bitmap was made of. */
class FakeOffscreenCanvas {
  private pixels: number[] = [];
  constructor(
    readonly width: number,
    readonly height: number,
  ) {}
  getContext() {
    return {
      putImageData: (image: { data: Uint8ClampedArray }) => (this.pixels = [...image.data]),
    };
  }
  transferToImageBitmap(): FakeBitmap {
    return {
      pixels: this.pixels,
      closed: false,
      close() {
        this.closed = true;
      },
    };
  }
}

class FakeImageData {
  constructor(
    readonly data: Uint8ClampedArray,
    readonly width: number,
    readonly height: number,
  ) {}
}

const bitmap = (source: WasmStateSource, id: number) =>
  source.getGraphicsImage(id) as unknown as FakeBitmap | null;

beforeEach(() => {
  vi.stubGlobal("OffscreenCanvas", FakeOffscreenCanvas);
  vi.stubGlobal("ImageData", FakeImageData);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("images of an engine terminal", () => {
  let engine: VtEngine;
  const open = (imageStorageLimit?: number) => {
    const terminal = engine.createTerminal(10, 4, { scrollbackLimit: 20, imageStorageLimit });
    terminal.setCellSize(8, 16);
    return terminal;
  };

  beforeAll(async () => {
    engine = await VtEngine.load();
  });

  test("are off unless a limit is set, and a limit has to be a number of bytes", () => {
    const terminal = open();
    terminal.write(pixel("a=T,i=1", [1, 2, 3]));
    expect(terminal.getGraphicsPlacements()).toEqual([]);
    expect(terminal.getImagePixels(1)).toBeNull();
    terminal.free();
    expect(() => open(-1)).toThrow(RangeError);
    expect(() => open(1.5)).toThrow(RangeError);
    expect(() => open(320_000_001)).toThrow(RangeError);
  });

  test("have places and sizes in fractions of a cell", () => {
    const terminal = open(1000);
    terminal.write(`ab${apc("a=T,i=3000000000,f=24,s=2,v=1,X=2,Y=4,z=-4", [1, 2, 3, 4, 5, 6])}`);
    expect(terminal.getGraphicsPlacements()).toEqual([
      {
        image_id: 3_000_000_000,
        col: 2.25,
        row: 0.25,
        cols: 0.25,
        rows: 0.0625,
        z: -4,
        src: [0, 0, 2, 1],
      },
    ]);
    const image = terminal.getImagePixels(3_000_000_000)!;
    expect([image.width, image.height]).toEqual([2, 1]);
    expect([...image.data]).toEqual([1, 2, 3, 255, 4, 5, 6, 255]);
    terminal.free();
  });

  test("come as Sixel, too, and change with the cells under them", () => {
    const terminal = open(10_000);
    // Three cells of red pixels in one row.
    terminal.write('\x1bPq"1;1;24;16#1;2;100;0;0#1!24~-!24~-!24N\x1b\\');
    const [placement] = terminal.getGraphicsPlacements();
    expect(placement).toMatchObject({ col: 0, row: 0, cols: 3, rows: 1, z: -1 });
    expect([...terminal.getImagePixels(placement!.image_id)!.data.slice(0, 4)]).toEqual([
      255, 0, 0, 255,
    ]);
    terminal.write("\x1b[2Gx");
    expect(terminal.getGraphicsPlacements()).toMatchObject([
      { col: 0, cols: 1, src: [0, 0, 8, 16] },
      { col: 2, cols: 1, src: [16, 0, 8, 16] },
    ]);
    terminal.free();
  });

  test("keep their place in the scrollback and end with it", () => {
    const terminal = open(1000);
    terminal.write(`${pixel("a=T,i=1,C=1", [1, 2, 3])}${"\r\n".repeat(6)}`);
    expect(terminal.getGraphicsPlacements()).toMatchObject([{ row: -3 }]);
    terminal.write("\r\n".repeat(100));
    expect(terminal.getGraphicsPlacements()).toEqual([]);
    terminal.free();
  });

  test("are listed in full when there are more than the first buffer holds", () => {
    const terminal = open(1000);
    terminal.write(pixel("a=t,i=1", [1, 2, 3]));
    for (let p = 1; p <= 300; p++) terminal.write(apc(`a=p,i=1,p=${p},C=1,q=2`));
    expect(terminal.getGraphicsPlacements()).toHaveLength(300);
    terminal.free();
  });

  test("get a new bitmap when their pixels change, and tell the page to draw", () => {
    const terminal = open(1000);
    const source = engine.wrapStateSource(terminal) as WasmStateSource;
    terminal.write(pixel("a=T,i=1,p=1,C=1", [1, 2, 3]));
    source.sync();
    source.clearDirty();
    source.getGraphicsPlacements();
    const first = bitmap(source, 1)!;
    expect(first.pixels).toEqual([1, 2, 3, 255]);
    expect(bitmap(source, 1)).toBe(first);

    let calls = 0;
    source.onRenderInvalidated(() => calls++);
    terminal.write(pixel("a=T,i=1,p=1,C=1", [4, 5, 6]));
    source.sync();
    expect(calls).toBe(1);
    source.getGraphicsPlacements();
    expect(bitmap(source, 1)!.pixels).toEqual([4, 5, 6, 255]);
    expect(first.closed).toBe(true);
    terminal.free();
  });

  test("close their bitmap when nothing draws it any more", () => {
    const terminal = open(1000);
    const source = engine.wrapStateSource(terminal) as WasmStateSource;
    terminal.write(pixel("a=T,i=1", [1, 2, 3]) + pixel("a=T,i=2", [1, 2, 3]));
    source.getGraphicsPlacements();
    const [first, second] = [bitmap(source, 1)!, bitmap(source, 2)!];
    source.getGraphicsPlacements();
    bitmap(source, 2);
    source.getGraphicsPlacements();
    expect([first.closed, second.closed]).toEqual([true, false]);
    source.dispose();
    expect(second.closed).toBe(true);
    terminal.free();
  });

  test("are missing without OffscreenCanvas", () => {
    vi.stubGlobal("OffscreenCanvas", undefined);
    const terminal = open(1000);
    const source = engine.wrapStateSource(terminal) as WasmStateSource;
    terminal.write(pixel("a=T,i=1", [1, 2, 3]));
    expect(source.getGraphicsImage(1)).toBeNull();
    terminal.free();
  });

  test("can cover more rows and columns than a signed number holds", () => {
    const terminal = open(1000);
    terminal.write(pixel("a=T,i=1,C=1,c=300000000,r=3000000000", [1, 2, 3]));
    const [place] = terminal.getGraphicsPlacements();
    expect(place.cols).toBe(300_000_000);
    expect(place.rows).toBeGreaterThan(200_000_000);
    terminal.free();
    const unsized = engine.createTerminal(10, 4, { imageStorageLimit: 1000 });
    unsized.write(pixel("a=T,i=1,C=1,c=2147483648,r=2147483649", [1, 2, 3]));
    expect(unsized.getGraphicsPlacements()).toMatchObject([
      { cols: 2_147_483_648, rows: 2_147_483_649 },
    ]);
    unsized.free();
  });

  test("move on with the clock of the page", () => {
    const terminal = open(1000);
    terminal.write(pixel("a=T,i=1,C=1", [1, 1, 1]) + pixel("a=f,i=1,z=40", [2, 2, 2]));
    terminal.write(apc("a=a,i=1,r=1,z=30") + apc("a=a,i=1,s=3,v=1"));
    terminal.update();
    terminal.markClean();
    expect(terminal.advanceImages(1000)).toBe(30);
    expect(terminal.isDirty()).toBe(false);
    expect(terminal.advanceImages(1030)).toBe(40);
    expect(terminal.isDirty()).toBe(true);
    expect(terminal.getImagePixels(1)!.data[0]).toBe(2);
    expect(() => terminal.advanceImages(-1)).toThrow(RangeError);
    terminal.free();
  });

  test("a renderer makes bitmaps only for the images in view", () => {
    const terminal = open(1000);
    const source = engine.wrapStateSource(terminal) as WasmStateSource;
    terminal.write(
      pixel("a=T,i=1,C=1", [1, 2, 3]) + "\r\n".repeat(8) + pixel("a=T,i=2,C=1", [4, 5, 6]),
    );
    const context = new RecordingCanvasContext();
    const renderer = new CanvasRenderer(makeFakeCanvas(context), {
      fontSize: 15,
      fontFamily: "monospace",
      devicePixelRatio: 1,
      cursorBlink: false,
    });
    const drawn = (viewportY: number) => {
      context.calls.length = 0;
      renderer.render(source, true, viewportY, source);
      return context.calls
        .filter((call) => call.method === "drawImage")
        .map((call) => (call.args[0] as FakeBitmap).pixels[0]);
    };
    expect(drawn(0)).toEqual([4]);
    expect(drawn(source.getScrollbackLength())).toEqual([1]);
    terminal.free();
  });
});

describe("images in Terminal", () => {
  let term: Terminal | undefined;

  afterEach(() => {
    term?.dispose();
    term = undefined;
  });

  const answers = async (options: { imageStorageLimit?: number }) => {
    term = await createIsolatedTerminal({ cols: 20, rows: 3, ...options });
    term.open(document.createElement("div"));
    let reply = "";
    term.onData((data) => (reply += data));
    await new Promise<void>((resolve) => term!.write(pixel("a=q,i=7", [1, 2, 3]), resolve));
    return reply;
  };

  test("are on, so a program that asks gets an answer", async () => {
    expect(await answers({})).toBe("\x1b_Gi=7;OK\x1b\\");
  });

  test("are off with a limit of zero, and the program gets none", async () => {
    expect(await answers({ imageStorageLimit: 0 })).toBe("");
  });

  test("an animation that scrolled out of view lets the terminal rest", async () => {
    term = await createIsolatedTerminal({ cols: 20, rows: 3 });
    term.open(document.createElement("div"));
    let paints = 0;
    term.onRender(() => paints++);
    term.write(
      pixel("a=T,i=1,C=1", [1, 1, 1]) +
        pixel("a=f,i=1,z=5", [2, 2, 2]) +
        apc("a=a,i=1,r=1,z=5") +
        apc("a=a,i=1,s=3,v=1"),
    );
    await vi.waitFor(() => expect(paints).toBeGreaterThan(3));
    term.write("\r\n".repeat(8));
    await vi.waitFor(() => expect(term!.buffer.active.baseY).toBeGreaterThan(3));
    await new Promise((resolve) => setTimeout(resolve, 100));
    const before = paints;
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(paints).toBe(before);
    term.scrollToTop();
    await vi.waitFor(() => expect(paints).toBeGreaterThan(before + 3));
  });

  test("leave no bitmap and no timer behind when the terminal is disposed", async () => {
    const made = vi.spyOn(FakeOffscreenCanvas.prototype, "transferToImageBitmap");
    const started = vi.spyOn(globalThis, "setTimeout");
    const stopped = vi.spyOn(globalThis, "clearTimeout");
    term = await createIsolatedTerminal({ cols: 20, rows: 3 });
    term.open(document.createElement("div"));
    // The next picture is due in ten seconds.
    term.write(
      pixel("a=T,i=1,C=1", [1, 1, 1]) +
        pixel("a=f,i=1,z=10000", [2, 2, 2]) +
        apc("a=a,i=1,r=1,z=10000") +
        apc("a=a,i=1,s=3,v=1"),
    );
    const timers = () =>
      started.mock.results.filter((_, i) => Number(started.mock.calls[i][1]) > 9000);
    const waiting = () =>
      timers().filter(({ value }) => !stopped.mock.calls.some(([timer]) => timer === value));
    await vi.waitFor(() => expect(waiting()).toHaveLength(1));
    const paints = timers().length;
    term.write("x");
    await vi.waitFor(() => expect(timers().length).toBeGreaterThan(paints));
    expect(waiting()).toHaveLength(1);
    term.dispose();
    expect(waiting()).toEqual([]);
    expect(made).toHaveBeenCalled();
    expect(made.mock.results.filter(({ value }) => !(value as FakeBitmap).closed)).toEqual([]);
  });

  test("an animation keeps the terminal painting", async () => {
    term = await createIsolatedTerminal({ cols: 20, rows: 3 });
    term.open(document.createElement("div"));
    let paints = 0;
    term.onRender(() => paints++);
    term.write(
      pixel("a=T,i=1,C=1", [1, 1, 1]) +
        pixel("a=f,i=1,z=20", [2, 2, 2]) +
        apc("a=a,i=1,r=1,z=20") +
        apc("a=a,i=1,s=3,v=1"),
    );
    await vi.waitFor(() => expect(paints).toBeGreaterThan(4));
  });
});
