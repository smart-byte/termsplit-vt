/**
 * The view over the buffer: scrolling, the sub-row strip of `pixelScroll`, the scrollbar, and which
 * buffer row lies under the pointer. The test font has cells of 9 x 16 pixels.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Terminal } from "./terminal";
import { SearchAddon } from "./addons/search-addon";
import { createIsolatedTerminal } from "./test-helpers";
import { FrameStateSource } from "./sources/frame-source";
import type { FrameRow, FrameUpdate } from "./types/frame";
import type { ITerminalCommonOptions } from "./interfaces";

const CELL = { width: 9, height: 16 };

const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));

/** Places the canvas in the page as a browser would, moved by the sub-row offset. */
function layOutCanvas(term: Terminal): void {
  const canvas = term.renderer!.getCanvas();
  canvas.getBoundingClientRect = () => {
    const width = Number.parseFloat(canvas.style.width);
    const height = Number.parseFloat(canvas.style.height);
    return new DOMRect(0, term.renderer!.pixelScrollOffset, width, height);
  };
}

/** `offsetY` counts from the canvas, `clientY` from the terminal root. */
function mouse(term: Terminal, type: string, x: number, y: number, init: MouseEventInit = {}) {
  const event = new MouseEvent(type, { clientX: x, clientY: y, bubbles: true, ...init });
  Object.defineProperties(event, {
    offsetX: { value: x },
    offsetY: { value: y - term.renderer!.pixelScrollOffset },
  });
  return event;
}

function frameRow(text: string): FrameRow {
  return {
    wrapped: false,
    cells: [...text].map((char) => ({
      codepoint: char.codePointAt(0)!,
      fg: "Default",
      bg: "Default",
      flags: 0,
      width: 1,
      hyperlink_id: 0,
      grapheme_idx: 0,
    })),
  };
}

function fullFrame(sequence: number, rows: string[], extra: Partial<FrameUpdate> = {}) {
  return {
    sequence,
    payload: { Full: rows.map(frameRow) },
    hyperlinks: [],
    cursor: { x: 0, y: 0, visible: true, blinking: false, shape: "Block" },
    modes: 0,
    ...extra,
  } as FrameUpdate;
}

