import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { TerminalSurface, TerminalSurfacePort } from "./surface";
import { ElementPlaces } from "./surface/elements";
import { ANSWER_WORDS, PLACE_WORDS, SPOT_WORDS, Views, type Update } from "./surface/views";
import { VtEngine, type VtTerminal } from "./vt-engine";

let engine: VtEngine;
let terminals: VtTerminal[];
beforeAll(async () => {
  engine = await VtEngine.load();
});
beforeEach(() => {
  terminals = [];
});
afterEach(() => {
  for (const terminal of terminals) terminal.free();
});

function terminal(cols: number, rows: number, text = ""): VtTerminal {
  const made = engine.createTerminal(cols, rows);
  made.write(text);
  terminals.push(made);
  return made;
}

/** A page that draws every character as a tile with its scalar as the place. */
class Page {
  private static fonts = 1000;
  readonly updates: Update[] = [];
  readonly asked: number[] = [];
  /** What the GPU has. */
  readonly cells: number[] = [];
  spots = new Uint32Array(0);
  failure?: Error;

  fonts(sizes: Float64Array): Float64Array {
    return Float64Array.from([...sizes].flatMap(() => [++Page.fonts, 8]));
  }

  tiles(requests: Uint32Array): Uint32Array {
    const answers: number[] = [];
    for (let at = 0; at < requests.length; at += 10 + requests[at + 8]) {
      const grey = requests[at] === 3;
      if (!grey) this.asked.push(requests[at + 1]);
      answers.push(...(grey ? [0x808080, 0, 0] : [0, requests[at + 1], 1]), 0, 1, 0);
    }
    expect(answers.length % ANSWER_WORDS).toBe(0);
    return Uint32Array.from(answers);
  }

  update(update: Update): void {
    if (this.failure) throw this.failure;
    this.updates.push(update);
    if (update.spots) this.spots = update.spots.slice();
    let from = 0;
    for (let i = 0; i < update.ranges.length; i += 2)
      for (let word = update.ranges[i] * 4; word < update.ranges[i + 1] * 4; word++)
        this.cells[word] = update.cells[from++];
  }

  /** The characters of the terminal at a spot. */
  text(spot: number): string {
    const [first, cols, rows] = this.spots.subarray(spot * SPOT_WORDS, (spot + 1) * SPOT_WORDS);
    return Array.from({ length: rows }, (_, y) =>
      Array.from({ length: cols }, (_, x) =>
        String.fromCodePoint(this.cells[(first + y * cols + x) * 4] || 32),
      )
        .join("")
        .trimEnd(),
    ).join("|");
  }

  get last(): Update {
    return this.updates.at(-1)!;
  }
}

