import { afterEach, describe, test, expect, vi } from "vitest";
import { LinkAddon } from "./link-addon";
import type { ITerminalApi } from "../interfaces";
import { createIsolatedTerminal } from "../test-helpers";

function fakeApi(over: Partial<ITerminalApi> = {}): ITerminalApi {
  const el = document.createElement("div");
  return {
    cols: 80,
    rows: 24,
    element: el,
    textarea: document.createElement("textarea"),
    buffer: { active: { length: 0, getLine: () => undefined } } as never,
    state: { getScrollbackLength: () => 0, isAlternateScreen: () => false } as never,
    decorations: {
      setSearchHighlights: vi.fn(),
      setHoveredHyperlinkId: vi.fn(),
      setHoveredLinkRange: vi.fn(),
    },
    onResize: () => ({ dispose() {} }),
    onScroll: () => ({ dispose() {} }),
    scrollToLine: vi.fn(),
    getScrollbackLength: () => 0,
    getViewportY: () => 0,
    pixelToBufferCell: () => null,
    consumesMouseMove: () => false,
    ...over,
  };
}

describe("LinkAddon", () => {
  test("registers default providers and accepts external ones after activate()", () => {
    const addon = new LinkAddon();
    addon.activate(fakeApi());
    expect(() => addon.registerProvider({ provideLinks: (_y, cb) => cb(undefined) })).not.toThrow();
  });

  test("dispose() before activate() does not throw", () => {
    expect(() => new LinkAddon().dispose()).not.toThrow();
  });

  test("activate() registers mousemove/click/mouseleave listeners on element; dispose removes them", () => {
    const el = document.createElement("div");
    const add = vi.spyOn(el, "addEventListener");
    const remove = vi.spyOn(el, "removeEventListener");
    const addon = new LinkAddon();
    addon.activate(fakeApi({ element: el }));
    expect(add).toHaveBeenCalledWith("mousemove", expect.any(Function));
    expect(add).toHaveBeenCalledWith("click", expect.any(Function));
    expect(add).toHaveBeenCalledWith("mouseleave", expect.any(Function));
    addon.dispose();
    expect(remove).toHaveBeenCalledWith("mousemove", expect.any(Function));
  });
});

test("output over a hovered link ends its hover before it is disposed", async () => {
  const term = await createIsolatedTerminal({ cols: 10, rows: 2 });
  const container = document.createElement("div");
  document.body.append(container);
  term.open(container);
  const log: unknown[] = [];
  term.registerLinkProvider({
    provideLinks: (y, callback) =>
      callback([
        {
          text: "x",
          range: { start: { x: 0, y }, end: { x: 0, y } },
          activationTarget: { kind: "host" },
          activate: () => {},
          hover: (active: boolean) => log.push(active),
          dispose: () => log.push("disposed"),
        },
      ]),
  });
  term.write("x");
  const event = (type: string) => new MouseEvent(type, { clientX: 1, clientY: 1, bubbles: true });
  term.element!.dispatchEvent(event("mousemove"));
  await vi.waitFor(() => expect(log).toEqual([true]));
  const { style } = term.element!;
  expect(style.cursor).toBe("pointer");

  term.write("\rY");
  expect(log).toEqual([true, false, "disposed"]);
  expect(style.cursor).toBe("text");
  term.element!.dispatchEvent(event("mouseleave"));
  term.dispose();
  expect(log).toEqual([true, false, "disposed"]);
  container.remove();
});

