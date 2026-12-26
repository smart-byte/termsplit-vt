/**
 * Test isolation pattern: uses createIsolatedTerminal() so each test gets its own WASM
 * instance.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Terminal } from "./terminal";
import { createIsolatedTerminal } from "./test-helpers";

function terminalRoot(container: HTMLElement): HTMLElement {
  return container.querySelector<HTMLElement>("[data-termsplit-terminal-root]")!;
}

function reconcileViewport(
  viewportY: number,
  previous: { length: number; origin: number; epoch: number },
  current: { length: number; origin: number; epoch: number },
): number {
  const terminal = Object.create(Terminal.prototype) as Terminal;
  Object.assign(terminal, {
    viewportY,
    targetViewportY: viewportY,
    lastScrollbackLength: previous.length,
    lastScrollbackIdentity: { origin: previous.origin, epoch: previous.epoch },
    _state: {
      getScrollbackLength: () => current.length,
      getScrollbackIdentity: () => ({ origin: current.origin, epoch: current.epoch }),
    },
    scrollEmitter: { fire: () => {} },
  });
  (
    terminal as unknown as { reconcileViewportForScrollback(): void }
  ).reconcileViewportForScrollback();
  return terminal.viewportY;
}

describe("stable scrollback viewport anchoring", () => {
  test("reanchors when a capped ring advances without changing length", () => {
    expect(
      reconcileViewport(
        50,
        { length: 100, origin: 1_000, epoch: 3 },
        { length: 100, origin: 1_001, epoch: 3 },
      ),
    ).toBe(51);
  });

  test("clamps a scrolled viewport when reflow replaces the history epoch", () => {
    expect(
      reconcileViewport(
        50,
        { length: 100, origin: 1_000, epoch: 3 },
        { length: 20, origin: 0, epoch: 4 },
      ),
    ).toBe(20);
  });

  test("keeps bottom-follow pinned across origin and epoch changes", () => {
    expect(
      reconcileViewport(
        0,
        { length: 100, origin: 1_000, epoch: 3 },
        { length: 10, origin: 0, epoch: 4 },
      ),
    ).toBe(0);
  });
});

describe("Terminal Scrolling", () => {
  let terminal: Terminal;
  let container: HTMLElement;

  beforeEach(async () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    terminal = await createIsolatedTerminal({ cols: 80, rows: 24 });
    terminal.open(container);
  });

  afterEach(() => {
    if (terminal) {
      terminal.dispose();
    }
    if (container && document.body.contains(container)) {
      document.body.removeChild(container);
    }
  });

  describe("Normal Screen Mode", () => {
    test("should scroll viewport on wheel event in normal mode", async () => {
      for (let i = 0; i < 50; i++) {
        terminal.write(`Line ${i}\r\n`);
      }

      const initialViewportY = terminal.viewportY;

      const wheelEvent = new WheelEvent("wheel", {
        deltaY: -100,
        bubbles: true,
        cancelable: true,
      });
      terminalRoot(container).dispatchEvent(wheelEvent);

      // Viewport should have scrolled up (viewportY increases away from 0)
      expect(terminal.viewportY).toBeGreaterThan(initialViewportY);
    });

    test("should scroll down on positive deltaY", async () => {
      for (let i = 0; i < 50; i++) {
        terminal.write(`Line ${i}\r\n`);
      }

      terminal.scrollLines(-10);
      const scrolledUpViewportY = terminal.viewportY;

      const wheelEvent = new WheelEvent("wheel", {
        deltaY: 100,
        bubbles: true,
        cancelable: true,
      });
      terminalRoot(container).dispatchEvent(wheelEvent);

      // Viewport should have scrolled down (viewportY decreases towards 0)
      expect(terminal.viewportY).toBeLessThan(scrolledUpViewportY);
    });

    const wheelAt = (timeStamp: number, deltaY: number): WheelEvent => {
      const event = new WheelEvent("wheel", {
        deltaY,
        deltaMode: WheelEvent.DOM_DELTA_PIXEL,
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(event, "timeStamp", { value: timeStamp });
      return event;
    };

    const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    // Paint once so the viewport's scrollback anchor is current before scrolling.
    const fillScrollback = async () => {
      for (let i = 0; i < 50; i++) {
        terminal.write(`Line ${i}\r\n`);
      }
      await nextFrame();
    };
    const cellHeight = () =>
      (
        terminal as unknown as { renderer: { getMetrics(): { height: number } } }
      ).renderer.getMetrics().height;

    test("should scroll three rows per isolated slow wheel click", async () => {
      await fillScrollback();
      terminal.options.smoothScrollDuration = 0;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        // macOS WebKit delivers a slow mouse-wheel click as a lone 4px delta;
        // VtEngine scrolls each discrete click three rows.
        terminalRoot(container).dispatchEvent(wheelAt(1000, -4));
        vi.advanceTimersByTime(50);
        terminalRoot(container).dispatchEvent(wheelAt(1500, -4));
        vi.advanceTimersByTime(50);

        expect(terminal.viewportY).toBe(6);
      } finally {
        vi.useRealTimers();
      }
    });

    test("should drop a pending click lift on an explicit scroll to the bottom", async () => {
      await fillScrollback();
      terminal.options.smoothScrollDuration = 0;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        terminalRoot(container).dispatchEvent(wheelAt(1000, -4));
        terminal.scrollToBottom();
        vi.advanceTimersByTime(50);

        expect(terminal.viewportY).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    test("should keep a touchpad stream pixel-proportional without a click lift", async () => {
      await fillScrollback();
      terminal.options.smoothScrollDuration = 0;

      for (let i = 0; i < 10; i++) {
        terminalRoot(container).dispatchEvent(wheelAt(1000 + i * 16, -1));
      }

      expect(terminal.viewportY).toBeCloseTo(10 / cellHeight());
    });

    test("should keep a touchpad stream's full distance while gliding", async () => {
      await fillScrollback();

      for (let i = 0; i < 10; i++) {
        terminalRoot(container).dispatchEvent(wheelAt(1000 + i * 16, -cellHeight() / 2));
      }
      await new Promise((resolve) => setTimeout(resolve, 300));

      expect(terminal.viewportY).toBe(5);
    });

    test("should glide a wheel click instead of jumping", async () => {
      await fillScrollback();

      terminalRoot(container).dispatchEvent(wheelAt(1000, -3 * cellHeight()));

      // The input turn applies only the first eased step of the three rows.
      expect(terminal.viewportY).toBeGreaterThan(0);
      expect(terminal.viewportY).toBeLessThan(2);
    });

    test("should translate the canvas by the sub-row offset between rows", async () => {
      await fillScrollback();
      terminal.options.smoothScrollDuration = 0;
      terminal.options.pixelScroll = true;

      terminalRoot(container).dispatchEvent(wheelAt(1000, -3.5 * cellHeight()));
      await nextFrame();

      expect(terminal.viewportY).toBe(3.5);
      const canvas = terminalRoot(container).querySelector("canvas")!;
      expect(canvas.style.transform).toBe(`translateY(${-0.5 * cellHeight()}px)`);
      expect(terminalRoot(container).style.overflow).toBe("hidden");
    });

    test("should settle between rows onto the nearest row once the wheel is quiet", async () => {
      await fillScrollback();
      terminal.options.smoothScrollDuration = 0;
      terminal.options.pixelScroll = true;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        terminalRoot(container).dispatchEvent(wheelAt(1000, -3.5 * cellHeight()));
        expect(terminal.viewportY).toBe(3.5);

        vi.advanceTimersByTime(200);

        expect(terminal.viewportY).toBe(4);
      } finally {
        vi.useRealTimers();
      }
    });

    test("should land on a whole row before a click", async () => {
      await fillScrollback();
      terminal.options.smoothScrollDuration = 0;
      terminal.options.pixelScroll = true;
      terminalRoot(container).dispatchEvent(wheelAt(1000, -3.5 * cellHeight()));

      terminalRoot(container).dispatchEvent(
        new MouseEvent("mousedown", { button: 0, clientX: 1, clientY: 1, bubbles: true }),
      );

      expect(terminal.viewportY).toBe(4);
    });

    test("should keep whole rows and click in place with pixel scrolling off", async () => {
      await fillScrollback();
      terminal.options.smoothScrollDuration = 0;

      terminalRoot(container).dispatchEvent(wheelAt(1000, -3.5 * cellHeight()));
      await nextFrame();
      terminalRoot(container).dispatchEvent(
        new MouseEvent("mousedown", { button: 0, clientX: 1, clientY: 1, bubbles: true }),
      );

      const canvas = terminalRoot(container).querySelector("canvas")!;
      expect(canvas.style.transform).toBe("");
      expect(terminal.viewportY).toBe(3.5);
    });

    test("should not send data to application in normal mode", async () => {
      const dataSent: string[] = [];
      terminal.onData((data) => dataSent.push(data));

      const wheelEvent = new WheelEvent("wheel", {
        deltaY: -100,
        bubbles: true,
        cancelable: true,
      });
      terminalRoot(container).dispatchEvent(wheelEvent);

      expect(dataSent).toEqual([]);
    });
  });

  describe("Alternate Screen Mode", () => {
    beforeEach(async () => {
      terminal.write("\x1B[?1049h");
    });

    test("should detect alternate screen mode", async () => {
      expect(terminal.wasmTerm?.isAlternateScreen()).toBe(true);
    });

    test("should send arrow up sequences on wheel up in alternate screen", async () => {
      const dataSent: string[] = [];
      terminal.onData((data) => dataSent.push(data));

      // Simulate wheel up (negative deltaY = -100, should send ~3 arrow ups)
      const wheelEvent = new WheelEvent("wheel", {
        deltaY: -100,
        bubbles: true,
        cancelable: true,
      });
      terminalRoot(container).dispatchEvent(wheelEvent);

      // Should send arrow up sequences (ESC[A)
      expect(dataSent.length).toBeGreaterThan(0);
      expect(dataSent.every((data) => data === "\x1B[A")).toBe(true);
      expect(dataSent.length).toBeCloseTo(3, 1);
    });

    test("should send arrow down sequences on wheel down in alternate screen", async () => {
      const dataSent: string[] = [];
      terminal.onData((data) => dataSent.push(data));

      const wheelEvent = new WheelEvent("wheel", {
        deltaY: 100,
        bubbles: true,
        cancelable: true,
      });
      terminalRoot(container).dispatchEvent(wheelEvent);

      // Should send arrow down sequences (ESC[B)
      expect(dataSent.length).toBeGreaterThan(0);
      expect(dataSent.every((data) => data === "\x1B[B")).toBe(true);
      expect(dataSent.length).toBeCloseTo(3, 1);
    });

    test("should not scroll viewport in alternate screen", async () => {
      const initialViewportY = terminal.viewportY;

      const wheelEvent = new WheelEvent("wheel", {
        deltaY: -100,
        bubbles: true,
        cancelable: true,
      });
      terminalRoot(container).dispatchEvent(wheelEvent);

      expect(terminal.viewportY).toBe(initialViewportY);
    });

    test("should cap arrow count at 5 per wheel event", async () => {
      const dataSent: string[] = [];
      terminal.onData((data) => dataSent.push(data));

      const wheelEvent = new WheelEvent("wheel", {
        deltaY: -1000,
        bubbles: true,
        cancelable: true,
      });
      terminalRoot(container).dispatchEvent(wheelEvent);

      // Should cap at 5 arrows
      expect(dataSent.length).toBeLessThanOrEqual(5);
    });
  });

  describe("Mode Transitions", () => {
    test("should switch behavior when entering alternate screen", async () => {
      for (let i = 0; i < 30; i++) {
        terminal.write(`Line ${i}\r\n`);
      }

      const wheelUpNormal = new WheelEvent("wheel", {
        deltaY: -100,
        bubbles: true,
        cancelable: true,
      });
      terminalRoot(container).dispatchEvent(wheelUpNormal);
      const normalModeViewportY = terminal.viewportY;

      expect(normalModeViewportY).toBeLessThan(terminal.rows);

      terminal.write("\x1B[?1049h");

      const dataSent: string[] = [];
      terminal.onData((data) => dataSent.push(data));

      const wheelUpAlt = new WheelEvent("wheel", {
        deltaY: -100,
        bubbles: true,
        cancelable: true,
      });
      terminalRoot(container).dispatchEvent(wheelUpAlt);

      // Should have sent arrow keys, not scrolled
      expect(dataSent.length).toBeGreaterThan(0);
      expect(dataSent[0]).toBe("\x1B[A");
    });

    test("should switch back to viewport scrolling when exiting alternate screen", async () => {
      terminal.write("\x1B[?1049h");
      expect(terminal.wasmTerm?.isAlternateScreen()).toBe(true);

      terminal.write("\x1B[?1049l");
      expect(terminal.wasmTerm?.isAlternateScreen()).toBe(false);

      for (let i = 0; i < 30; i++) {
        terminal.write(`Line ${i}\r\n`);
      }

      const dataSent: string[] = [];
      terminal.onData((data) => dataSent.push(data));

      const initialViewportY = terminal.viewportY;

      const wheelEvent = new WheelEvent("wheel", {
        deltaY: -100,
        bubbles: true,
        cancelable: true,
      });
      terminalRoot(container).dispatchEvent(wheelEvent);

      expect(dataSent.length).toBe(0);
      expect(terminal.viewportY).toBeGreaterThan(initialViewportY);
    });
  });

  describe("Custom Wheel Handler", () => {
    test("should respect custom wheel handler in both modes", async () => {
      let customHandlerCalled = false;
      terminal.attachCustomWheelEventHandler(() => {
        customHandlerCalled = true;
        return true;
      });

      const wheelEvent = new WheelEvent("wheel", {
        deltaY: -100,
        bubbles: true,
        cancelable: true,
      });
      terminalRoot(container).dispatchEvent(wheelEvent);

      expect(customHandlerCalled).toBe(true);
    });

    test("custom handler can delegate to default behavior", async () => {
      terminal.attachCustomWheelEventHandler(() => {
        return false;
      });

      terminal.write("\x1B[?1049h");

      const dataSent: string[] = [];
      terminal.onData((data) => dataSent.push(data));

      const wheelEvent = new WheelEvent("wheel", {
        deltaY: -100,
        bubbles: true,
        cancelable: true,
      });
      terminalRoot(container).dispatchEvent(wheelEvent);

      expect(dataSent.length).toBeGreaterThan(0);
      expect(dataSent[0]).toBe("\x1B[A");
    });
  });

  describe("Edge Cases", () => {
    test("should handle zero deltaY gracefully", async () => {
      const dataSent: string[] = [];
      terminal.onData((data) => dataSent.push(data));

      const wheelEvent = new WheelEvent("wheel", {
        deltaY: 0,
        bubbles: true,
        cancelable: true,
      });
      terminalRoot(container).dispatchEvent(wheelEvent);

      expect(dataSent.length).toBe(0);
    });

    test("should send one arrow per isolated slow wheel click in alternate screen", async () => {
      const dataSent: string[] = [];
      terminal.onData((data) => dataSent.push(data));

      terminal.write("\x1B[?1049h");

      // macOS WebKit delivers a slow mouse-wheel click as a lone 4px delta.
      for (const timeStamp of [1000, 1500]) {
        const wheelEvent = new WheelEvent("wheel", {
          deltaY: -4,
          deltaMode: WheelEvent.DOM_DELTA_PIXEL,
          bubbles: true,
          cancelable: true,
        });
        Object.defineProperty(wheelEvent, "timeStamp", { value: timeStamp });
        terminalRoot(container).dispatchEvent(wheelEvent);
      }

      expect(dataSent).toEqual(["\x1B[A", "\x1B[A"]);
    });

    test("should accumulate small touchpad deltas in alternate screen", async () => {
      const dataSent: string[] = [];
      terminal.onData((data) => dataSent.push(data));

      terminal.write("\x1B[?1049h");

      for (let i = 0; i < 4; i++) {
        terminalRoot(container).dispatchEvent(
          new WheelEvent("wheel", {
            deltaY: -10,
            deltaMode: WheelEvent.DOM_DELTA_PIXEL,
            bubbles: true,
            cancelable: true,
          }),
        );
      }

      expect(dataSent).toEqual(["\x1B[A"]);
    });

    test("should handle terminal not yet opened", async () => {
      const closedTerminal = await createIsolatedTerminal({ cols: 80, rows: 24 });

      expect(() => {
        const wheelEvent = new WheelEvent("wheel", {
          deltaY: -100,
          bubbles: true,
          cancelable: true,
        });
        // Can't dispatch without container, but we can test the internal state
        expect(closedTerminal.wasmTerm).toBeUndefined();
      }).not.toThrow();

      closedTerminal.dispose();
    });
  });
});

describe("scrollback option", () => {
  test("counts lines of history, not bytes", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const term = await createIsolatedTerminal({ cols: 80, rows: 24, scrollback: 10_000 });
    term.open(container);
    for (let i = 0; i < 3_000; i++) term.write(`Line ${i}\r\n`);

    expect(term.wasmTerm!.getScrollbackLength()).toBeGreaterThanOrEqual(3_000 - 24);
    term.dispose();
    container.remove();
  });
});

describe("Scrolling Methods", () => {
  let term: Terminal;
  let container: HTMLDivElement;

  beforeEach(async () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    term = await createIsolatedTerminal({ cols: 80, rows: 24, scrollback: 1000 });
    term.open(container);
  });

  afterEach(() => {
    term.dispose();
    document.body.removeChild(container);
    term = null!;
    container = null!;
  });

  test("scrollLines() should scroll viewport up", async () => {
    for (let i = 0; i < 50; i++) {
      term.write(`Line ${i}\r\n`);
    }

    term.scrollLines(-5);

    expect((term as any).viewportY).toBe(5);
  });

  test("scrollLines() should scroll viewport down", async () => {
    for (let i = 0; i < 50; i++) {
      term.write(`Line ${i}\r\n`);
    }
    term.scrollLines(-10);

    term.scrollLines(5);

    expect((term as any).viewportY).toBe(5);
  });

  test("scrollLines() should not scroll beyond bounds", async () => {
    for (let i = 0; i < 10; i++) {
      term.write(`Line ${i}\r\n`);
    }

    term.scrollLines(-1000);

    const scrollbackLength = term.wasmTerm!.getScrollbackLength();
    expect((term as any).viewportY).toBeLessThanOrEqual(scrollbackLength);
  });

  test("scrollLines() should not scroll below bottom", async () => {
    for (let i = 0; i < 50; i++) {
      term.write(`Line ${i}\r\n`);
    }
    term.scrollLines(-10);

    term.scrollLines(1000);

    expect((term as any).viewportY).toBe(0);
  });

  test("scrollPages() should scroll by page", async () => {
    for (let i = 0; i < 100; i++) {
      term.write(`Line ${i}\r\n`);
    }

    term.scrollPages(-2);

    expect((term as any).viewportY).toBe(2 * term.rows);
  });

  test("scrollToTop() should scroll to top of buffer", async () => {
    for (let i = 0; i < 50; i++) {
      term.write(`Line ${i}\r\n`);
    }

    term.scrollToTop();

    const scrollbackLength = term.wasmTerm!.getScrollbackLength();
    expect((term as any).viewportY).toBe(scrollbackLength);
  });

  test("scrollToBottom() should scroll to bottom", async () => {
    for (let i = 0; i < 50; i++) {
      term.write(`Line ${i}\r\n`);
    }
    term.scrollLines(-10);

    term.scrollToBottom();

    expect((term as any).viewportY).toBe(0);
  });

  test("scrollToLine() should put that buffer row at the top of the view", async () => {
    for (let i = 0; i < 50; i++) {
      term.write(`Line ${i}\r\n`);
    }

    term.scrollToLine(15);

    expect(term.buffer.active.viewportY).toBe(15);
    expect(term.buffer.active.getLine(15)?.translateToString(true)).toBe("Line 15");
  });

  test("scrollToLine() should clamp to valid range", async () => {
    for (let i = 0; i < 10; i++) {
      term.write(`Line ${i}\r\n`);
    }

    term.scrollToLine(1000);

    expect((term as any).viewportY).toBe(0);
  });

  test("scrollToLine() should clamp negative values to the top of the scrollback", async () => {
    for (let i = 0; i < 50; i++) {
      term.write(`Line ${i}\r\n`);
    }

    term.scrollToLine(-5);

    expect((term as any).viewportY).toBe(term.wasmTerm!.getScrollbackLength());
  });
});

describe("Scroll Events", () => {
  let term: Terminal;
  let container: HTMLDivElement;

  beforeEach(async () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    term = await createIsolatedTerminal({ cols: 80, rows: 24, scrollback: 1000 });
    term.open(container);
  });

  afterEach(() => {
    term.dispose();
    document.body.removeChild(container!);
    term = null!;
    container = null!;
  });

  test("onScroll should fire when scrolling", async () => {
    let scrollPosition = -1;
    let fireCount = 0;

    term.onScroll((position) => {
      scrollPosition = position;
      fireCount++;
    });

    for (let i = 0; i < 50; i++) {
      term.write(`Line ${i}\r\n`);
    }

    term.scrollLines(-5);

    expect(fireCount).toBe(1);
    expect(scrollPosition).toBe(5);
  });

  test("onScroll should not fire if position unchanged", async () => {
    let fireCount = 0;

    term.onScroll(() => {
      fireCount++;
    });

    term.scrollToBottom();

    expect(fireCount).toBe(0);
  });

  test("onScroll should fire multiple times for multiple scrolls", async () => {
    const positions: number[] = [];

    term.onScroll((position) => {
      positions.push(position);
    });

    for (let i = 0; i < 100; i++) {
      term.write(`Line ${i}\r\n`);
    }

    term.scrollLines(-5);
    term.scrollLines(-3);
    term.scrollLines(2);

    expect(positions.length).toBe(3);
    expect(positions[0]).toBe(5);
    expect(positions[1]).toBe(8);
    expect(positions[2]).toBe(6);
  });

  // onRender uses dirty tracking. Firing it every frame causes performance issues.

  test("onCursorMove should fire when cursor moves", async () => {
    let moveCount = 0;

    term.onCursorMove(() => {
      moveCount++;
    });

    term.write("Line 1\r\n");
    term.write("Line 2\r\n");

    // Wait for the coalesced paint to detect cursor movement.
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(moveCount).toBeGreaterThan(0);
  });
});

describe("Custom Wheel Event Handler", () => {
  let term: Terminal;
  let container: HTMLDivElement;

  beforeEach(async () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    term = await createIsolatedTerminal({ cols: 80, rows: 24, scrollback: 1000 });
    term.open(container);
  });

  afterEach(() => {
    term!.dispose();
    document.body.removeChild(container!);
    term = null!;
    container = null!;
  });

  test("attachCustomWheelEventHandler() should set handler", async () => {
    const handler = () => true;
    term.attachCustomWheelEventHandler(handler);

    expect((term as any).customWheelEventHandler).toBe(handler);
  });

  test("attachCustomWheelEventHandler() should allow clearing handler", async () => {
    const handler = () => true;
    term.attachCustomWheelEventHandler(handler);
    term.attachCustomWheelEventHandler(undefined);

    expect((term as any).customWheelEventHandler).toBeUndefined();
  });

  test("custom wheel handler should block default scrolling when returning true", async () => {
    let handlerCalled = false;

    term.attachCustomWheelEventHandler(() => {
      handlerCalled = true;
      return true;
    });

    for (let i = 0; i < 50; i++) {
      term.write(`Line ${i}\r\n`);
    }

    const wheelEvent = new WheelEvent("wheel", { deltaY: 100 });
    terminalRoot(container).dispatchEvent(wheelEvent);

    expect(handlerCalled).toBe(true);
    expect((term as any).viewportY).toBe(0);
  });

  test("custom wheel handler should allow default scrolling when returning false", async () => {
    let handlerCalled = false;

    term.attachCustomWheelEventHandler(() => {
      handlerCalled = true;
      return false;
    });

    for (let i = 0; i < 50; i++) {
      term.write(`Line ${i}\r\n`);
    }

    const wheelEvent = new WheelEvent("wheel", { deltaY: 100 });
    terminalRoot(container).dispatchEvent(wheelEvent);

    expect(handlerCalled).toBe(true);
  });

  test("wheel events should scroll terminal by default", async () => {
    for (let i = 0; i < 50; i++) {
      term.write(`Line ${i}\r\n`);
    }

    const wheelEvent = new WheelEvent("wheel", { deltaY: -100 });
    terminalRoot(container).dispatchEvent(wheelEvent);

    expect((term as any).viewportY).toBeGreaterThan(0);
  });
});