describe("views of a surface", () => {
  test("only what changed is handed over", async () => {
    const page = new Page();
    const views = new Views(page, 15);
    const [a, b] = [terminal(80, 2, "one"), terminal(80, 2, "two")];
    views.add(() => a.number(), {});
    views.add(() => b.number(), { left: 7 });
    await views.render();
    expect([page.text(0), page.text(1)]).toEqual(["one|", "two|"]);
    expect(page.last.places.length).toBe(2 * PLACE_WORDS);
    b.write("\r\none");
    await views.render();
    expect(page.text(1)).toBe("two|one");
    // Both rows change, since the cursor leaves the first.
    expect([...page.last.ranges]).toEqual([160, 320]);
    expect(page.last.places.length).toBe(0);
    await views.render();
    expect(page.last.cells.length).toBe(0);
    views.dispose();
  });

  test("a view that is removed never shows the next terminal in the same place", async () => {
    const page = new Page();
    const views = new Views(page, 15);
    const kept = terminal(7, 1, "kept");
    const old = terminal(7, 1, "old");
    views.add(() => kept.number(), { cursor: false });
    const spot = views.add(() => old.number(), { cursor: false });
    await views.render();
    kept.write("\x1b[HKEPT");
    const pending = views.render();
    views.remove(spot);
    terminals.splice(terminals.indexOf(old), 1);
    old.free();
    terminal(7, 1, "PRIVATE");
    await pending;
    await views.render();
    expect(page.text(0)).toBe("KEPT");
    expect(page.asked.map((scalar) => String.fromCodePoint(scalar)).join("")).not.toMatch(/[RIVA]/);
    views.dispose();
  });

  test("a move hands over a place and no cells", async () => {
    const page = new Page();
    const views = new Views(page, 15);
    const a = terminal(4, 1, "abc");
    const spot = views.add(() => a.number(), { left: 1, top: 2, cursor: false });
    await views.render();
    views.move(spot, { top: 5, order: 3 });
    await views.render();
    expect([...page.last.places].slice(0, 5)).toEqual([spot, 1, 1, 5, 3]);
    expect(page.last.cells.length).toBe(0);
    expect(page.asked.length).toBe(3);
    views.dispose();
  });

  test("a terminal of another size keeps its text", async () => {
    const page = new Page();
    const views = new Views(page, 15);
    const [a, b] = [terminal(4, 1, "abcd"), terminal(4, 1, "efgh")];
    views.add(() => a.number(), {});
    views.add(() => b.number(), {});
    await views.render();
    a.resize(6, 2);
    await views.render();
    expect([page.text(0), page.text(1)]).toEqual(["abcd|", "efgh"]);
    views.dispose();
  });

  test("cells can move together while the page draws characters", async () => {
    const page = new Page();
    const views = new Views(page, 15);
    const [a, b, c] = [terminal(30, 2, "ab"), terminal(10, 1, "bab"), terminal(1, 8)];
    for (const each of [a, b, c]) views.add(() => each.number(), { cursor: false });
    await views.render();
    a.resize(4, 2);
    a.write("\x1b[2;1Hnew");
    b.write("\x1b[Haba");
    await views.render();
    expect(page.last.used).toBe(26);
    expect([page.text(0), page.text(1)]).toEqual(["ab|new", "aba"]);
    views.dispose();
  });

  test("a spot is used again, and views out of sight have no cells", async () => {
    const page = new Page();
    const views = new Views(page, 15);
    const [a, b] = [terminal(4, 1, "abcd"), terminal(4, 1, "efgh")];
    const spot = views.add(() => a.number(), {});
    await views.render();
    views.remove(spot);
    await views.render();
    expect([...page.last.places].slice(0, 2)).toEqual([spot, 0]);
    expect(views.add(() => b.number(), {})).toBe(spot);
    await views.render();
    expect(page.text(spot)).toBe("efgh");
    views.show(spot, false);
    b.write("\x1b[Hxxxx");
    await views.render();
    expect(page.last.places[1]).toBe(0);
    expect(page.last.cells.length).toBe(0);
    views.show(spot, true);
    await views.render();
    expect(page.text(spot)).toBe("xxxx");
    views.dispose();
  });

  test("a surface with other glyphs gets everything again", async () => {
    const page = new Page();
    const views = new Views(page, 15);
    const a = terminal(4, 1, "abcd");
    views.add(() => a.number(), {});
    await views.render();
    views.forget();
    await views.render();
    expect(page.last).toMatchObject({ forgotten: 1, used: 4 });
    expect(page.last.places.length).toBe(PLACE_WORDS);
    expect([...page.last.spots!]).toEqual([0, 4, 1]);
    expect([...page.last.ranges]).toEqual([0, 4]);
    views.dispose();
  });

  test("a picture that failed is made up for by the next", async () => {
    const page = new Page();
    const views = new Views(page, 15);
    const a = terminal(4, 1, "abcd");
    views.add(() => a.number(), {});
    page.failure = new Error("no room");
    await expect(views.render()).rejects.toThrow("no room");
    page.failure = undefined;
    await views.render();
    expect(page.text(0)).toBe("abcd");
    views.dispose();
  });

  test("a view that was removed before a failed picture goes with the next", async () => {
    const page = new Page();
    const views = new Views(page, 15);
    const a = terminal(4, 1, "abcd");
    const spot = views.add(() => a.number(), {});
    await views.render();
    views.remove(spot);
    page.failure = new Error("no room");
    await expect(views.render()).rejects.toThrow("no room");
    page.failure = undefined;
    await views.render();
    expect([...page.last.places].slice(0, 2)).toEqual([spot, 0]);
    const added = [views.add(() => a.number(), {}), views.add(() => a.number(), {})];
    expect(new Set(added).size).toBe(2);
    views.dispose();
  });

  test("views added after one that went during its first picture get spots of their own", async () => {
    const page = new Page();
    const views = new Views(page, 15);
    const a = terminal(4, 1, "abcd");
    const spot = views.add(() => a.number(), {});
    const picture = views.render();
    views.remove(spot);
    await picture;
    await views.render();
    const added = [views.add(() => a.number(), {}), views.add(() => a.number(), {})];
    expect(new Set(added).size).toBe(2);
    views.dispose();
  });

  test("a cursor that only gets another color is drawn again", async () => {
    const page = new Page();
    const views = new Views(page, 15);
    const a = terminal(4, 1, "ab");
    views.add(() => a.number(), {});
    await views.render();
    a.write("\x1b]12;#123456\x07");
    await views.render();
    expect(page.cells[2 * 4 + 2] & 0xffffff).toBe(0x123456);
    views.dispose();
  });

  test("a surface can be let go of during a picture", async () => {
    const page = new Page();
    const views = new Views(page, 15);
    const a = terminal(4, 1, "abcd");
    views.add(() => a.number(), {});
    const picture = views.render();
    views.dispose();
    await picture;
    expect(page.updates.length).toBe(0);
    await views.render();
  });

  test("calls during a picture share the next one, which has the newest output", async () => {
    const page = new Page();
    const views = new Views(page, 15);
    const a = terminal(4, 1, "abcd");
    views.add(() => a.number(), {});
    const first = views.render();
    a.write("\x1b[Hwxyz");
    await Promise.all([first, views.render(), views.render()]);
    expect(page.updates.length).toBe(2);
    expect(page.text(0)).toBe("wxyz");
    views.dispose();
  });

  test("a terminal that was freed before its view is an error", async () => {
    const views = new Views(new Page(), 15);
    const gone = engine.createTerminal(4, 1);
    const spot = views.add(() => gone.number(), {});
    await views.render();
    gone.free();
    await expect(views.render()).rejects.toThrow(/freed/);
    views.remove(spot);
    await views.render();
    views.dispose();
  });
});