// invalidateFromDirty translates a frame's viewport-relative dirty rows to the absolute
// buffer rows the detector keys on.
describe("LinkAddon.invalidateFromDirty", () => {
  function withStubDetector(opts: { alternate?: boolean } = {}) {
    const invalidateRows = vi.fn();
    const invalidateCache = vi.fn();
    const addon = new LinkAddon();
    addon.activate(
      fakeApi({
        state: {
          getScrollbackLength: () => 5,
          isAlternateScreen: () => opts.alternate ?? false,
        } as never,
      }),
    );
    // Replace the live detector with a spy; the addon's row mapping is what we test.
    (addon as unknown as { detector: unknown }).detector = { invalidateRows, invalidateCache };
    return { addon, invalidateRows, invalidateCache };
  }

  test("full redraw clears the whole cache", () => {
    const { addon, invalidateRows, invalidateCache } = withStubDetector();
    addon.invalidateFromDirty(true, []);
    expect(invalidateCache).toHaveBeenCalledTimes(1);
    expect(invalidateRows).not.toHaveBeenCalled();
  });

  test("partial frame maps viewport rows to absolute rows (scrollback + y)", () => {
    const { addon, invalidateRows, invalidateCache } = withStubDetector();
    addon.invalidateFromDirty(false, [0, 2]);
    expect(invalidateCache).not.toHaveBeenCalled();
    // scrollbackLength 5 => viewport row 0 -> abs 5, row 2 -> abs 7.
    expect(invalidateRows).toHaveBeenCalledWith(5, 5);
    expect(invalidateRows).toHaveBeenCalledWith(7, 7);
  });

  test("alt screen maps viewport rows directly (scrollback ignored)", () => {
    const { addon, invalidateRows } = withStubDetector({ alternate: true });
    addon.invalidateFromDirty(false, [0, 2]);
    // Alt buffer is 0-based: row 0 -> abs 0, row 2 -> abs 2 (NOT 5 and 7).
    expect(invalidateRows).toHaveBeenCalledWith(0, 0);
    expect(invalidateRows).toHaveBeenCalledWith(2, 2);
  });

  test("no-op when not activated (no detector)", () => {
    expect(() => new LinkAddon().invalidateFromDirty(false, [0])).not.toThrow();
  });

  test("uses precise frame invalidation when the source exposes frame metadata", () => {
    let applyFrame!: (event: { full: boolean; dirtyRows: number[] }) => void;
    const generalInvalidation = vi.fn();
    const invalidateRows = vi.fn();
    const addon = new LinkAddon();
    addon.activate(
      fakeApi({
        state: {
          getScrollbackLength: () => 5,
          isAlternateScreen: () => false,
          onFrameApplied: (listener: typeof applyFrame) => {
            applyFrame = listener;
            return { dispose() {} };
          },
          onRenderInvalidated: generalInvalidation,
        } as never,
      }),
    );
    (addon as unknown as { detector: unknown }).detector = {
      invalidateRows,
      invalidateCache: vi.fn(),
    };

    applyFrame({ full: false, dirtyRows: [2] });

    expect(invalidateRows).toHaveBeenCalledWith(7, 7);
    expect(generalInvalidation).not.toHaveBeenCalled();
  });

  test("falls back to a full cache clear for a general-only custom source", () => {
    let invalidate!: () => void;
    const invalidateCache = vi.fn();
    const addon = new LinkAddon();
    addon.activate(
      fakeApi({
        state: {
          getScrollbackLength: () => 0,
          isAlternateScreen: () => false,
          onRenderInvalidated: (listener: () => void) => {
            invalidate = listener;
            return { dispose() {} };
          },
        } as never,
      }),
    );
    (addon as unknown as { detector: unknown }).detector = {
      invalidateRows: vi.fn(),
      invalidateCache,
    };

    invalidate();

    expect(invalidateCache).toHaveBeenCalledOnce();
  });
});

