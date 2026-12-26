/**
 * Note: Most FitAddon tests require DOM APIs (document, window, getComputedStyle).
 * These tests focus on basic functionality that doesn't require DOM.
 */

import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { FitAddon } from "./fit";

class MockTerminal {
  public element?: HTMLElement;
  public cols = 80;
  public rows = 24;
  public renderer = {
    getMetrics: () => ({ width: 9, height: 16, baseline: 12 }),
  };

  public resize(cols: number, rows: number): void {
    this.cols = cols;
    this.rows = rows;
  }
}

describe("FitAddon", () => {
  let addon: FitAddon;
  let terminal: MockTerminal;

  beforeEach(() => {
    addon = new FitAddon();
    terminal = new MockTerminal();
  });

  afterEach(() => {
    addon.dispose();
  });

  test("activates successfully", () => {
    expect(() => addon.activate(terminal as any)).not.toThrow();
  });

  test("disposes successfully", () => {
    addon.activate(terminal as any);
    expect(() => addon.dispose()).not.toThrow();
  });

  test("can activate and dispose multiple times", () => {
    addon.activate(terminal as any);
    addon.dispose();
    addon.activate(terminal as any);
    addon.dispose();
  });

  test("proposeDimensions returns undefined without element", () => {
    addon.activate(terminal as any);
    const dims = addon.proposeDimensions();
    expect(dims).toBeUndefined();
  });

  test("proposeDimensions returns undefined without renderer", () => {
    (terminal as any).renderer = undefined;
    terminal.element = {} as HTMLElement;
    addon.activate(terminal as any);

    const dims = addon.proposeDimensions();
    expect(dims).toBeUndefined();
  });

  test("fit() does nothing without element", () => {
    addon.activate(terminal as any);
    const originalCols = terminal.cols;
    const originalRows = terminal.rows;

    addon.fit();

    expect(terminal.cols).toBe(originalCols);
    expect(terminal.rows).toBe(originalRows);
  });

  test("observeResize() does not throw without element", () => {
    addon.activate(terminal as any);
    expect(() => addon.observeResize()).not.toThrow();
  });

  test("full workflow: activate → fit → observeResize → dispose", () => {
    addon.activate(terminal as any);

    addon.fit();

    addon.observeResize();

    addon.dispose();
  });

  test("fit() after dispose does nothing", () => {
    addon.activate(terminal as any);
    addon.dispose();

    const originalCols = terminal.cols;
    const originalRows = terminal.rows;

    addon.fit();

    expect(terminal.cols).toBe(originalCols);
    expect(terminal.rows).toBe(originalRows);
  });

  test("fit() prevents feedback loops by tracking dimensions", () => {
    addon.activate(terminal as any);

    let resizeCallCount = 0;
    const originalResize = terminal.resize.bind(terminal);
    terminal.resize = (cols: number, rows: number) => {
      resizeCallCount++;
      originalResize(cols, rows);
    };

    addon.fit();
    expect(resizeCallCount).toBe(0);

    addon.fit();
    addon.fit();
    addon.fit();
    expect(resizeCallCount).toBe(0);
  });
});

describe("Dimension Calculation", () => {
  let addon: FitAddon;

  beforeEach(() => {
    addon = new FitAddon();
  });

  afterEach(() => {
    addon.dispose();
  });

  test("fit() calculates correct dimensions from container", () => {
    const mockElement = document.createElement("div");
    Object.defineProperty(mockElement, "clientWidth", { value: 900, configurable: true });
    Object.defineProperty(mockElement, "clientHeight", { value: 480, configurable: true });

    let resizedCols = 0;
    let resizedRows = 0;

    const mockTerminal = {
      cols: 80,
      rows: 24,
      element: mockElement,
      renderer: {
        // 9px wide chars, 16px tall
        getMetrics: () => ({ width: 9, height: 16, baseline: 12 }),
      },
      resize: (cols: number, rows: number) => {
        resizedCols = cols;
        resizedRows = rows;
        mockTerminal.cols = cols;
        mockTerminal.rows = rows;
      },
    };

    addon.activate(mockTerminal as any);
    addon.fit();

    // Expected: (900 - 16 scrollbar gutter) / 9 = 98 cols, 480 / 16 = 30 rows
    expect(resizedCols).toBe(98);
    expect(resizedRows).toBe(30);
  });

  test("fit() can follow rapid container size changes without waiting on a timer", () => {
    const mockElement = document.createElement("div");
    Object.defineProperty(mockElement, "clientWidth", { value: 900, configurable: true });
    Object.defineProperty(mockElement, "clientHeight", { value: 480, configurable: true });

    const resizeCalls: Array<{ cols: number; rows: number }> = [];
    const mockTerminal = {
      cols: 80,
      rows: 24,
      element: mockElement,
      renderer: {
        getMetrics: () => ({ width: 9, height: 16, baseline: 12 }),
      },
      resize: (cols: number, rows: number) => {
        resizeCalls.push({ cols, rows });
        mockTerminal.cols = cols;
        mockTerminal.rows = rows;
      },
    };

    addon.activate(mockTerminal as any);
    addon.fit();

    Object.defineProperty(mockElement, "clientWidth", { value: 990, configurable: true });
    addon.fit();

    expect(resizeCalls).toEqual([
      { cols: 98, rows: 30 },
      { cols: 108, rows: 30 },
    ]);
  });

  test("proposeDimensions returns correct values", () => {
    const mockElement = document.createElement("div");
    Object.defineProperty(mockElement, "clientWidth", { value: 720, configurable: true });
    Object.defineProperty(mockElement, "clientHeight", { value: 384, configurable: true });

    const mockTerminal = {
      cols: 80,
      rows: 24,
      element: mockElement,
      renderer: {
        getMetrics: () => ({ width: 8, height: 16, baseline: 12 }),
      },
      resize: () => {},
    };

    addon.activate(mockTerminal as any);
    const dims = addon.proposeDimensions();

    // Expected: (720 - 16 scrollbar gutter) / 8 = 88 cols, 384 / 16 = 24 rows
    expect(dims).toEqual({ cols: 88, rows: 24 });
  });

  test("proposeDimensions clamps extreme containers to the runtime cell budget", () => {
    const mockElement = document.createElement("div");
    Object.defineProperty(mockElement, "clientWidth", {
      value: Number.MAX_VALUE,
      configurable: true,
    });
    Object.defineProperty(mockElement, "clientHeight", {
      value: Number.MAX_VALUE,
      configurable: true,
    });
    const mockTerminal = {
      cols: 80,
      rows: 24,
      element: mockElement,
      renderer: {
        getMetrics: () => ({ width: 1, height: 1, baseline: 1 }),
      },
      resize: () => {},
    };

    addon.activate(mockTerminal as any);

    expect(addon.proposeDimensions()).toEqual({ cols: 4_096, rows: 256 });
  });
});