describe("a surface for a worker", () => {
  test("packs terminals and groups, and again when the page asks for it", async () => {
    const { port1, port2 } = new MessageChannel();
    const page = new Page();
    port1.onmessage = ({ data: { id, name, value } }) => {
      const answer = page[name as "fonts" | "tiles" | "update"](value as never);
      port1.postMessage({ id, value: answer });
    };
    const surface = new TerminalSurfacePort(port2);
    const group = engine.createTerminalGroup(2, 2, 1);
    try {
      group.write(new TextEncoder().encode("abcd"), Uint32Array.of(0, 2, 4));
      surface.add(terminal(3, 1, "one"), {});
      const second = surface.add({ group, index: 1 }, {});
      await surface.render();
      expect([page.text(0), page.text(1)]).toEqual(["one", "cd"]);
      port1.postMessage({ id: 0 });
      await vi.waitFor(() => expect(page.last.forgotten).toBe(1));
      expect(page.text(1)).toBe("cd");
      second.remove();
      second.remove();
      expect(() => second.move({ left: 1 })).toThrow(/after remove/);
      await surface.render();
    } finally {
      group.free();
      port1.close();
      port2.close();
    }
  });

  test("refuses a terminal of another copy of the package", async () => {
    vi.resetModules();
    const { VtEngine: Other } = await import("./vt-engine");
    // Vite would replace the address in a literal with one of its server.
    const wasm = "./generated/termsplit_vt_wasm_bg.wasm";
    const other = await Other.load(new URL(wasm, import.meta.url));
    const { port1, port2 } = new MessageChannel();
    const surface = new TerminalSurfacePort(port2);
    const foreign = other.createTerminal(3, 1);
    const group = other.createTerminalGroup(1, 3, 1);
    // Both are the first of their module.
    expect(() => surface.add(foreign, {})).toThrow(/another copy/);
    expect(() => surface.add({ group, index: 0 }, {})).toThrow(/another copy/);
    foreign.free();
    group.free();
    surface.dispose();
    port1.close();
    port2.close();
  });

  test("a view stays with its terminal of a group", async () => {
    const { port1, port2 } = new MessageChannel();
    const page = new Page();
    port1.onmessage = ({ data: { id, name, value } }) => {
      const answer = page[name as "fonts" | "tiles" | "update"](value as never);
      port1.postMessage({ id, value: answer });
    };
    const surface = new TerminalSurfacePort(port2);
    const group = engine.createTerminalGroup(2, 1, 1);
    group.write(new TextEncoder().encode("ab"), Uint32Array.of(0, 1, 2));
    const target = { group, index: 0 };
    const view = surface.add(target, {});
    await surface.render();
    target.index = 1;
    view.move({ left: 20 });
    await surface.render();
    expect(page.text(0)).toBe("a");
    surface.dispose();
    group.free();
    port1.close();
    port2.close();
  });

  test("a part that is disposed of leaves the port and does not wait for the page", async () => {
    const { port1, port2 } = new MessageChannel();
    const surface = new TerminalSurfacePort(port2);
    surface.add(terminal(3, 1), {});
    const picture = surface.render();
    surface.dispose();
    await picture;
    expect(port2.onmessage).toBeNull();
    await surface.render();
    port1.close();
    port2.close();
  });

  test("a picture that the page asks for may fail", async () => {
    const { port1, port2 } = new MessageChannel();
    const page = new Page();
    port1.onmessage = ({ data: { id, name, value } }) => {
      const answer = page[name as "fonts" | "tiles" | "update"](value as never);
      port1.postMessage({ id, value: answer });
    };
    const surface = new TerminalSurfacePort(port2);
    const gone = engine.createTerminal(3, 1);
    surface.add(gone, {});
    await surface.render();
    gone.free();
    const failed = vi.fn();
    process.on("unhandledRejection", failed);
    try {
      port1.postMessage({ id: 0 });
      await expect(surface.render()).rejects.toThrow(/freed|after free/);
      await new Promise((resolve) => setTimeout(resolve));
      expect(failed).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", failed);
      surface.dispose();
      port1.close();
      port2.close();
    }
  });

  test("an error of the page rejects the picture", async () => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = ({ data }) => port1.postMessage({ id: data.id, error: "Error: no GPU" });
    const surface = new TerminalSurfacePort(port2);
    surface.add(terminal(3, 1), {});
    await expect(surface.render()).rejects.toThrow("no GPU");
    port1.close();
    port2.close();
  });
});

