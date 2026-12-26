import { describe, expect, test, vi } from "vitest";
import { LinkDetector } from "./link-detector";
import { OSC8LinkProvider } from "./providers/osc8-link-provider";
import type { ILink, ILinkProvider } from "./types";

// Row 0 = normal-screen history (scrollbackLength=1), row 1 = live screen. Both
// cells carry hyperlink_id 7 but map to DIFFERENT URIs by scope.
function makeFixture(opts: { alternate?: boolean } = {}) {
  const scrollbackLength = 1;
  const alternate = opts.alternate ?? false;
  const rows: Record<number, number> = { 0: 7, 1: 7 };
  const uriByRow: Record<number, string> = {
    0: alternate ? "https://alt-row0.example" : "https://history.example",
    1: "https://live.example",
  };

  const terminal = {
    buffer: {
      active: {
        getLine: (y: number) =>
          rows[y] === undefined
            ? undefined
            : { length: 1, getCell: (_x: number) => ({ getHyperlinkId: () => rows[y] }) },
      },
    },
    state: {
      getScrollbackLength: () => scrollbackLength,
      isAlternateScreen: () => alternate,
      getHyperlinkUri: (row: number, _col: number) => uriByRow[row] ?? null,
    },
  };

  const provider: ILinkProvider = {
    provideLinks(y, cb) {
      const uri = terminal.state.getHyperlinkUri(y, 0);
      if (!uri) return cb(undefined);
      cb([
        {
          text: uri,
          range: { start: { x: 0, y }, end: { x: 0, y } },
          activationTarget: { kind: "host" },
          activate() {},
        },
      ]);
    },
    dispose() {},
  };

  return { terminal, provider };
}

test("two links to the same address in one row are two links", async () => {
  const ids = [7, 7, 0, 7, 7, 7];
  const terminal = {
    buffer: {
      active: {
        length: 1,
        getLine: (y: number) =>
          y === 0
            ? { length: ids.length, getCell: (x: number) => ({ getHyperlinkId: () => ids[x] }) }
            : undefined,
      },
    },
    state: { getHyperlinkUri: () => "https://example.com" },
  };
  const detector = new LinkDetector(terminal as never);
  detector.registerProvider(new OSC8LinkProvider(terminal as never));
  for (const [col, start, end] of [
    [4, 3, 5],
    [1, 0, 1],
    [5, 3, 5],
  ]) {
    const range = (await detector.getLinkAt(col, 0))?.range;
    expect(range).toEqual({ start: { x: start, y: 0 }, end: { x: end, y: 0 } });
  }
});

describe("LinkDetector cache scoping", () => {
  test("scrollback id does not collide with live id of the same number", async () => {
    const { terminal, provider } = makeFixture();
    const detector = new LinkDetector(terminal as never);
    detector.registerProvider(provider);

    const history = await detector.getLinkAt(0, 0);
    const live = await detector.getLinkAt(0, 1);

    expect(history?.text).toBe("https://history.example");
    expect(live?.text).toBe("https://live.example");
  });

  test("alternate screen keys every row as live (no scrollback scope)", async () => {
    const { terminal, provider } = makeFixture({ alternate: true });
    const detector = new LinkDetector(terminal as never);
    detector.registerProvider(provider);

    // Row 0 on the alt screen is a live alt-buffer row, NOT scrollback offset 0.
    const altRow0 = await detector.getLinkAt(0, 0);
    expect(altRow0?.text).toBe("https://alt-row0.example");
  });

  test("the same live id on different rows resolves per row, not from the cache", async () => {
    // Producer frames merge the hyperlink id→URI table across frames, so the same id can
    // point at different targets over time. A globally-keyed live cache entry must not win
    // over the clicked row's own link.
    const { terminal, provider } = makeFixture({ alternate: true });
    const detector = new LinkDetector(terminal as never);
    detector.registerProvider(provider);

    expect((await detector.getLinkAt(0, 0))?.text).toBe("https://alt-row0.example");
    expect((await detector.getLinkAt(0, 1))?.text).toBe("https://live.example");
  });

  test("a refresh lookup on a live hyperlink row ignores another row's cached id", async () => {
    const { terminal, provider } = makeFixture({ alternate: true });
    const detector = new LinkDetector(terminal as never);
    detector.registerProvider(provider);

    await detector.getLinkAt(0, 0);
    const clicked = await detector.getLinkAt(0, 1, { refresh: true });
    expect(clicked?.text).toBe("https://live.example");
  });

  test("the same window-local id on different scrollback pages does not collide", async () => {
    const terminal = {
      buffer: {
        active: {
          getLine: (y: number) =>
            y === 0 || y === 200
              ? { length: 1, getCell: () => ({ getHyperlinkId: () => 7 }) }
              : undefined,
        },
      },
      state: {
        getScrollbackLength: () => 400,
        isAlternateScreen: () => false,
      },
    };
    const provider: ILinkProvider = {
      provideLinks(y, cb) {
        cb([
          {
            text: `https://page-${y}.example`,
            range: { start: { x: 0, y }, end: { x: 0, y } },
            activationTarget: { kind: "host" },
            activate() {},
          },
        ]);
      },
    };
    const detector = new LinkDetector(terminal);
    detector.registerProvider(provider);

    expect((await detector.getLinkAt(0, 0))?.text).toBe("https://page-0.example");
    expect((await detector.getLinkAt(0, 200))?.text).toBe("https://page-200.example");
  });

  test("invalidateRows drops a cached row so it re-scans", async () => {
    const { terminal, provider } = makeFixture();
    const detector = new LinkDetector(terminal as never);
    detector.registerProvider(provider);

    await detector.getLinkAt(0, 1);
    detector.invalidateRows(1, 1);
    const again = await detector.getLinkAt(0, 1);
    expect(again?.text).toBe("https://live.example");
  });
});