// Link hover should not fight local terminal UI interactions, but app-managed
// TUI screens still render real visible rows that the detector can scan.
describe("LinkAddon hover suppression", () => {
  test("skips hover when a local scrollbar drag consumes the move", () => {
    const pixelToBufferCell = vi.fn(() => null);
    const addon = new LinkAddon();
    addon.activate(
      fakeApi({
        consumesMouseMove: () => true,
        isScrollbarDragging: () => true,
        pixelToBufferCell,
      }),
    );
    (addon as unknown as { onMouseMove(e: MouseEvent): void }).onMouseMove(
      new MouseEvent("mousemove"),
    );
    // Suppressed before reaching processMouseMove, which is what calls pixelToBufferCell.
    expect(pixelToBufferCell).not.toHaveBeenCalled();
  });

  test("skips unmodified normal-screen hover when mouse tracking consumes the move", () => {
    const pixelToBufferCell = vi.fn(() => null);
    const addon = new LinkAddon();
    addon.activate(
      fakeApi({
        consumesMouseMove: () => true,
        isScrollbarDragging: () => false,
        pixelToBufferCell,
      }),
    );
    (addon as unknown as { onMouseMove(e: MouseEvent): void }).onMouseMove(
      new MouseEvent("mousemove"),
    );
    expect(pixelToBufferCell).not.toHaveBeenCalled();
  });

  test("runs hover on alternate-screen TUI rows even when mouse tracking consumes the move", () => {
    const pixelToBufferCell = vi.fn(() => null);
    const addon = new LinkAddon();
    addon.activate(
      fakeApi({
        consumesMouseMove: () => true,
        isScrollbarDragging: () => false,
        pixelToBufferCell,
        state: { getScrollbackLength: () => 0, isAlternateScreen: () => true } as never,
      }),
    );
    (addon as unknown as { onMouseMove(e: MouseEvent): void }).onMouseMove(
      new MouseEvent("mousemove"),
    );
    expect(pixelToBufferCell).toHaveBeenCalledTimes(1);
  });

  test("runs hover on Cmd/Ctrl intent even when normal-screen mouse tracking consumes the move", () => {
    const pixelToBufferCell = vi.fn(() => null);
    const addon = new LinkAddon();
    addon.activate(
      fakeApi({
        consumesMouseMove: () => true,
        isScrollbarDragging: () => false,
        pixelToBufferCell,
      }),
    );
    (addon as unknown as { onMouseMove(e: MouseEvent): void }).onMouseMove(
      new MouseEvent("mousemove", { metaKey: true }),
    );
    expect(pixelToBufferCell).toHaveBeenCalledTimes(1);
  });

  test("runs hover when the terminal does not consume the move", () => {
    const pixelToBufferCell = vi.fn(() => null);
    const addon = new LinkAddon();
    addon.activate(fakeApi({ consumesMouseMove: () => false, pixelToBufferCell }));
    (addon as unknown as { onMouseMove(e: MouseEvent): void }).onMouseMove(
      new MouseEvent("mousemove"),
    );
    expect(pixelToBufferCell).toHaveBeenCalledTimes(1);
  });
});