describe("viewport", () => {
  let host: HTMLElement;
  let term: Terminal;

  async function open(options: ITerminalCommonOptions & { state?: FrameStateSource }) {
    term = await createIsolatedTerminal({ smoothScrollDuration: 0, autoFocus: false, ...options });
    term.open(host);
    layOutCanvas(term);
    return term;
  }

  beforeEach(() => {
    host = document.body.appendChild(document.createElement("div"));
  });

  afterEach(() => {
    term.dispose();
    host.remove();
  });

  /** Scrolls up by a quarter of a row and paints. */
  async function showQuarterRow(shiftKey = false): Promise<void> {
    // A second event of the same gesture: a lone one would end as a whole wheel click.
    for (const deltaY of [-CELL.height / 4, 0]) {
      const event = new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true });
      // The test DOM's wheel events have no modifier keys.
      Object.defineProperty(event, "shiftKey", { value: shiftKey });
      term.element!.dispatchEvent(event);
    }
    await nextFrame();
    expect(term.viewportY).toBe(0.25);
    expect(term.renderer!.pixelScrollOffset).toBe(-0.75 * CELL.height);
  }

  describe("scrolling before the output was painted", () => {
    const topRow = () =>
      term.buffer.active.getLine(term.buffer.active.viewportY)!.translateToString(true);

    test("scrollToLine keeps the row it was asked for", async () => {
      await open({ cols: 8, rows: 2 });
      term.write("a\r\nb\r\nc\r\nd\r\ne");
      term.scrollToLine(2);
      expect(term.viewportY).toBe(1);
      await nextFrame();
      expect(term.viewportY).toBe(1);
      expect(topRow()).toBe("c");
    });

    test("scrollLines and the wheel move by what they were asked for", async () => {
      await open({ cols: 8, rows: 2 });
      term.write("a\r\nb\r\nc\r\nd\r\ne");
      term.scrollLines(-1);
      await nextFrame();
      expect(term.viewportY).toBe(1);

      term.write("\r\nf\r\ng");
      term.element!.dispatchEvent(
        new WheelEvent("wheel", { deltaY: -3 * CELL.height, bubbles: true, cancelable: true }),
      );
      await nextFrame();
      expect(term.viewportY).toBe(3);
    });

    test("a search result stays in view", async () => {
      await open({ cols: 8, rows: 2 });
      term.write("a\r\nb\r\nc\r\nd\r\ne\r\nf\r\ng\r\nh");
      term.search.findNext("c");
      await nextFrame();
      const { viewportY } = term.buffer.active;
      expect([viewportY, viewportY + 1]).toContain(2);
    });

    test("search highlights stay on their text when old rows are dropped", async () => {
      await open({ cols: 8, rows: 2, scrollback: 16 });
      term.write(Array.from({ length: 600 }, (_, i) => `row ${i}`).join("\r\n"));
      expect(term.search.findNext("row 598")).toBe(true);
      const before = term.getScrollbackLength();
      term.write("\r\nx".repeat(3));
      expect(term.getScrollbackLength()).toBe(before);

      const [match] = term.search["currentMatches"];
      expect(term.buffer.active.getLine(match.startRow)!.translateToString(true)).toBe("row 598");
    });

    test("search highlights follow output that a listener writes or searches again", async () => {
      await open({ cols: 8, rows: 2, scrollback: 16 });
      term.write(Array.from({ length: 600 }, (_, i) => `row ${i}`).join("\r\n"));
      const found = () => {
        const [match] = term.search["currentMatches"];
        return term.buffer.active.getLine(match.startRow)!.translateToString(true);
      };
      const answers = [
        () => term.write("\r\nx"),
        () => expect(term.search.findNext("row 598")).toBe(true),
      ];
      for (const answer of answers) {
        expect(term.search.findNext("row 598")).toBe(true);
        const listener = term.onData(() => {
          listener.dispose();
          answer();
        });
        term.write("\r\nx\x1b[5n");
        expect(found()).toBe("row 598");
      }
    });

    test("output goes on after the host disposed the search addon", async () => {
      await open({ cols: 8, rows: 2, disableDefaultAddons: ["search"] });
      const addon = new SearchAddon();
      term.loadAddon(addon);
      addon.dispose();
      term.write("x");
      expect(term.buffer.active.getLine(0)!.translateToString(true)).toBe("x");
    });

    test("a scrolled view of a frame source scrolls from the rows it shows", async () => {
      const state = new FrameStateSource();
      await open({ cols: 1, rows: 1, state });
      const history = (sequence: number, scrollback_total: number) =>
        state.onFrame(
          fullFrame(sequence, ["x"], {
            scrollback_total,
            scrollback_origin: 0,
            scrollback_epoch: 1,
            scrollback_revision: 1,
          }),
        );
      history(1, 10);
      await nextFrame();
      term.scrollLines(-5);
      await nextFrame();
      history(2, 13);
      term.scrollLines(-1);
      await nextFrame();
      expect(term.viewportY).toBe(5 + 3 + 1);
    });
  });

  test("a resize keeps the text at the top of a view that is scrolled back", async () => {
    await open({ cols: 8, rows: 2, scrollback: 100 });
    term.write(Array.from({ length: 20 }, (_, i) => `row${i}abc`).join("\r\n"));
    const top = () => {
      const vt = term.wasmTerm!;
      const line = vt.getScrollbackLine(vt.getScrollbackLength() - term.getViewportY());
      return line!
        .map((cell) => String.fromCodePoint(cell.codepoint || 32))
        .join("")
        .trim();
    };
    term.scrollToLine(8);
    expect(top()).toBe("row8abc");
    term.resize(4, 2);
    expect(top()).toBe("row8");
    term.scrollLines(1);
    expect(top()).toBe("abc");
    term.resize(3, 4);
    expect(top()).toBe("8ab");
    term.resize(8, 2);
    expect(top()).toBe("row8abc");
    await nextFrame();
    expect(top()).toBe("row8abc");

    term.scrollToBottom();
    term.resize(4, 2);
    expect(term.getViewportY()).toBe(0);
  });

  describe("between rows", () => {
    test("a size whose extra row exceeds the canvas limits is applied", async () => {
      await open({ cols: 4, rows: 2, pixelScroll: true });
      term.write("a\r\nb\r\nc");
      await nextFrame();
      await showQuarterRow();
      const onResize = vi.fn();
      term.onResize(onResize);

      // 1024 rows of 16 pixels fill the 16384 pixels that a canvas may have.
      term.resize(4, 1024);
      await nextFrame();

      expect(onResize).toHaveBeenCalledWith({ cols: 4, rows: 1024 });
      expect(term.renderer!.gridSize).toEqual({ cols: 4, rows: 1024 });
      expect(term.renderer!.getCanvas().height).toBe(16384);
    });

    test("the pointer finds the row that is drawn under it", async () => {
      await open({ cols: 4, rows: 2, pixelScroll: true });
      term.write("a\r\nb\r\nc");
      await nextFrame();
      expect(term.pixelToBufferCell(mouse(term, "mousemove", 1, 2))).toEqual({
        col: 0,
        bufferRow: 1,
      });
      await showQuarterRow();

      const rowAt = (y: number) =>
        term.pixelToBufferCell(mouse(term, "mousemove", 1, y))?.bufferRow;
      expect([2, 10, 25].map(rowAt)).toEqual([0, 1, 2]);
    });

    test("a program is told the row that is drawn under the pointer", async () => {
      await open({ cols: 4, rows: 2, pixelScroll: true });
      term.write("a\r\nb\r\nc");
      await nextFrame();
      term.write("\x1b[?1003;1006h");
      // With Shift the wheel belongs to the terminal, not to the program.
      await showQuarterRow(true);
      const reports: string[] = [];
      term.onData((data) => reports.push(data));

      for (const y of [10, 25]) term.element!.dispatchEvent(mouse(term, "mousemove", 1, y));
      expect(reports).toEqual(["\x1b[<35;1;1M", "\x1b[<35;1;2M"]);
    });

    test("a selected row is highlighted when only a part of it shows", async () => {
      await open({ cols: 4, rows: 2, pixelScroll: true });
      term.write("hist\r\na\r\nb");
      await nextFrame();
      term.select(0, 0, 4);
      const { selectionManager } = term as unknown as {
        selectionManager: { getSelectionCoords(): unknown };
      };
      expect(selectionManager.getSelectionCoords()).toBeNull();
      await showQuarterRow();
      expect(selectionManager.getSelectionCoords()).toEqual({
        startCol: 0,
        startRow: -1,
        endCol: 3,
        endRow: -1,
        rectangular: false,
      });
    });

    test("selecting starts on the row that is drawn under the pointer", async () => {
      await open({ cols: 4, rows: 2, pixelScroll: true });
      term.write("aa\r\nbb\r\ncc");
      await nextFrame();
      await showQuarterRow();
      const canvas = term.renderer!.getCanvas();

      canvas.dispatchEvent(mouse(term, "mousedown", 1, 2, { button: 0 }));
      canvas.dispatchEvent(mouse(term, "mousemove", 10, 2, { buttons: 1 }));
      document.dispatchEvent(new MouseEvent("mouseup"));
      expect(term.getSelection()).toBe("aa");
    });
  });

  test("a scrollbar whose thumb fills the track does not move the view", async () => {
    await open({ cols: 4, rows: 2 });
    term.write("a\r\nb\r\nc");
    await nextFrame();
    const width = Number.parseFloat(term.renderer!.getCanvas().style.width);
    term.renderer!.getCanvas().getBoundingClientRect = () => new DOMRect(0, 0, width, 28);

    term.element!.dispatchEvent(mouse(term, "mousedown", width - 2, 10, { button: 0 }));
    expect(term.isScrollbarDragging()).toBe(true);
    for (const y of [10, 12, 8]) {
      term.element!.dispatchEvent(mouse(term, "mousemove", width - 1, y, { buttons: 1 }));
      expect(term.viewportY).toBe(0);
    }
  });

  test("Shift+PageUp and Shift+PageDown move a terminal of one row by a row", async () => {
    await open({ cols: 4, rows: 1 });
    term.write("a\r\nb");
    await nextFrame();
    const press = (key: string) =>
      term.textarea!.dispatchEvent(
        new KeyboardEvent("keydown", { key, code: key, shiftKey: true, cancelable: true }),
      );
    press("PageUp");
    expect(term.viewportY).toBe(1);
    press("PageDown");
    expect(term.viewportY).toBe(0);
  });

  test("onCursorMove fires for a move within the row", async () => {
    await open({ cols: 4, rows: 2 });
    await nextFrame();
    const moved = vi.fn();
    term.onCursorMove(moved);
    term.write("a");
    await nextFrame();
    expect(moved).toHaveBeenCalledOnce();
    term.write("\x1b[1m");
    await nextFrame();
    expect(moved).toHaveBeenCalledOnce();
  });

  test("cols and rows assigned before open() size the first grid", async () => {
    term = await createIsolatedTerminal({ autoFocus: false });
    term.options.cols = 100;
    term.options.rows = 30;
    expect([term.cols, term.rows]).toEqual([100, 30]);
    term.open(host);
    expect(term.state!.getDimensions()).toEqual({ cols: 100, rows: 30 });
  });

  test("the pointer reaches every row of a frame that is larger than the terminal", async () => {
    const state = new FrameStateSource();
    await open({ cols: 1, rows: 1, state });
    state.onFrame(fullFrame(1, ["AB", "CD"]));
    await nextFrame();
    expect(term.rows).toBe(1);

    expect(term.pixelToBufferCell(mouse(term, "mousemove", 10, 20))).toEqual({
      col: 1,
      bufferRow: 1,
    });
    const underline = vi.spyOn(term.renderer!, "setHoveredLinkRange");
    term.registerLinkProvider({
      provideLinks: (y, callback) =>
        callback(
          y === 1
            ? [
                {
                  text: "CD",
                  range: { start: { x: 0, y }, end: { x: 1, y } },
                  activationTarget: { kind: "host" },
                  activate() {},
                },
              ]
            : undefined,
        ),
    });
    term.element!.dispatchEvent(mouse(term, "mousemove", 10, 20));
    await vi.waitFor(() =>
      expect(underline).toHaveBeenLastCalledWith({ startX: 0, startY: 1, endX: 1, endY: 1 }),
    );

    term.renderer!.getCanvas().dispatchEvent(mouse(term, "mousedown", 1, 20, { button: 0 }));
    term.renderer!.getCanvas().dispatchEvent(mouse(term, "mousemove", 10, 20, { buttons: 1 }));
    document.dispatchEvent(new MouseEvent("mouseup"));
    expect(term.getSelection()).toBe("CD");
  });

  test("a link that output removed before its lookup ended is not hovered", async () => {
    await open({ cols: 4, rows: 1 });
    term.write("x");
    const hover = vi.fn();
    term.registerLinkProvider({
      provideLinks: (y, callback) =>
        callback([
          {
            text: "x",
            range: { start: { x: 0, y }, end: { x: 0, y } },
            activationTarget: { kind: "host" },
            activate() {},
            hover,
          },
        ]),
    });
    const addon = term["linkAddon"]!;
    const detector = addon["detector"]!;
    expect(await detector.getLinkAt(0, 0)).toBeDefined();
    addon["processMouseMove"](mouse(term, "mousemove", 1, 1));
    term.write("\ry");
    await nextFrame();
    expect(hover).not.toHaveBeenCalledWith(true);

    addon["processMouseMove"](mouse(term, "mousemove", 1, 1));
    await vi.waitFor(() => expect(hover).toHaveBeenLastCalledWith(true));
  });

  test("moving onto a link that output removed ends the hover of the one before", async () => {
    await open({ cols: 4, rows: 2 });
    term.write("x\r\ny");
    const hovered = new Set<number>();
    term.registerLinkProvider({
      provideLinks: (y, callback) =>
        callback([
          {
            text: "x",
            range: { start: { x: 0, y }, end: { x: 0, y } },
            activationTarget: { kind: "host" },
            activate() {},
            hover: (on) => void (on ? hovered.add(y) : hovered.delete(y)),
          },
        ]),
    });
    const addon = term["linkAddon"]!;
    const detector = addon["detector"]!;
    addon["processMouseMove"](mouse(term, "mousemove", 1, 1));
    await vi.waitFor(() => expect([...hovered]).toEqual([0]));

    await detector.getLinkAt(0, 1);
    addon["processMouseMove"](mouse(term, "mousemove", 1, CELL.height + 1));
    detector.invalidateRows(1, 1);
    await nextFrame();
    expect([...hovered]).toEqual([]);
  });

  test("replacing or clearing the selection repaints the rows it leaves", async () => {
    await open({ cols: 4, rows: 4 });
    term.write("ab\r\nxx\r\nxx\r\ncd");
    await nextFrame();
    const manager = (
      term as unknown as { selectionManager: import("./selection-manager").SelectionManager }
    ).selectionManager;
    const replacements = [
      () => term.select(0, 3, 2),
      () => term.selectLines(3, 3),
      () => term.renderer!.getCanvas().dispatchEvent(mouse(term, "dblclick", 1, 50)),
    ];
    for (const replace of replacements) {
      term.select(0, 0, 2);
      await nextFrame();
      expect([...manager.getDirtySelectionRows()]).toEqual([]);
      replace();
      expect([...manager.getDirtySelectionRows()]).toContain(0);
      await nextFrame();
    }

    const changed = vi.fn();
    term.onSelectionChange(changed);
    term.clearSelection();
    expect(changed).toHaveBeenCalledOnce();
    term.clearSelection();
    expect(changed).toHaveBeenCalledOnce();
  });

  test("the selection repaints and reports when its oldest rows are dropped", async () => {
    await open({ cols: 4, rows: 2, scrollback: 16 });
    term.write(Array.from({ length: 600 }, (_, i) => `${i}`).join("\r\n"));
    term.scrollToTop();
    await nextFrame();
    const kept = term.getScrollbackLength();
    term.selectLines(0, 1);
    const last = term.getSelection().split("\n")[1];
    await nextFrame();
    const changed = vi.fn();
    term.onSelectionChange(changed);
    term.write("\r\nx");
    expect(term.getScrollbackLength()).toBe(kept);
    expect(term.getSelection()).toBe(last);
    expect(changed).toHaveBeenCalledOnce();
  });

  test("a pointer above the first row that is left is on that row", async () => {
    await open({ cols: 4, rows: 2, pixelScroll: true });
    term.write("a\r\nb\r\nc");
    await nextFrame();
    await showQuarterRow();
    term.write("\x1b[?1049h");
    expect(term.pixelToBufferCell(mouse(term, "mousemove", 1, 1))?.bufferRow).toBe(0);
    const canvas = term.renderer!.getCanvas();
    canvas.dispatchEvent(mouse(term, "mousedown", 1, 1, { button: 0 }));
    canvas.dispatchEvent(mouse(term, "mousemove", 20, 1, { buttons: 1 }));
    document.dispatchEvent(new MouseEvent("mouseup"));
    expect(term.getSelectionPosition()?.start.y).toBe(0);
  });

  test("nothing is selected before the first frame", async () => {
    await open({ state: new FrameStateSource() });
    term.selectAll();
    expect(term.hasSelection()).toBe(false);
    term.selectLines(0, 0);
    expect(term.hasSelection()).toBe(false);
  });

  test("a move with a side button held is not one that button tracking takes", async () => {
    await open({ cols: 4, rows: 2 });
    term.write("\x1b[?1002h");
    expect(term.consumesMouseMove(new MouseEvent("mousemove", { buttons: 8 }))).toBe(false);
    expect(term.consumesMouseMove(new MouseEvent("mousemove", { buttons: 1 }))).toBe(true);
  });

  test("allowTransparency can change on the open terminal", async () => {
    await open({ cols: 4, rows: 1 });
    const context = (term.renderer as unknown as { ctx: CanvasRenderingContext2D }).ctx;
    const clear = vi.spyOn(context, "clearRect");
    term.write("\x1b[2J");
    await nextFrame();
    expect(clear).not.toHaveBeenCalled();

    term.options.allowTransparency = true;
    await nextFrame();
    expect(clear).toHaveBeenCalled();

    clear.mockClear();
    term.options.allowTransparency = false;
    await nextFrame();
    expect(clear).not.toHaveBeenCalled();
  });
});