describe("views in elements of the page", () => {
  const box = (left: number, top: number, width: number, height: number) => {
    const element = document.createElement("div");
    element.getBoundingClientRect = () => new DOMRect(left, top, width, height);
    Object.defineProperties(element, {
      clientWidth: { value: width },
      clientHeight: { value: height },
    });
    return element;
  };

  test("follow their element, as far as its ancestors show it", () => {
    const views = { move: vi.fn(), show: vi.fn() };
    const canvas = document.createElement("canvas");
    canvas.getBoundingClientRect = () => new DOMRect(10, 10, 500, 500);
    const scroller = box(60, 60, 200, 100);
    scroller.style.overflow = "auto";
    const inner = box(60, 0, 150, 500);
    inner.style.overflow = "hidden";
    scroller.append(inner);
    const element = box(60, 20, 200, 80);
    inner.append(element);
    document.body.append(canvas, scroller);
    const places = new ElementPlaces(canvas, views as unknown as Views);
    places.set(4, element);
    places.update();
    expect(views.show).toHaveBeenLastCalledWith(4, true);
    const clip = { left: 50, top: 50, right: 200, bottom: 90 };
    expect(views.move).toHaveBeenLastCalledWith(4, { left: 50, top: 10, clip });
    places.update();
    expect(views.move).toHaveBeenCalledOnce();
    places.moved(4);
    places.update();
    expect(views.move).toHaveBeenCalledTimes(2);
    expect(views.move).toHaveBeenLastCalledWith(4, { left: 50, top: 10, clip });
    element.getBoundingClientRect = () => new DOMRect(60, -30, 200, 80);
    places.update();
    expect(views.show).toHaveBeenLastCalledWith(4, false);
    places.set(4, undefined);
    expect(views.show).toHaveBeenLastCalledWith(4, true);
    expect(views.move).toHaveBeenLastCalledWith(4, { clip: undefined });
  });
});

test("there is no surface without WebGPU", async () => {
  expect(await TerminalSurface.create(document.createElement("canvas"))).toBeUndefined();
});
