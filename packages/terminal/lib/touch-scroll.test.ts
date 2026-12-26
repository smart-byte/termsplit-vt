import { describe, expect, test, vi } from "vitest";
import { createIsolatedTerminal } from "./test-helpers";

function touchEvent(type: string, points: number[]): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  const touches = points.map((clientY) => ({ clientX: 0, clientY }));
  Object.defineProperty(event, "touches", { value: touches });
  return event;
}

describe("one-finger scrolling", () => {
  test("a finger dragged down scrolls the scrollback up", async () => {
    const term = await createIsolatedTerminal({ cols: 20, rows: 5, scrollback: 100 });
    const container = document.createElement("div");
    term.open(container);
    term.write(Array.from({ length: 60 }, (_, i) => `line ${i}`).join("\r\n"));
    const canvas = container.querySelector("canvas")!;
    expect(term.getViewportY()).toBe(0);

    canvas.dispatchEvent(touchEvent("touchstart", [200]));
    canvas.dispatchEvent(touchEvent("touchmove", [240]));

    await vi.waitFor(() => expect(term.getViewportY()).toBeGreaterThan(0));
    term.dispose();
  });

  test("a touch end that cannot be cancelled is left alone", async () => {
    const term = await createIsolatedTerminal({ cols: 20, rows: 5, scrollback: 100 });
    const container = document.createElement("div");
    term.open(container);
    const canvas = container.querySelector("canvas")!;

    const end = new Event("touchend", { bubbles: true, cancelable: false });
    const preventDefault = vi.spyOn(end, "preventDefault");
    canvas.dispatchEvent(end);

    expect(preventDefault).not.toHaveBeenCalled();
    term.dispose();
  });

  test("a tap focuses the terminal and a drag that scrolls does not", async () => {
    const term = await createIsolatedTerminal({ cols: 20, rows: 5, scrollback: 100 });
    const container = document.createElement("div");
    document.body.append(container);
    term.open(container);
    term.write(Array.from({ length: 60 }, (_, i) => `line ${i}`).join("\r\n"));
    const canvas = container.querySelector("canvas")!;
    const textarea = container.querySelector("textarea")!;

    canvas.dispatchEvent(touchEvent("touchstart", [200]));
    canvas.dispatchEvent(touchEvent("touchend", []));
    expect(document.activeElement).toBe(textarea);

    textarea.blur();
    canvas.dispatchEvent(touchEvent("touchstart", [200]));
    canvas.dispatchEvent(touchEvent("touchmove", [240]));
    canvas.dispatchEvent(touchEvent("touchend", []));
    expect(term.getViewportY()).toBeGreaterThan(0);
    expect(document.activeElement).not.toBe(textarea);

    term.dispose();
    container.remove();
  });

  test("the wheel event of a drag is at the finger", async () => {
    // happy-dom's WheelEvent has no position, so the test uses a MouseEvent with the wheel fields.
    class PositionedWheelEvent extends MouseEvent {
      static readonly DOM_DELTA_PIXEL = 0;
      readonly deltaY: number;
      readonly deltaMode: number;
      constructor(type: string, init: MouseEventInit & { deltaY?: number; deltaMode?: number }) {
        super(type, init);
        this.deltaY = init.deltaY ?? 0;
        this.deltaMode = init.deltaMode ?? 0;
      }
    }
    vi.stubGlobal("WheelEvent", PositionedWheelEvent);
    try {
      const term = await createIsolatedTerminal({ cols: 20, rows: 5, scrollback: 100 });
      const container = document.createElement("div");
      term.open(container);
      const seen: WheelEvent[] = [];
      term.attachCustomWheelEventHandler((event) => {
        seen.push(event);
        return true;
      });
      const canvas = container.querySelector("canvas")!;
      const touch = (type: string, clientY: number): Event => {
        const event = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(event, "touches", { value: [{ clientX: 42, clientY }] });
        return event;
      };

      canvas.dispatchEvent(touch("touchstart", 200));
      canvas.dispatchEvent(touch("touchmove", 240));

      expect(seen).toHaveLength(1);
      expect([seen[0]!.clientX, seen[0]!.clientY]).toEqual([42, 240]);
      term.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("two fingers do not scroll", async () => {
    const term = await createIsolatedTerminal({ cols: 20, rows: 5, scrollback: 100 });
    const container = document.createElement("div");
    term.open(container);
    term.write(Array.from({ length: 60 }, (_, i) => `line ${i}`).join("\r\n"));
    const canvas = container.querySelector("canvas")!;

    canvas.dispatchEvent(touchEvent("touchstart", [200, 210]));
    const moved = touchEvent("touchmove", [240, 250]);
    canvas.dispatchEvent(moved);

    expect(moved.defaultPrevented).toBe(false);
    expect(term.getViewportY()).toBe(0);
    term.dispose();
  });
});
