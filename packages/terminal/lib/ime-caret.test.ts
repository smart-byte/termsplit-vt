/**
 * The hidden textarea receives IME composition. Candidate windows open next to it, so it moves to
 * the caret while a composition runs and goes back to the corner when the composition ends. The text
 * is shown at the caret meanwhile: the program gets it only at the end.
 */

import { afterEach, describe, expect, test } from "vitest";
import type { Terminal } from "./terminal";
import { createIsolatedTerminal } from "./test-helpers";

/** The CompositionEvent of happy-dom has no `data`. */
function compose(term: Terminal, type: string, data: string): void {
  term.textarea!.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { data }));
}

describe("IME composition", () => {
  let term: Terminal | undefined;

  afterEach(() => {
    term?.dispose();
    term = undefined;
    document.body.innerHTML = "";
  });

  test("the textarea moves to the caret during a composition and returns after it", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    term = await createIsolatedTerminal({ cols: 80, rows: 24 });
    term.open(container);
    term.write("abc\r\nxy");

    const textarea = term.textarea!;
    const cell = term.renderer!.getMetrics();
    const cursor = term.state.getCursor();
    expect([cursor.x, cursor.y]).toEqual([2, 1]);

    compose(term, "compositionstart", "");
    expect(textarea.style.left).toBe(`${2 * cell.width}px`);
    expect(textarea.style.top).toBe(`${1 * cell.height}px`);

    compose(term, "compositionend", "");
    expect(textarea.style.left).toBe("0px");
    expect(textarea.style.top).toBe("0px");
  });

  test("the text of a composition is shown at the caret until it ends", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    term = await createIsolatedTerminal({
      cols: 80,
      rows: 24,
      fontFamily: "Menlo",
      theme: { background: "#102030" },
    });
    term.open(container);
    term.write("abc\r\nxy");
    const sent: string[] = [];
    term.onData((data) => sent.push(data));
    const cell = term.renderer!.getMetrics();
    const shown = () => [
      ...container.querySelectorAll<HTMLElement>("[data-termsplit-composition]"),
    ];

    compose(term, "compositionstart", "");
    compose(term, "compositionupdate", "\u306b");
    compose(term, "compositionupdate", "\u306b\u307b");
    expect(shown().map((view) => view.textContent)).toEqual(["\u306b\u307b"]);
    const { style } = shown()[0];
    expect([style.left, style.top]).toEqual([`${2 * cell.width}px`, `${cell.height}px`]);
    expect(style.fontFamily).toBe("Menlo");
    expect(style.backgroundColor).toBe("#102030");

    // Output that moves the cursor takes the text along with the next change.
    term.write("z");
    compose(term, "compositionupdate", "\u65e5\u672c");
    expect(shown()[0].style.left).toBe(`${3 * cell.width}px`);
    expect(sent).toEqual([]);

    compose(term, "compositionend", "\u65e5\u672c");
    expect(shown()).toEqual([]);
    expect(sent).toEqual(["\u65e5\u672c"]);
  });

  test("a terminal without input shows no composition", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    term = await createIsolatedTerminal({ cols: 80, rows: 24, disableStdin: true });
    term.open(container);

    compose(term, "compositionstart", "");
    compose(term, "compositionupdate", "a");
    expect(container.querySelector("[data-termsplit-composition]")).toBeNull();
  });

  test("a scaled grid shows the composition at its displayed caret", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    term = await createIsolatedTerminal({ cols: 20, rows: 4 });
    term.open(container);
    const cell = term.renderer!.getMetrics();
    const canvas = term.renderer!.getCanvas();
    const width = Number.parseFloat(canvas.style.width);
    Object.defineProperty(term.element!, "clientWidth", { value: width / 2 });
    Object.defineProperty(term.element!, "clientHeight", { value: 2 * cell.height + 10 });
    term.setSizeAuthority("remote");
    expect(canvas.style.transform).toBe("translate(0px, 5px) scale(0.5)");
    term.write("\x1b[3;9H");

    compose(term, "compositionstart", "");
    compose(term, "compositionupdate", "\u306b");

    const caret = [`${4 * cell.width}px`, `${5 + cell.height}px`];
    const view = container.querySelector<HTMLElement>("[data-termsplit-composition]")!;
    expect([term.textarea!.style.left, term.textarea!.style.top]).toEqual(caret);
    expect([view.style.left, view.style.top]).toEqual(caret);
    expect(view.style.fontSize).toBe("7.5px");
    expect(view.style.lineHeight).toBe(`${cell.height / 2}px`);
  });
});
