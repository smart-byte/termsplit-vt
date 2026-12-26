import { describe, test, expect, vi } from "vitest";
import { SearchAddon } from "./search-addon";
import type { ITerminalApi } from "../interfaces";

function fakeApi(stateOverrides: Record<string, unknown> = {}): ITerminalApi {
  return {
    cols: 80,
    rows: 24,
    element: document.createElement("div"),
    textarea: document.createElement("textarea"),
    buffer: { active: { length: 0, getLine: () => undefined } } as never,
    state: {
      getDimensions: () => ({ cols: 80, rows: 24 }),
      getScrollbackLength: () => 0,
      isAlternateScreen: () => false,
      peekScrollbackLine: () => null,
      prefetchScrollback: () => Promise.resolve(),
      ...stateOverrides,
    } as never,
    decorations: {
      setSearchHighlights: vi.fn(),
      setHoveredHyperlinkId: vi.fn(),
      setHoveredLinkRange: vi.fn(),
    },
    onResize: () => ({ dispose() {} }),
    scrollToLine: vi.fn(),
    getScrollbackLength: () => 0,
    getViewportY: () => 0,
    pixelToBufferCell: () => null,
    consumesMouseMove: () => false,
  };
}

describe("SearchAddon", () => {
  test("exposes a TerminalSearch engine after activate()", () => {
    const addon = new SearchAddon();
    addon.activate(fakeApi());
    expect(addon.search).toBeDefined();
    expect(typeof addon.search.findNext).toBe("function");
  });

  test("dispose() before activate() does not throw", () => {
    expect(() => new SearchAddon().dispose()).not.toThrow();
  });

  test("rebases on origin advance and clears on epoch change", () => {
    let identity = { origin: 10, epoch: 2 };
    let frameListener: (() => void) | undefined;
    const dispose = vi.fn();
    const addon = new SearchAddon();
    addon.activate(
      fakeApi({
        getScrollbackIdentity: () => identity,
        onFrameApplied: (listener: () => void) => {
          frameListener = listener;
          return { dispose };
        },
      }),
    );
    const advance = vi.spyOn(addon.search, "advanceBufferOrigin");
    const clear = vi.spyOn(addon.search, "clearDecorations");

    identity = { origin: 13, epoch: 2 };
    frameListener?.();
    expect(advance).toHaveBeenCalledWith(3);

    identity = { origin: 0, epoch: 3 };
    frameListener?.();
    expect(clear).toHaveBeenCalledOnce();

    addon.dispose();
    expect(dispose).toHaveBeenCalledOnce();
  });
});
