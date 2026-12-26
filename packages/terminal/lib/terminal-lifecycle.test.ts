/**
 * What listeners may do from inside a public event: write, dispose the terminal, load an addon.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { CanvasRenderer } from "./renderer";
import type { Terminal } from "./terminal";
import { createIsolatedTerminal } from "./test-helpers";

describe("listeners of public events", () => {
  let frames: Map<number, FrameRequestCallback>;
  let host: HTMLElement;
  let term: Terminal;

  function flushFrames(): void {
    const batch = [...frames.values()];
    frames.clear();
    for (const callback of batch) callback(performance.now());
  }

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    frames = new Map();
    let nextId = 1;
    vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((callback) => {
      frames.set(nextId, callback);
      return nextId++;
    });
    vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation((id) => {
      frames.delete(id);
    });
    host = document.body.appendChild(document.createElement("div"));
    term = await createIsolatedTerminal({ cols: 8, rows: 2, autoFocus: false });
  });

  afterEach(() => {
    term.dispose();
    host.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  /** Text of the first row at each paint. */
  function recordPaints(): string[] {
    const painted: string[] = [];
    const render = CanvasRenderer.prototype.render;
    vi.spyOn(CanvasRenderer.prototype, "render").mockImplementation(function (
      this: CanvasRenderer,
      ...args
    ) {
      const cells = args[0].getLine(0)!;
      painted.push(String.fromCodePoint(...cells.map((cell) => cell.codepoint || 32)).trim());
      return render.apply(this, args);
    });
    return painted;
  }

  test("output written from onRender is painted in the next frame", () => {
    term.open(host);
    flushFrames();
    const painted = recordPaints();
    const subscription = term.onRender(() => {
      subscription.dispose();
      term.write("B");
    });

    term.write("A");
    flushFrames();
    flushFrames();

    expect(painted).toEqual(["A", "AB"]);
    expect(frames.size).toBe(0);
  });

  test("output written from the onRender of open() is painted in the next frame", () => {
    const painted = recordPaints();
    const subscription = term.onRender(() => {
      subscription.dispose();
      term.write("B");
    });

    term.open(host);
    flushFrames();

    expect(painted).toEqual(["", "B"]);
  });

  test.each(["onSizePresentation", "onRender"] as const)(
    "disposing from the %s of open() installs nothing more",
    (event) => {
      const observe = vi.spyOn(ResizeObserver.prototype, "observe");
      const activate = vi.fn();
      term.loadAddon({ activate() {}, dispose() {}, reattach: activate } as never);
      term[event](() => {
        observe.mockClear();
        term.dispose();
      });

      expect(() => term.open(host)).not.toThrow();

      expect(term.disposed).toBe(true);
      expect(host.childElementCount).toBe(0);
      expect(observe).not.toHaveBeenCalled();
      expect(activate).not.toHaveBeenCalled();
      expect(() => term.search).toThrow("not loaded");
      expect(frames.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  test("disposing from onCursorMove ends the paint", () => {
    term.open(host);
    flushFrames();
    term.onCursorMove(() => term.dispose());

    term.write("\r\n");
    flushFrames();

    expect(term.disposed).toBe(true);
    expect(frames.size).toBe(0);
  });

  test("disposing from onScroll leaves no timer and does not throw", () => {
    term.open(host);
    term.write("a\r\nb\r\nc\r\nd");
    flushFrames();
    term.onScroll(() => term.dispose());

    term.element!.dispatchEvent(
      new WheelEvent("wheel", { deltaY: -4, bubbles: true, cancelable: true }),
    );

    expect(term.disposed).toBe(true);
    expect(frames.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("disposing from onKey while a paging shortcut arrives does not throw", () => {
    term.open(host);
    const errors: unknown[] = [];
    const onError = (event: ErrorEvent) => errors.push(event.error);
    window.addEventListener("error", onError);
    term.onKey(() => term.dispose());

    term.textarea!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "PageUp", code: "PageUp", shiftKey: true }),
    );

    window.removeEventListener("error", onError);
    expect(term.disposed).toBe(true);
    expect(errors).toEqual([]);
  });

  test("a disposed terminal refuses an addon", () => {
    const addon = { activate: vi.fn(), dispose: vi.fn() };
    term.dispose();

    expect(() => term.loadAddon(addon)).toThrow("Terminal has been disposed");
    expect(addon.activate).not.toHaveBeenCalled();
  });

  test("an addon that disposes the terminal while it activates is disposed, too", () => {
    const addon = { activate: vi.fn(() => term.dispose()), dispose: vi.fn() };
    term.open(host);

    term.loadAddon(addon);

    expect(addon.dispose).toHaveBeenCalledOnce();
  });

  test("the old canvas of a disposed terminal ignores events", () => {
    term.open(host);
    const canvas = term.renderer!.getCanvas();
    term.dispose();
    const errors: unknown[] = [];
    const onError = (event: ErrorEvent) => errors.push(event.error);
    window.addEventListener("error", onError);

    for (const type of ["mousedown", "mousemove", "dblclick", "mouseenter", "mouseleave"]) {
      canvas.dispatchEvent(new MouseEvent(type, { button: 0, bubbles: true }));
    }

    window.removeEventListener("error", onError);
    expect(errors).toEqual([]);
  });
});