// A clicked link activates; the activation modifier (Ctrl/Cmd) also preventDefaults.
describe("LinkAddon activation policy", () => {
  const addons = new Set<LinkAddon>();
  afterEach(() => {
    for (const addon of addons) addon.dispose();
    addons.clear();
  });

  function addonForLink(
    link: unknown,
    allowedSchemes?: readonly string[],
    onActivationBlocked?: (event: unknown) => void,
  ) {
    const addon = new LinkAddon(
      allowedSchemes || onActivationBlocked ? { allowedSchemes, onActivationBlocked } : undefined,
    );
    const api = fakeApi({ pixelToBufferCell: () => ({ col: 0, bufferRow: 0 }) });
    addon.activate(api);
    addons.add(addon);
    const getLinkAt = vi.fn(() => Promise.resolve(link));
    const isLinkCached = vi.fn(() => true);
    (addon as unknown as { detector: unknown }).detector = {
      getLinkAt,
      isLinkCached,
      dispose() {},
    };
    return {
      addon,
      isLinkCached,
      click: async (event: MouseEvent) => {
        api.element!.dispatchEvent(
          new MouseEvent("mousedown", {
            button: event.button,
            ctrlKey: event.ctrlKey,
            metaKey: event.metaKey,
          }),
        );
        api.element!.dispatchEvent(event);
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      },
      getLinkAt,
    };
  }
  const linkWith = (activate: () => void) => ({
    text: "x",
    range: { start: { x: 0, y: 0 }, end: { x: 0, y: 0 } },
    activationTarget: { kind: "host" as const },
    activate,
  });

  test("a link that output removed during its lookup is neither opened nor given a menu", async () => {
    const activate = vi.fn();
    const contextMenu = vi.fn(() => true);
    const { addon, click, isLinkCached } = addonForLink({ ...linkWith(activate), contextMenu });
    isLinkCached.mockReturnValue(false);
    await click(new MouseEvent("click"));
    expect(activate).not.toHaveBeenCalled();
    expect(await addon.openContextMenu(new MouseEvent("contextmenu"))).toBe(false);
    expect(contextMenu).not.toHaveBeenCalled();
  });

  test("right-click refreshes detection and opens a host menu without activating the link", async () => {
    const activate = vi.fn();
    const contextMenu = vi.fn(() => true);
    const { addon, getLinkAt } = addonForLink({ ...linkWith(activate), contextMenu });
    const event = new MouseEvent("contextmenu", { button: 2 });
    expect(await addon.openContextMenu(event)).toBe(true);
    expect(getLinkAt).toHaveBeenCalledWith(0, 0, { refresh: true });
    expect(contextMenu).toHaveBeenCalledWith(event, undefined);
    expect(activate).not.toHaveBeenCalled();
    addon.dispose();
  });

  test("right-click resolves the current allowlisted URI without requiring a modifier", async () => {
    const contextMenu = vi.fn(() => true);
    const { addon } = addonForLink(
      {
        ...linkWith(vi.fn()),
        text: "file:///old.md",
        contextMenu,
        activationTarget: { kind: "uri", resolve: () => "file:///current.md:8:3" },
      },
      ["https", "file"],
    );
    const event = new MouseEvent("contextmenu");
    expect(await addon.openContextMenu(event)).toBe(true);
    expect(contextMenu).toHaveBeenCalledWith(event, "file:///current.md:8:3");
    addon.dispose();
  });

  test("right-click cannot bypass the central URI scheme policy", async () => {
    const contextMenu = vi.fn(() => true);
    const blocked = vi.fn();
    expectConsoleWarning("[LinkAddon] blocked non-allowlisted URI scheme");
    const { addon } = addonForLink(
      {
        ...linkWith(vi.fn()),
        contextMenu,
        activationTarget: { kind: "uri", resolve: () => "javascript:alert(1)" },
      },
      undefined,
      blocked,
    );
    expect(await addon.openContextMenu(new MouseEvent("contextmenu"))).toBe(false);
    expect(contextMenu).not.toHaveBeenCalled();
    expect(blocked).toHaveBeenCalledWith({ provider: "custom", reason: "scheme-not-allowed" });
    addon.dispose();
  });

  test("returns false for normal pane targets and providers without menus", async () => {
    const missing = addonForLink(undefined).addon;
    expect(await missing.openContextMenu(new MouseEvent("contextmenu"))).toBe(false);
    missing.dispose();
    const ordinary = addonForLink(linkWith(vi.fn())).addon;
    expect(await ordinary.openContextMenu(new MouseEvent("contextmenu"))).toBe(false);
    ordinary.dispose();
  });

  test("does not show a stale menu after disposal or a newer click", async () => {
    for (const dispose of [true, false]) {
      const contextMenu = vi.fn(() => true);
      const link = { ...linkWith(vi.fn()), contextMenu };
      const { addon, getLinkAt } = addonForLink(link);
      let resolve!: (value: unknown) => void;
      getLinkAt.mockImplementationOnce(
        () =>
          new Promise((done) => {
            resolve = done;
          }),
      );
      const pending = addon.openContextMenu(new MouseEvent("contextmenu"));
      if (dispose) addon.dispose();
      else {
        getLinkAt.mockResolvedValueOnce(undefined);
        expect(await addon.openContextMenu(new MouseEvent("contextmenu"))).toBe(false);
      }
      resolve(link);
      expect(await pending).toBe(true);
      expect(contextMenu).not.toHaveBeenCalled();
      if (!dispose) addon.dispose();
    }
  });

  test("Ctrl/Cmd-click activates the link AND preventDefaults", async () => {
    const activate = vi.fn();
    const e = new MouseEvent("click", { ctrlKey: true, cancelable: true });
    const { click, getLinkAt } = addonForLink(linkWith(activate));
    await click(e);
    expect(activate).toHaveBeenCalledWith(e);
    expect(getLinkAt).toHaveBeenCalledWith(0, 0, { refresh: true });
    expect(e.defaultPrevented).toBe(true);
  });

  test("plain click can activate an explicit host action without preventDefault", async () => {
    const activate = vi.fn();
    const e = new MouseEvent("click", { cancelable: true });
    await addonForLink(linkWith(activate)).click(e);
    expect(activate).toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(false);
  });

  test("no link under the cursor → nothing happens, no throw", async () => {
    const e = new MouseEvent("click", { ctrlKey: true });
    await expect(addonForLink(undefined).click(e)).resolves.toBeUndefined();
  });

  test("blocks a custom URI target outside the central allowlist", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const activate = vi.fn();
    const link = {
      ...linkWith(activate),
      activationTarget: { kind: "uri" as const, resolve: () => "javascript:alert(1)" },
    };
    const e = new MouseEvent("click", { ctrlKey: true });

    await addonForLink(link).click(e);

    expect(activate).not.toHaveBeenCalled();
    expect(warning).toHaveBeenCalledOnce();
    warning.mockRestore();
  });

  test("fails closed when a custom provider omits its activation target", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const activate = vi.fn();
    const blocked = vi.fn();
    const link = {
      text: "legacy",
      range: { start: { x: 0, y: 0 }, end: { x: 0, y: 0 } },
      activate,
    };
    const e = new MouseEvent("click", { ctrlKey: true });

    await addonForLink(link, undefined, blocked).click(e);

    expect(activate).not.toHaveBeenCalled();
    expect(blocked).toHaveBeenCalledWith({
      provider: "custom",
      reason: "missing-activation-target",
    });
    expect(warning).toHaveBeenCalledOnce();
    warning.mockRestore();
  });

  test("reports a blocked activation under the provider that found the link", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const blocked = vi.fn();
    const link = {
      ...linkWith(vi.fn()),
      provider: "osc8" as const,
      activationTarget: { kind: "uri" as const, resolve: () => "javascript:alert(1)" },
    };

    await addonForLink(link, undefined, blocked).click(new MouseEvent("click", { ctrlKey: true }));

    expect(blocked).toHaveBeenCalledWith({ provider: "osc8", reason: "scheme-not-allowed" });
    warning.mockRestore();
  });

  test("passes the activation-time URI to a custom provider after host opt-in", async () => {
    let currentUri = "file:///old/path";
    const activate = vi.fn();
    const link = {
      ...linkWith(activate),
      activationTarget: { kind: "uri" as const, resolve: () => currentUri },
    };
    currentUri = "file:///current/path";
    const e = new MouseEvent("click", { metaKey: true });

    await addonForLink(link, ["https", "file"]).click(e);

    expect(activate).toHaveBeenCalledWith(e, "file:///current/path");
  });
});

