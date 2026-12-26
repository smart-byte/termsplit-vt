import { afterEach, describe, expect, test, vi } from "vitest";
import {
  SCREEN_READER_MAX_ANNOUNCED_ROWS,
  SCREEN_READER_SYNC_INTERVAL_MS,
  SCREEN_READER_TOO_MUCH_OUTPUT,
  ScreenReaderMirror,
} from "./screen-reader";
import { FrameStateSource } from "./sources/frame-source";
import { createIsolatedTerminal } from "./test-helpers";

function liveRegion(container: HTMLElement): HTMLElement {
  const live = container.querySelector<HTMLElement>('[aria-live="polite"]');
  if (!live) throw new Error("no live region");
  return live;
}

function listItems(container: HTMLElement): string[] {
  return [...container.querySelectorAll<HTMLElement>('[role="listitem"]')].map(
    (item) => item.textContent ?? "",
  );
}

describe("screenReaderMode", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("adds no nodes while off", async () => {
    const term = await createIsolatedTerminal({ cols: 20, rows: 3 });
    const container = document.createElement("div");
    term.open(container);
    term.write("hidden\r\n");

    expect(container.querySelector('[role="list"]')).toBeNull();
    expect(container.querySelector('[aria-live="polite"]')).toBeNull();
    term.dispose();
  });

  test("mirrors the visible rows and announces new text", async () => {
    const term = await createIsolatedTerminal({ cols: 20, rows: 3, screenReaderMode: true });
    const container = document.createElement("div");
    term.open(container);
    term.write("first\r\nsecond");

    await vi.waitFor(() => expect(listItems(container)).toEqual(["first", "second", ""]));
    expect(liveRegion(container).textContent).toBe("first\nsecond");
    term.dispose();
  });

  test("reads accents and joined emoji whole", async () => {
    const term = await createIsolatedTerminal({ cols: 20, rows: 2, screenReaderMode: true });
    const container = document.createElement("div");
    term.open(container);
    const text = "cafe\u0301 \u2764\ufe0f";
    term.write(text);

    await vi.waitFor(() => expect(listItems(container)).toEqual([text, ""]));
    expect(liveRegion(container).textContent).toBe(text);
    term.dispose();
  });

  test("announces a changed row with a bounded message when too many rows change", async () => {
    const rows = SCREEN_READER_MAX_ANNOUNCED_ROWS + 1;
    const term = await createIsolatedTerminal({ cols: 20, rows, screenReaderMode: true });
    const container = document.createElement("div");
    term.open(container);
    const text = Array.from({ length: rows }, (_, i) => `line ${i}`).join("\r\n");
    term.write(text);

    await vi.waitFor(() =>
      expect(liveRegion(container).textContent).toBe(SCREEN_READER_TOO_MUCH_OUTPUT),
    );
    term.dispose();
  });

  test("removes its nodes when switched off at runtime", async () => {
    const term = await createIsolatedTerminal({ cols: 20, rows: 2, screenReaderMode: true });
    const container = document.createElement("div");
    term.open(container);
    expect(container.querySelector('[role="list"]')).not.toBeNull();

    term.options.screenReaderMode = false;

    expect(container.querySelector('[role="list"]')).toBeNull();
    expect(container.querySelector('[aria-live="polite"]')).toBeNull();
    term.dispose();
  });

  test("adds the mirror when switched on at runtime", async () => {
    const term = await createIsolatedTerminal({ cols: 20, rows: 2 });
    const container = document.createElement("div");
    term.open(container);
    term.write("late");

    term.options.screenReaderMode = true;

    await vi.waitFor(() => expect(listItems(container)).toEqual(["late", ""]));
    term.dispose();
  });
});

