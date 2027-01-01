/** The scrollback gets smaller while the program is quiet, and stays what it was. */

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Terminal } from "../lib/terminal";
import { createIsolatedTerminal } from "../lib/test-helpers";
import { VtTerminal } from "../lib/vt-engine";

const ROWS = 3_000;
let container: HTMLElement;
let term: Terminal;

const text = (row: number) => term.buffer.active.getLine(row)?.translateToString(true);

beforeEach(async () => {
  container = document.createElement("div");
  document.body.append(container);
  term = await createIsolatedTerminal({ cols: 20, rows: 4, scrollback: ROWS });
  term.open(container);
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  term.dispose();
  container.remove();
});

describe("compacting the scrollback", () => {
  test("waits for five seconds without new rows, then goes on until it is done", () => {
    const compact = vi.spyOn(VtTerminal.prototype, "compactScrollback");
    for (let row = 0; row < ROWS; row++) term.write(`\u6f22\u5b57 ${row}\r\n`);
    vi.advanceTimersByTime(4_000);
    term.write("\r\n");
    vi.advanceTimersByTime(4_000);
    expect(compact).not.toHaveBeenCalled();
    // A program that only changes its screen does not put it off.
    term.write("\r|");
    vi.advanceTimersByTime(1_100);
    expect(compact.mock.results.map(({ value }) => value)).toEqual([true, false]);
    vi.advanceTimersByTime(60_000);
    expect(compact).toHaveBeenCalledTimes(2);
    for (const row of [0, 1_000, ROWS - 10]) expect(text(row)).toBe(`\u6f22\u5b57 ${row}`);
  });

  test("happens again after a new size, which writes the rows anew", () => {
    const compact = vi.spyOn(VtTerminal.prototype, "compactScrollback");
    for (let row = 0; row < ROWS; row++) term.write(`\u6f22\u5b57 ${row}\r\n`);
    vi.advanceTimersByTime(10_000);
    compact.mockClear();
    term.resize(30, 4);
    vi.advanceTimersByTime(4_000);
    expect(compact).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2_000);
    expect(compact.mock.results.map(({ value }) => value)).toEqual([true, false]);
    // Wrapped rows join again: there are fewer, but the next output counts.
    term.resize(5, 4);
    term.write("\r\n");
    term.resize(30, 4);
    vi.advanceTimersByTime(10_000);
    compact.mockClear();
    term.write("\r\n".repeat(10));
    vi.advanceTimersByTime(6_000);
    expect(compact).toHaveBeenCalled();
  });

  test("happens after a new size on the alternate screen, too", () => {
    const compact = vi.spyOn(VtTerminal.prototype, "compactScrollback");
    for (let row = 0; row < ROWS; row++) term.write(`\u6f22\u5b57 ${row}\r\n`);
    vi.advanceTimersByTime(10_000);
    term.write("\x1b[?1049h");
    term.write("\r\n".repeat(2 * ROWS));
    for (const cols of [30, 20]) {
      compact.mockClear();
      term.resize(cols, 4);
      vi.advanceTimersByTime(6_000);
      expect(compact.mock.results.map(({ value }) => value)).toEqual([true, false]);
    }
    // Rows that the alternate screen scrolled do not hide the next ones of the scrollback.
    compact.mockClear();
    term.write("\x1b[?1049l");
    term.write("\r\n".repeat(10));
    vi.advanceTimersByTime(6_000);
    expect(compact).toHaveBeenCalled();
  });

  test("does not start where no rows are kept", async () => {
    const none = await createIsolatedTerminal({ cols: 20, rows: 4, scrollback: 0 });
    none.open(document.createElement("div"));
    term.write("\x1b[?1049h");
    const compact = vi.spyOn(VtTerminal.prototype, "compactScrollback");
    for (const each of [none, term]) {
      each.write("\r\n".repeat(10));
      each.resize(30, 4);
    }
    vi.advanceTimersByTime(6_000);
    expect(compact).not.toHaveBeenCalled();
    none.dispose();
  });

  test("ends quietly when the engine lost the terminal", () => {
    vi.spyOn(VtTerminal.prototype, "compactScrollback").mockImplementation(() => {
      throw new Error("terminal was lost");
    });
    const before = vi.getTimerCount();
    term.write("\r\n".repeat(10));
    vi.advanceTimersByTime(6_000);
    expect(vi.getTimerCount()).toBe(before);
  });

  test("the timer starts with the first row that scrolls off, and ends with the terminal", () => {
    term.write("x");
    const before = vi.getTimerCount();
    term.write("\r\n");
    expect(vi.getTimerCount()).toBe(before);
    term.write("\r\n".repeat(10));
    expect(vi.getTimerCount()).toBe(before + 1);
    term.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
});