describe("LinkAddon.onMouseLeave", () => {
  test("clears the hyperlink underline, the regex range, and the cursor", () => {
    const setHoveredHyperlinkId = vi.fn();
    const setHoveredLinkRange = vi.fn();
    const setCursorOverride = vi.fn();
    const el = document.createElement("div");
    const addon = new LinkAddon();
    addon.activate(
      fakeApi({
        element: el,
        decorations: { setSearchHighlights: vi.fn(), setHoveredHyperlinkId, setHoveredLinkRange },
        setCursorOverride,
      }),
    );
    const hovered = { hover: vi.fn() };
    (
      addon as unknown as { previousHyperlinkId: number; currentHovered: unknown }
    ).previousHyperlinkId = 7;
    (addon as unknown as { previousHyperlinkId: number; currentHovered: unknown }).currentHovered =
      hovered;
    el.style.cursor = "pointer";

    (addon as unknown as { onMouseLeave(): void }).onMouseLeave();

    expect(setHoveredHyperlinkId).toHaveBeenCalledWith(0);
    expect(setHoveredLinkRange).toHaveBeenCalledWith(null);
    expect(hovered.hover).toHaveBeenCalledWith(false);
    expect(setCursorOverride).toHaveBeenCalledWith(null);
  });

  test("dispose clears an active cursor override", () => {
    const setCursorOverride = vi.fn();
    const addon = new LinkAddon();
    addon.activate(fakeApi({ setCursorOverride }));

    addon.dispose();

    expect(setCursorOverride).toHaveBeenCalledWith(null);
  });
});