describe("screenReaderMode announcements", () => {
  test.each([0, 1])("announces a repeated line with a history of %i rows", async (scrollback) => {
    const term = await createIsolatedTerminal({
      cols: 20,
      rows: 2,
      scrollback,
      screenReaderMode: true,
    });
    const container = document.createElement("div");
    term.open(container);
    term.write("A\r\nA" + "\r\nA".repeat(5000));
    await vi.waitFor(() => expect(listItems(container)).toEqual(["A", "A"]));
    liveRegion(container).textContent = "";

    term.write("\r\nA");

    await vi.waitFor(() => expect(liveRegion(container).textContent).toBe("A"));
    term.dispose();
  });

  test("mirrors every row of a frame that is larger than the terminal", async () => {
    const state = new FrameStateSource();
    const term = await createIsolatedTerminal({ cols: 1, rows: 1, state, screenReaderMode: true });
    const container = document.createElement("div");
    term.open(container);
    const row = (char: string) => ({
      wrapped: false,
      cells: [
        {
          codepoint: char.charCodeAt(0),
          fg: "Default" as const,
          bg: "Default" as const,
          flags: 0,
          width: 1,
          hyperlink_id: 0,
          grapheme_idx: 0,
        },
      ],
    });
    state.onFrame({
      sequence: 1,
      payload: { Full: [row("A"), row("B")] },
      hyperlinks: [],
      cursor: { x: 0, y: 0, visible: true, blinking: false, shape: "Block" },
      modes: 0,
    });

    await vi.waitFor(() => expect(listItems(container)).toEqual(["A", "B"]));
    term.dispose();
  });
});

describe("ScreenReaderMirror", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("reads the screen at most once per sync interval", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const parent = document.createElement("div");
    const readRows = vi.fn(() => ["row"]);
    const mirror = new ScreenReaderMirror(document, parent, readRows, () => 0);
    expect(readRows).toHaveBeenCalledTimes(1);

    for (let i = 0; i < 50; i++) mirror.requestSync();
    expect(readRows).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(SCREEN_READER_SYNC_INTERVAL_MS);
    expect(readRows).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);

    mirror.dispose();
    expect(parent.childElementCount).toBe(0);
  });

  test("dispose cancels a pending refresh", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const parent = document.createElement("div");
    const readRows = vi.fn(() => ["row"]);
    const mirror = new ScreenReaderMirror(document, parent, readRows, () => 0);
    mirror.requestSync();
    expect(vi.getTimerCount()).toBe(1);

    mirror.dispose();
    expect(vi.getTimerCount()).toBe(0);
    mirror.requestSync();
    expect(readRows).toHaveBeenCalledTimes(1);
  });
});

describe("ScreenReaderMirror announcements", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function scrollingMirror(lines: number) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const parent = document.createElement("div");
    let rows = Array.from({ length: lines }, (_, i) => `line ${i}`);
    let top = 0;
    const mirror = new ScreenReaderMirror(
      document,
      parent,
      () => rows,
      () => top,
    );
    const scrollBy = (count: number, added: string[]) => {
      rows = [...rows.slice(count), ...added];
      top += count;
      vi.advanceTimersByTime(SCREEN_READER_SYNC_INTERVAL_MS);
      mirror.requestSync();
      return liveRegion(parent).textContent;
    };
    return { mirror, scrollBy };
  }

  test("announces the one new line when a full screen scrolls by one row", () => {
    const { mirror, scrollBy } = scrollingMirror(22);
    expect(scrollBy(1, ["announce me"])).toBe("announce me");
    mirror.dispose();
  });

  test("announces every new line when a full screen scrolls by several rows", () => {
    const { mirror, scrollBy } = scrollingMirror(22);
    expect(scrollBy(3, ["new a", "", "new b"])).toBe("new a\nnew b");
    mirror.dispose();
  });

  test("announces a row whose text repeats the rows above it", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const parent = document.createElement("div");
    let rows = ["", "", ""];
    let top = 0;
    const mirror = new ScreenReaderMirror(
      document,
      parent,
      () => rows,
      () => top,
    );
    const show = (next: string[], nextTop: number) => {
      rows = next;
      top = nextTop;
      liveRegion(parent).textContent = "";
      vi.advanceTimersByTime(SCREEN_READER_SYNC_INTERVAL_MS);
      mirror.requestSync();
      return liveRegion(parent).textContent;
    };

    expect(show(["ok", "", ""], 0)).toBe("ok");
    expect(show(["ok", "ok", ""], 0)).toBe("ok");
    expect(show(["ok", "ok", ""], 1)).toBe("ok");
    mirror.dispose();
  });

  test("still reports too much output when every row is new", () => {
    const { mirror, scrollBy } = scrollingMirror(22);
    const replaced = Array.from({ length: 22 }, (_, i) => `other ${i}`);
    expect(scrollBy(22, replaced)).toBe(SCREEN_READER_TOO_MUCH_OUTPUT);
    mirror.dispose();
  });
});