describe("LinkDetector spanning-link invalidation", () => {
  // A regex-style link (no hyperlink id) wrapped across rows 10–11.
  function makeSpanFixture() {
    const link = {
      text: "https://example.com/wrapped",
      range: { start: { x: 4, y: 10 }, end: { x: 2, y: 11 } },
      activationTarget: { kind: "host" },
      activate() {},
    } as unknown as ILink;
    const terminal = {
      buffer: {
        active: {
          getLine: (y: number) =>
            y === 10 || y === 11
              ? { length: 20, getCell: (_x: number) => ({ getHyperlinkId: () => 0 }) }
              : undefined,
        },
      },
    };
    const provider: ILinkProvider = {
      provideLinks(y, cb) {
        cb(y === 10 || y === 11 ? [link] : undefined);
      },
      dispose() {},
    };
    return { terminal, provider };
  }

  test("invalidating one row of a spanning link re-scans its other rows", async () => {
    const { terminal, provider } = makeSpanFixture();
    const detector = new LinkDetector(terminal as never);
    detector.registerProvider(provider);

    // Hover row 10 → link cached, row 10 marked scanned.
    expect((await detector.getLinkAt(4, 10))?.text).toBe("https://example.com/wrapped");
    // A frame dirties only row 11, the other half of the link.
    detector.invalidateRows(11, 11);
    // Row 10 must re-scan. Staying marked scanned with the cache entry gone would leave the
    // link dead until row 10 itself dirties.
    expect((await detector.getLinkAt(4, 10))?.text).toBe("https://example.com/wrapped");
  });
});