describe("LinkAddon cursor override", () => {
  test("sets pointer for a hovered link and releases override when hover leaves the link", async () => {
    const setCursorOverride = vi.fn();
    const link = {
      text: "x",
      range: { start: { x: 0, y: 0 }, end: { x: 0, y: 0 } },
      activate: vi.fn(),
    };
    const addon = new LinkAddon();
    addon.activate(
      fakeApi({
        pixelToBufferCell: () => ({ col: 0, bufferRow: 0 }),
        state: {
          getScrollbackLength: () => 0,
          isAlternateScreen: () => false,
          getLine: () => [{ hyperlink_id: 0 }],
          getDimensions: () => ({ cols: 80, rows: 24 }),
        } as never,
        setCursorOverride,
      }),
    );
    (addon as unknown as { detector: unknown }).detector = {
      isLinkCached: () => true,
      getLinkAt: vi.fn().mockResolvedValueOnce(link).mockResolvedValueOnce(undefined),
      dispose() {},
    };

    (addon as unknown as { processMouseMove(e: MouseEvent): void }).processMouseMove(
      new MouseEvent("mousemove"),
    );
    await Promise.resolve();
    expect(setCursorOverride).toHaveBeenLastCalledWith("pointer");

    (addon as unknown as { processMouseMove(e: MouseEvent): void }).processMouseMove(
      new MouseEvent("mousemove"),
    );
    await Promise.resolve();
    expect(setCursorOverride).toHaveBeenLastCalledWith(null);
  });

  test("ignores a stale async hover result after a newer move completes", async () => {
    const setCursorOverride = vi.fn();
    const resolutions: Array<(link: unknown) => void> = [];
    let nextCol = 0;
    const staleLink = {
      text: "stale",
      range: { start: { x: 0, y: 0 }, end: { x: 0, y: 0 } },
      activate: vi.fn(),
      hover: vi.fn(),
    };
    const currentLink = {
      text: "current",
      range: { start: { x: 1, y: 0 }, end: { x: 1, y: 0 } },
      activate: vi.fn(),
      hover: vi.fn(),
    };
    const addon = new LinkAddon();
    addon.activate(
      fakeApi({
        pixelToBufferCell: () => ({ col: nextCol++, bufferRow: 0 }),
        state: {
          getScrollbackLength: () => 0,
          isAlternateScreen: () => false,
          getLine: () => [{ hyperlink_id: 0 }, { hyperlink_id: 0 }],
          getDimensions: () => ({ cols: 80, rows: 24 }),
        } as never,
        setCursorOverride,
      }),
    );
    (addon as unknown as { detector: unknown }).detector = {
      isLinkCached: () => true,
      getLinkAt: () => new Promise((resolve) => resolutions.push(resolve)),
      dispose() {},
    };

    const process = addon as unknown as { processMouseMove(e: MouseEvent): void };
    process.processMouseMove(new MouseEvent("mousemove"));
    process.processMouseMove(new MouseEvent("mousemove"));
    resolutions[1](currentLink);
    await Promise.resolve();
    resolutions[0](staleLink);
    await Promise.resolve();

    expect(currentLink.hover).toHaveBeenCalledWith(true);
    expect(staleLink.hover).not.toHaveBeenCalled();
    expect(setCursorOverride).toHaveBeenLastCalledWith("pointer");
    expect((addon as unknown as { currentHovered: unknown }).currentHovered).toBe(currentLink);
  });
});

