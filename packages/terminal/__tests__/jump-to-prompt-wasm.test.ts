import { afterEach, describe, expect, test } from "vitest";
import { createIsolatedTerminal } from "../lib/test-helpers";
import type { Terminal } from "../lib/terminal";

const flush = (term: Terminal, data: string) =>
  new Promise<void>((resolve) => term.write(data, resolve));

describe("Terminal.jumpToPrompt on the WASM backend", () => {
  let term: Terminal | undefined;

  afterEach(() => {
    term?.dispose();
    term = undefined;
  });

  test("finds an OSC 133 prompt that scrolled into the scrollback", async () => {
    term = await createIsolatedTerminal({ cols: 20, rows: 3, scrollback: 100 });
    term.open(document.createElement("div"));
    await flush(term, "\x1b]133;A\x07$ one\r\nx\r\n\x1b]133;A\x07$ two\r\ny\r\nz\r\nw\r\n");

    expect(term.jumpToPrompt(-1)).toBe(true);
  });

  test("jumpToPrompt(1) to a prompt on the screen returns false when the view is at the bottom", async () => {
    term = await createIsolatedTerminal({ cols: 20, rows: 3, scrollback: 100 });
    term.open(document.createElement("div"));
    await flush(term, "\x1b]133;A\x07$ one\r\nx\r\n\x1b]133;A\x07$ two");

    expect(term.getScrollbackLength()).toBe(0);
    expect(term.jumpToPrompt(1)).toBe(false);
    expect(term.getViewportY()).toBe(0);
  });
});