describe("LinkDetector asynchronous provider lifecycle", () => {
  function oneCellTerminal() {
    return {
      buffer: {
        active: {
          getLine: (y: number) =>
            y === 0 ? { length: 1, getCell: () => ({ getHyperlinkId: () => 0 }) } : undefined,
        },
      },
    };
  }

  const link = (text: string): ILink => ({
    text,
    range: { start: { x: 0, y: 0 }, end: { x: 0, y: 0 } },
    activationTarget: { kind: "host" },
    activate() {},
  });

  test("concurrent lookups await one in-flight row scan", async () => {
    let complete: ((links: ILink[] | undefined) => void) | undefined;
    const provideLinks = vi.fn((_y, callback) => {
      complete = callback;
    });
    const detector = new LinkDetector(oneCellTerminal());
    detector.registerProvider({ provideLinks });

    const first = detector.getLinkAt(0, 0);
    const second = detector.getLinkAt(0, 0);
    expect(provideLinks).toHaveBeenCalledTimes(1);

    complete?.([link("current")]);
    await expect(first).resolves.toMatchObject({ text: "current" });
    await expect(second).resolves.toMatchObject({ text: "current" });
    detector.dispose();
  });

  test("row invalidation aborts and rejects a stale provider completion", async () => {
    const callbacks: Array<(links: ILink[] | undefined) => void> = [];
    const signals: AbortSignal[] = [];
    const detector = new LinkDetector(oneCellTerminal());
    detector.registerProvider({
      provideLinks(_y, callback, signal) {
        callbacks.push(callback);
        signals.push(signal!);
      },
    });

    const staleLookup = detector.getLinkAt(0, 0);
    detector.invalidateRows(0, 0);
    expect(signals[0].aborted).toBe(true);
    const staleLink = { ...link("stale"), dispose: vi.fn() };
    callbacks[0]([staleLink]);
    await expect(staleLookup).resolves.toBeUndefined();
    expect(staleLink.dispose).toHaveBeenCalledOnce();

    const currentLookup = detector.getLinkAt(0, 0);
    callbacks[1]([link("current")]);
    await expect(currentLookup).resolves.toMatchObject({ text: "current" });
    detector.dispose();
  });

  test("a refresh lookup retries once when a frame invalidates the scan mid-flight", async () => {
    // A frame landing on the clicked row while the click's rescan is in
    // flight discards the scan result; without a retry the click opens
    // nothing and the user has to click again.
    let calls = 0;
    const detector = new LinkDetector(oneCellTerminal());
    detector.registerProvider({
      provideLinks(_y, callback) {
        calls += 1;
        if (calls === 1) {
          detector.invalidateRows(0, 0);
          callback([link("stale")]);
        } else {
          callback([link("fresh")]);
        }
      },
    });

    const clicked = await detector.getLinkAt(0, 0, { refresh: true });
    expect(clicked?.text).toBe("fresh");
    expect(calls).toBe(2);
    detector.dispose();
  });

  test("a non-refresh lookup does not retry an invalidated scan", async () => {
    let calls = 0;
    const detector = new LinkDetector(oneCellTerminal());
    detector.registerProvider({
      provideLinks(_y, callback) {
        calls += 1;
        detector.invalidateRows(0, 0);
        callback([link("stale")]);
      },
    });

    await expect(detector.getLinkAt(0, 0)).resolves.toBeUndefined();
    expect(calls).toBe(1);
    detector.dispose();
  });

  test("times out a provider and aborts its work signal", async () => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      const detector = new LinkDetector(oneCellTerminal(), { providerTimeoutMs: 25 });
      detector.registerProvider({
        provideLinks(_y, _callback, providerSignal) {
          signal = providerSignal;
        },
      });

      const lookup = detector.getLinkAt(0, 0);
      await vi.advanceTimersByTimeAsync(25);
      await expect(lookup).resolves.toBeUndefined();
      expect(signal?.aborted).toBe(true);
      detector.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  test("dispose aborts pending scans and ignores late callbacks", async () => {
    let callback: ((links: ILink[] | undefined) => void) | undefined;
    let signal: AbortSignal | undefined;
    const detector = new LinkDetector(oneCellTerminal());
    detector.registerProvider({
      provideLinks(_y, cb, providerSignal) {
        callback = cb;
        signal = providerSignal;
      },
    });

    const lookup = detector.getLinkAt(0, 0);
    detector.dispose();
    expect(signal?.aborted).toBe(true);
    callback?.([link("late")]);
    await expect(lookup).resolves.toBeUndefined();
    await expect(detector.getLinkAt(0, 0)).resolves.toBeUndefined();
  });

  test("disposes cached links exactly once during invalidation", async () => {
    const dispose = vi.fn();
    const cachedLink = { ...link("cached"), dispose };
    const detector = new LinkDetector(oneCellTerminal());
    detector.registerProvider({ provideLinks: (_y, callback) => callback([cachedLink]) });

    await expect(detector.getLinkAt(0, 0)).resolves.toBe(cachedLink);
    detector.invalidateCache();
    detector.dispose();

    expect(dispose).toHaveBeenCalledOnce();
  });

  test("ignores a duplicate callback without disposing its accepted link", async () => {
    const dispose = vi.fn();
    const acceptedLink = { ...link("accepted"), dispose };
    const detector = new LinkDetector(oneCellTerminal());
    detector.registerProvider({
      provideLinks(_y, callback) {
        callback([acceptedLink]);
        callback([acceptedLink]);
      },
    });

    await expect(detector.getLinkAt(0, 0)).resolves.toBe(acceptedLink);
    expect(dispose).not.toHaveBeenCalled();
    detector.dispose();
    expect(dispose).toHaveBeenCalledOnce();
  });
});