// The hover handler throttles to ~60fps and coalesces the trailing move; dispose
// must clear the pending timer so nothing fires after teardown.
describe("LinkAddon.onMouseMove throttle", () => {
  test("runs once immediately, coalesces a trailing move, and dispose clears the timer", () => {
    vi.useFakeTimers();
    try {
      const addon = new LinkAddon();
      addon.activate(fakeApi({ pixelToBufferCell: () => null }));
      const proc = vi.spyOn(
        addon as unknown as { processMouseMove(e: MouseEvent): void },
        "processMouseMove",
      );
      const move = () =>
        (addon as unknown as { onMouseMove(e: MouseEvent): void }).onMouseMove(
          new MouseEvent("mousemove"),
        );

      move();
      move();
      move();
      expect(proc).toHaveBeenCalledTimes(1); // leading edge only

      vi.advanceTimersByTime(16);
      expect(proc).toHaveBeenCalledTimes(2); // trailing (coalesced) move

      // A fresh move runs immediately and arms a new timer; dispose clears it.
      move();
      expect(proc).toHaveBeenCalledTimes(3);
      addon.dispose();
      vi.advanceTimersByTime(16);
      expect(proc).toHaveBeenCalledTimes(3); // no post-dispose fire
    } finally {
      vi.useRealTimers();
    }
  });
});

// The hovered-link underline is stored in viewport coords; scrolling moves
// content but not the mouse, so the addon re-derives the range from the link's
// absolute buffer range on every onScroll. Without this the underline stays
// frozen at a fixed screen position while content scrolls behind it.
describe("LinkAddon scroll re-anchoring", () => {
  test("re-derives the hovered link's viewport range against the new viewportY", () => {
    let scrollCb: (n: number) => void = () => {};
    let viewportY = 0;
    const setHoveredLinkRange = vi.fn();
    const addon = new LinkAddon();
    addon.activate(
      fakeApi({
        onScroll: (cb) => {
          scrollCb = cb as (n: number) => void;
          return { dispose() {} };
        },
        getViewportY: () => viewportY,
        state: {
          getScrollbackLength: () => 10,
          isAlternateScreen: () => false,
          getDimensions: () => ({ cols: 80, rows: 24 }),
        } as never,
        decorations: {
          setSearchHighlights: vi.fn(),
          setHoveredHyperlinkId: vi.fn(),
          setHoveredLinkRange,
        },
      }),
    );
    // Hovering an absolute-row-10 link (first live row) → viewport row 0 at rest.
    (addon as unknown as { currentHovered: unknown }).currentHovered = {
      text: "x",
      range: { start: { x: 0, y: 10 }, end: { x: 5, y: 10 } },
      activate: () => {},
    };

    // Scroll up 3 lines: that live row moves DOWN to viewport row 3.
    viewportY = 3;
    scrollCb(3);

    expect(setHoveredLinkRange).toHaveBeenLastCalledWith({
      startX: 0,
      startY: 3,
      endX: 5,
      endY: 3,
    });
  });
});

// reattach() must move the hover listeners to the new container so hover keeps
// working after the canvas moves, with no listener left on the old element.
describe("LinkAddon.reattach", () => {
  test("moves hover listeners to the new element; the old one stops firing", () => {
    const elA = document.createElement("div");
    const elB = document.createElement("div");
    const addon = new LinkAddon();
    addon.activate(fakeApi({ element: elA }));
    const proc = vi
      .spyOn(addon as unknown as { processMouseMove(e: MouseEvent): void }, "processMouseMove")
      .mockImplementation(() => {});

    addon.reattach(elB);

    elB.dispatchEvent(new MouseEvent("mousemove"));
    expect(proc).toHaveBeenCalledTimes(1);

    proc.mockClear();
    elA.dispatchEvent(new MouseEvent("mousemove"));
    expect(proc).not.toHaveBeenCalled();

    addon.dispose();
  });
});
