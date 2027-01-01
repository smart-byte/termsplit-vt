/**
 * Test isolation pattern: uses createIsolatedTerminal() so each test gets its own WASM
 * instance.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { FrameStateSource } from "./sources/frame-source";
import type { Terminal } from "./terminal";
import { createIsolatedTerminal } from "./test-helpers";

function setSelectionAbsolute(
  term: Terminal,
  startCol: number,
  startAbsRow: number,
  endCol: number,
  endAbsRow: number,
): void {
  const selMgr = (term as any).selectionManager;
  if (selMgr) {
    (selMgr as any).selectionStart = { col: startCol, absoluteRow: startAbsRow };
    (selMgr as any).selectionEnd = { col: endCol, absoluteRow: endAbsRow };
  }
}

function viewportToAbsolute(term: Terminal, viewportRow: number): number {
  const scrollbackLength = term.wasmTerm?.getScrollbackLength() ?? 0;
  const viewportY = term.getViewportY();
  return scrollbackLength + viewportRow - Math.floor(viewportY);
}

function canvasMouseEvent(
  type: string,
  offsetX: number,
  offsetY: number,
  init: MouseEventInit = {},
): MouseEvent {
  const event = new MouseEvent(type, {
    button: 0,
    buttons: type === "mousemove" ? 1 : 0,
    bubbles: true,
    cancelable: true,
    view: window,
    ...init,
  });
  Object.defineProperty(event, "offsetX", { value: offsetX });
  Object.defineProperty(event, "offsetY", { value: offsetY });
  return event;
}

describe("SelectionManager", () => {
  let container: HTMLElement | null = null;

  beforeEach(async () => {
    if (typeof document !== "undefined") {
      container = document.createElement("div");
      document.body.appendChild(container);
    }
  });

  afterEach(() => {
    if (container && container.parentNode) {
      container.parentNode.removeChild(container);
      container = null;
    }
  });

  describe("Construction", () => {
    test("creates without errors", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      expect(term).toBeDefined();
    });
  });

  describe("API", () => {
    test("has required public methods", async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container);

      const selMgr = (term as any).selectionManager;
      expect(typeof selMgr.getSelection).toBe("function");
      expect(typeof selMgr.hasSelection).toBe("function");
      expect(typeof selMgr.clearSelection).toBe("function");
      expect(typeof selMgr.selectAll).toBe("function");
      expect(typeof selMgr.getSelectionCoords).toBe("function");
      expect(typeof selMgr.dispose).toBe("function");
      expect(typeof selMgr.getDirtySelectionRows).toBe("function");
      expect(typeof selMgr.clearDirtySelectionRows).toBe("function");

      term.dispose();
    });

    test("cancels delayed context-menu listeners during disposal", async () => {
      if (!container) return;

      vi.useFakeTimers();
      const addEventListener = vi.spyOn(document, "addEventListener");
      try {
        const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
        term.open(container);
        const canvas = (term as any).canvas as HTMLCanvasElement;
        const textarea = term.textarea!;

        canvas.dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX: 12,
            clientY: 24,
          }),
        );
        expect(textarea.style.pointerEvents).toBe("auto");
        const listenerCountBeforeDispose = addEventListener.mock.calls.length;

        term.dispose();
        vi.advanceTimersByTime(20);

        expect(addEventListener).toHaveBeenCalledTimes(listenerCountBeforeDispose);
        expect(textarea.style.pointerEvents).toBe("none");
        expect(textarea.isConnected).toBe(false);
      } finally {
        addEventListener.mockRestore();
        vi.useRealTimers();
      }
    });
  });

  test("a program that tracks the mouse gets the right button without a menu; Shift opens it", async () => {
    if (!container) return;

    const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
    term.open(container);
    const canvas = (term as any).canvas as HTMLCanvasElement;
    const menu = (init: MouseEventInit = {}) => {
      const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, ...init });
      canvas.dispatchEvent(event);
      return event;
    };

    term.write("\x1b[?1000h");
    expect(menu().defaultPrevented).toBe(true);
    expect(term.textarea!.style.pointerEvents).toBe("none");

    expect(menu({ shiftKey: true }).defaultPrevented).toBe(false);
    expect(term.textarea!.style.pointerEvents).toBe("auto");

    term.dispose();
  });

  describe("Hidden textarea buffer preservation", () => {
    test("context menu open/close restores buffered soft-keyboard text", async () => {
      if (!container) return;

      vi.useFakeTimers();
      try {
        const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
        term.open(container);
        term.write("Hello World\r\n");

        const textarea = term.textarea!;
        const canvas = (term as any).canvas as HTMLCanvasElement;

        // Soft-keyboard text already sent to the PTY sits in the textarea.
        textarea.value = "typed";
        setSelectionAbsolute(term, 0, 0, 4, 0);

        canvas.dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX: 12,
            clientY: 24,
          }),
        );
        // The menu staged the selection for its Copy item...
        expect(textarea.value).toBe(term.getSelection());
        expect(textarea.value).not.toBe("typed");

        // ...and closing the menu puts the buffered text back.
        vi.advanceTimersByTime(20);
        document.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        expect(textarea.value).toBe("typed");

        term.dispose();
      } finally {
        vi.useRealTimers();
      }
    });

    test("execCommand copy fallback leaves the textarea style as it was", async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container);

      const textarea = term.textarea!;
      const styleFields = ["position", "left", "top", "width", "height", "opacity"] as const;
      const before = styleFields.map((field) => textarea.style[field]);

      const doc = document as Document & { execCommand?: (command: string) => boolean };
      const originalExecCommand = doc.execCommand;
      doc.execCommand = vi.fn(() => true);
      const clipboard = window.navigator.clipboard;
      const writeTextSpy = clipboard?.writeText
        ? vi.spyOn(clipboard, "writeText").mockRejectedValue(new Error("denied"))
        : null;
      try {
        const selMgr = (term as any).selectionManager;
        await (selMgr as any).copyToClipboard("SELECTION");
      } finally {
        doc.execCommand = originalExecCommand;
        writeTextSpy?.mockRestore();
      }

      expect(styleFields.map((field) => textarea.style[field])).toEqual(before);

      term.dispose();
    });

    test("execCommand copy fallback restores the buffered value and caret", async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container);

      const textarea = term.textarea!;
      textarea.value = "typed";
      textarea.setSelectionRange(5, 5);

      // Force the legacy path: Clipboard API rejects (non-HTTPS/unfocused),
      // execCommand succeeds.
      const clipboard = window.navigator.clipboard;
      const writeTextSpy = clipboard?.writeText
        ? vi.spyOn(clipboard, "writeText").mockRejectedValue(new Error("denied"))
        : null;
      const doc = document as Document & { execCommand?: (command: string) => boolean };
      const originalExecCommand = doc.execCommand;
      doc.execCommand = vi.fn(() => true);
      try {
        const selMgr = (term as any).selectionManager;
        await (selMgr as any).copyToClipboard("SELECTION");
      } finally {
        doc.execCommand = originalExecCommand;
        writeTextSpy?.mockRestore();
      }

      expect(textarea.value).toBe("typed");
      expect(textarea.selectionStart).toBe(5);
      expect(textarea.selectionEnd).toBe(5);

      term.dispose();
    });
  });

  describe("Drag release outside the terminal (propagation through an ancestor)", () => {
    test("keeps the selection when an ancestor stops mousedown propagation and the click lands outside", async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container);

      // A pane wrapper in the embedder calls stopPropagation() on mousedown
      // via a React handler, so document-level BUBBLE listeners never see mousedowns that started
      // inside the terminal. Reproduce that here, or this test would pass vacuously.
      const stopMouseDown = (e: MouseEvent) => e.stopPropagation();
      container.addEventListener("mousedown", stopMouseDown);

      const outside = document.createElement("div");
      document.body.appendChild(outside);

      try {
        const canvas = (term as any).canvas as HTMLCanvasElement;
        canvas.dispatchEvent(canvasMouseEvent("mousedown", 12, 12));
        canvas.dispatchEvent(canvasMouseEvent("mousemove", 140, 12));
        expect(term.hasSelection()).toBe(true);

        // Release just past the pane edge: mouseup reaches the document, and
        // the browser then fires a click whose target is the common ancestor
        // of press and release — an element outside the canvas.
        document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
        outside.dispatchEvent(new MouseEvent("click", { bubbles: true }));

        expect(term.hasSelection()).toBe(true);
      } finally {
        container.removeEventListener("mousedown", stopMouseDown);
        outside.remove();
        term.dispose();
      }
    });

    test("a genuine outside click (press and release outside) still clears the selection", async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container);

      const outside = document.createElement("div");
      document.body.appendChild(outside);

      try {
        const canvas = (term as any).canvas as HTMLCanvasElement;
        canvas.dispatchEvent(canvasMouseEvent("mousedown", 12, 12));
        canvas.dispatchEvent(canvasMouseEvent("mousemove", 140, 12));
        document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
        expect(term.hasSelection()).toBe(true);

        outside.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
        document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
        outside.dispatchEvent(new MouseEvent("click", { bubbles: true }));

        expect(term.hasSelection()).toBe(false);
      } finally {
        outside.remove();
        term.dispose();
      }
    });
  });

  describe("Selection with absolute coordinates", () => {
    test("starts mouse selection from the leading edge of column 0", async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container);

      const canvas = (term as any).canvas as HTMLCanvasElement;
      canvas.dispatchEvent(canvasMouseEvent("mousedown", 1, 12));
      canvas.dispatchEvent(canvasMouseEvent("mousemove", 140, 12));
      document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));

      expect(term.hasSelection()).toBe(true);
      term.dispose();
    });

    test("still starts mouse selection from inside the terminal grid", async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container);

      const canvas = (term as any).canvas as HTMLCanvasElement;
      canvas.dispatchEvent(canvasMouseEvent("mousedown", 12, 12));
      canvas.dispatchEvent(canvasMouseEvent("mousemove", 140, 12));
      document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));

      expect(term.hasSelection()).toBe(true);
      term.dispose();
    });

    test("hasSelection returns false when no selection", async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container);

      const selMgr = (term as any).selectionManager;
      expect(selMgr.hasSelection()).toBe(false);

      term.dispose();
    });

    test("hasSelection returns true when selection exists", async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container);

      term.write("Hello World\r\n");

      setSelectionAbsolute(term, 0, 0, 5, 0);

      const selMgr = (term as any).selectionManager;
      expect(selMgr.hasSelection()).toBe(true);

      term.dispose();
    });

    test("one cell can be selected, by select() and by a double click", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container!);
      term.write("a b");

      term.select(2, 0, 1);
      expect(term.hasSelection()).toBe(true);
      expect(term.getSelection()).toBe("b");
      expect(term.getSelectionPosition()).toEqual({ start: { x: 2, y: 0 }, end: { x: 2, y: 0 } });

      const canvas = (term as any).canvas as HTMLCanvasElement;
      canvas.dispatchEvent(canvasMouseEvent("dblclick", 1, 1));
      expect(term.hasSelection()).toBe(true);
      expect(term.getSelection()).toBe("a");
      term.dispose();
    });

    test("a selection that begins on the second half of a wide character has all of it", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container!);
      term.write("a界b");

      term.select(2, 0, 2);
      expect(term.getSelection()).toBe("界b");
      const selMgr = (term as any).selectionManager;
      expect(selMgr.getSelectionCoords()).toMatchObject({ startCol: 1, endCol: 3 });
      expect(term.getSelectionPosition()?.start).toEqual({ x: 1, y: 0 });
      term.select(3, 0, 1);
      expect(term.getSelection()).toBe("b");
      term.dispose();
    });

    test("a click selects nothing, and neither does a drag back to its first cell", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container!);
      term.write("hello world");
      const changes = vi.fn();
      term.onSelectionChange(changes);

      const canvas = (term as any).canvas as HTMLCanvasElement;
      const release = () => document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      const expectNone = () => {
        expect(term.hasSelection()).toBe(false);
        expect(term.getSelection()).toBe("");
        expect(term.getSelectionPosition()).toBeUndefined();
      };

      canvas.dispatchEvent(canvasMouseEvent("mousedown", 1, 1));
      expectNone();
      canvas.dispatchEvent(canvasMouseEvent("mousemove", 2, 1));
      release();
      expectNone();

      canvas.dispatchEvent(canvasMouseEvent("mousedown", 1, 1));
      canvas.dispatchEvent(canvasMouseEvent("mousemove", 60, 1));
      expect(term.hasSelection()).toBe(true);
      canvas.dispatchEvent(canvasMouseEvent("mousemove", 2, 1));
      release();
      expectNone();
      expect(changes).not.toHaveBeenCalled();
      term.dispose();
    });

    test("clearSelection clears selection and marks rows dirty", async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container);

      term.write("Line 1\r\nLine 2\r\nLine 3\r\n");

      const scrollbackLen = term.wasmTerm!.getScrollbackLength();
      setSelectionAbsolute(term, 0, scrollbackLen, 5, scrollbackLen + 2);

      const selMgr = (term as any).selectionManager;
      expect(selMgr.hasSelection()).toBe(true);

      selMgr.clearSelection();

      expect(selMgr.hasSelection()).toBe(false);
      const dirtyRows = selMgr.getDirtySelectionRows();
      expect(dirtyRows.size).toBeGreaterThan(0);

      term.dispose();
    });
  });

  describe("Selection text extraction", () => {
    test("getSelection returns empty string when no selection", async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container);

      const selMgr = (term as any).selectionManager;
      expect(selMgr.getSelection()).toBe("");

      term.dispose();
    });

    test("getSelection extracts text from screen buffer", async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container);

      term.write("Hello World\r\n");

      const scrollbackLen = term.wasmTerm!.getScrollbackLength();
      setSelectionAbsolute(term, 0, scrollbackLen, 4, scrollbackLen);

      const selMgr = (term as any).selectionManager;
      expect(selMgr.getSelection()).toBe("Hello");

      term.dispose();
    });

    test("getSelection extracts multi-line text", async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container);

      term.write("Line 1\r\nLine 2\r\nLine 3\r\n");

      const scrollbackLen = term.wasmTerm!.getScrollbackLength();
      setSelectionAbsolute(term, 0, scrollbackLen, 5, scrollbackLen + 2);

      const selMgr = (term as any).selectionManager;
      const text = selMgr.getSelection();

      expect(text).toContain("Line 1");
      expect(text).toContain("Line 2");
      expect(text).toContain("Line 3");

      term.dispose();
    });

    test("rectangular selection slices the same column band on every row", async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container);

      term.write("ABCDEFG\r\nHIJKLMN\r\nOPQRSTU\r\n");

      const sb = term.wasmTerm!.getScrollbackLength();
      const selMgr = (term as any).selectionManager;
      selMgr.rectangular = true; // Alt+drag would set this in a real drag
      setSelectionAbsolute(term, 2, sb, 4, sb + 2);

      // Each row clipped to [2,4]; rows joined with newline (no wrap merge).
      expect(selMgr.getSelection()).toBe("CDE\nJKL\nQRS");

      const coords = selMgr.getSelectionCoords();
      expect(coords.rectangular).toBe(true);

      term.dispose();
    });

    test("a rectangle keeps its left edge inside a wide character", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container!);
      term.write("a界b");
      const selMgr = (term as any).selectionManager;
      selMgr.rectangular = true;
      setSelectionAbsolute(term, 2, 0, 3, 0);

      expect(selMgr.getSelectionCoords()).toMatchObject({ startCol: 2, endCol: 3 });
      expect(term.getSelectionPosition()?.start).toEqual({ x: 2, y: 0 });
      term.dispose();
    });

    test("rectangular selection preserves trailing blank cells", async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 10, rows: 24 });
      term.open(container);

      term.write("AB\r\nC\r\n");

      const sb = term.wasmTerm!.getScrollbackLength();
      const selMgr = (term as any).selectionManager;
      selMgr.rectangular = true;
      setSelectionAbsolute(term, 0, sb, 3, sb + 1);

      expect(selMgr.getSelection()).toBe("AB  \nC   ");

      term.dispose();
    });

    test("getSelection joins a soft-wrapped logical line without a newline", async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 10, rows: 24 });
      term.open(container);

      // 15 chars on a 10-col terminal autowrap into two physical rows. libghostty
      // stores the soft-wrap bit on the CONTINUATION row, so the second physical
      // row (row 1) is the one flagged wrapped.
      term.write("ABCDEFGHIJKLMNO");

      const scrollbackLen = term.wasmTerm!.getScrollbackLength();
      expect(term.wasmTerm!.isRowWrapped(0)).toBe(false);
      expect(term.wasmTerm!.isRowWrapped(1)).toBe(true);

      setSelectionAbsolute(term, 0, scrollbackLen, 4, scrollbackLen + 1);

      const selMgr = (term as any).selectionManager;
      const text = selMgr.getSelection();

      expect(text).toBe("ABCDEFGHIJKLMNO");
      expect(text).not.toContain("\n");

      term.dispose();
    });

    test("getSelection extracts text from scrollback", async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24, scrollback: 1000 });
      term.open(container);

      for (let i = 0; i < 50; i++) {
        term.write(`Line ${i.toString().padStart(3, "0")}\r\n`);
      }

      const scrollbackLen = term.wasmTerm!.getScrollbackLength();
      expect(scrollbackLen).toBeGreaterThan(0);

      setSelectionAbsolute(term, 0, 0, 10, 2);

      const selMgr = (term as any).selectionManager;
      const text = selMgr.getSelection();

      expect(text).toContain("Line 000");
      expect(text).toContain("Line 001");
      expect(text).toContain("Line 002");

      term.dispose();
    });

    test("getSelection extracts text spanning scrollback and screen", async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24, scrollback: 1000 });
      term.open(container);

      for (let i = 0; i < 50; i++) {
        term.write(`Line ${i.toString().padStart(3, "0")}\r\n`);
      }

      const scrollbackLen = term.wasmTerm!.getScrollbackLength();

      setSelectionAbsolute(term, 0, scrollbackLen - 2, 10, scrollbackLen + 2);

      const selMgr = (term as any).selectionManager;
      const text = selMgr.getSelection();

      expect(text.split("\n").length).toBeGreaterThanOrEqual(4);

      term.dispose();
    });
  });

  describe("Selection persistence during scroll", () => {
    test("selection coordinates are preserved when scrolling", async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24, scrollback: 1000 });
      term.open(container);

      for (let i = 0; i < 50; i++) {
        term.write(`Line ${i.toString().padStart(3, "0")}\r\n`);
      }

      const scrollbackLen = term.wasmTerm!.getScrollbackLength();

      const startAbsRow = scrollbackLen + 5;
      const endAbsRow = scrollbackLen + 10;
      setSelectionAbsolute(term, 0, startAbsRow, 10, endAbsRow);

      const selMgr = (term as any).selectionManager;
      const textBefore = selMgr.getSelection();

      term.scrollLines(-10);

      const textAfter = selMgr.getSelection();
      expect(textAfter).toBe(textBefore);

      term.dispose();
    });

    test("selection coords convert correctly after scrolling", async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24, scrollback: 1000 });
      term.open(container);

      for (let i = 0; i < 50; i++) {
        term.write(`Line ${i.toString().padStart(3, "0")}\r\n`);
      }

      const scrollbackLen = term.wasmTerm!.getScrollbackLength();

      setSelectionAbsolute(term, 0, scrollbackLen, 10, scrollbackLen + 5);

      const selMgr = (term as any).selectionManager;

      const coordsBefore = selMgr.getSelectionCoords();
      expect(coordsBefore).not.toBeNull();

      term.scrollLines(-10);

      const coordsAfter = selMgr.getSelectionCoords();
      expect(coordsAfter).not.toBeNull();

      expect(coordsAfter!.startRow).toBe(coordsBefore!.startRow + 10);
      expect(coordsAfter!.endRow).toBe(coordsBefore!.endRow + 10);

      term.dispose();
    });

    test("selection outside viewport returns null coords but preserves text", async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24, scrollback: 1000 });
      term.open(container);

      for (let i = 0; i < 100; i++) {
        term.write(`Line ${i.toString().padStart(3, "0")}\r\n`);
      }

      const scrollbackLen = term.wasmTerm!.getScrollbackLength();
      setSelectionAbsolute(term, 0, scrollbackLen + 10, 10, scrollbackLen + 15);

      const selMgr = (term as any).selectionManager;
      const text = selMgr.getSelection();

      term.scrollToTop();

      const coords = selMgr.getSelectionCoords();
      expect(coords).toBeNull();

      expect(selMgr.getSelection()).toBe(text);

      term.dispose();
    });
  });

  describe("Dirty row tracking", () => {
    test("getDirtySelectionRows returns empty set initially", async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container);

      const selMgr = (term as any).selectionManager;
      expect(selMgr.getDirtySelectionRows().size).toBe(0);

      term.dispose();
    });

    test("clearSelection marks selection rows as dirty", async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container);

      term.write("Test content\r\n");

      const scrollbackLen = term.wasmTerm!.getScrollbackLength();
      setSelectionAbsolute(term, 0, scrollbackLen, 5, scrollbackLen + 3);

      const selMgr = (term as any).selectionManager;
      selMgr.clearSelection();

      const dirtyRows = selMgr.getDirtySelectionRows();
      expect(dirtyRows.size).toBeGreaterThan(0);

      term.dispose();
    });

    test("clearDirtySelectionRows clears the set", async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container);

      term.write("Test\r\n");

      const scrollbackLen = term.wasmTerm!.getScrollbackLength();
      setSelectionAbsolute(term, 0, scrollbackLen, 5, scrollbackLen);

      const selMgr = (term as any).selectionManager;
      selMgr.clearSelection();

      expect(selMgr.getDirtySelectionRows().size).toBeGreaterThan(0);

      selMgr.clearDirtySelectionRows();

      expect(selMgr.getDirtySelectionRows().size).toBe(0);

      term.dispose();
    });
  });

  describe("Backward selection", () => {
    test("handles selection from right to left", async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container);

      term.write("Hello World\r\n");

      const scrollbackLen = term.wasmTerm!.getScrollbackLength();
      setSelectionAbsolute(term, 10, scrollbackLen, 0, scrollbackLen);

      const selMgr = (term as any).selectionManager;
      const text = selMgr.getSelection();

      expect(text).toBe("Hello World");

      term.dispose();
    });

    test("handles selection from bottom to top", async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container);

      term.write("Line 1\r\nLine 2\r\nLine 3\r\n");

      const scrollbackLen = term.wasmTerm!.getScrollbackLength();
      setSelectionAbsolute(term, 5, scrollbackLen + 2, 0, scrollbackLen);

      const selMgr = (term as any).selectionManager;
      const text = selMgr.getSelection();

      expect(text).toContain("Line 1");
      expect(text).toContain("Line 2");
      expect(text).toContain("Line 3");

      term.dispose();
    });
  });

  describe("selectAll", () => {
    test("selectAll selects entire viewport", async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container);

      term.write("Hello\r\nWorld\r\n");

      const selMgr = (term as any).selectionManager;
      selMgr.selectAll();

      expect(selMgr.hasSelection()).toBe(true);

      const coords = selMgr.getSelectionCoords();
      expect(coords).not.toBeNull();
      expect(coords!.startRow).toBe(0);
      expect(coords!.startCol).toBe(0);
      expect(coords!.endRow).toBe(23);

      term.dispose();
    });
  });

  describe("select() API", () => {
    test("select() creates selection at specified position", async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container);

      term.write("Hello World\r\n");

      const selMgr = (term as any).selectionManager;
      selMgr.select(0, 0, 5);

      expect(selMgr.hasSelection()).toBe(true);
      expect(selMgr.getSelection()).toBe("Hello");

      term.dispose();
    });

    test("select() counts rows from the start of the buffer", async () => {
      if (!container) return;
      const term = await createIsolatedTerminal({ cols: 8, rows: 2 });
      term.open(container);
      term.write("HIST0\r\nHIST1\r\nLIVE0\r\nLIVE1");

      const selMgr = (term as any).selectionManager;
      expect(term.getScrollbackLength()).toBe(2);
      selMgr.select(0, 0, 5);
      expect(selMgr.getSelection()).toBe("HIST0");
      selMgr.select(0, term.getScrollbackLength(), 5);
      expect(selMgr.getSelection()).toBe("LIVE0");
      term.dispose();
    });

    test("select() stops at the end of the buffer, however long it is asked to be", async () => {
      if (!container) return;
      const term = await createIsolatedTerminal({ cols: 8, rows: 2 });
      term.open(container);
      term.write("LINE0\r\nLINE1xyz");

      const selMgr = (term as any).selectionManager;
      for (const length of [100, Infinity]) {
        selMgr.select(0, 1, length);
        expect(selMgr.getSelection()).toBe("LINE1xyz");
      }
      for (const length of [0, -3, NaN]) {
        selMgr.select(0, 1, length);
        expect(selMgr.hasSelection()).toBe(false);
      }
      term.dispose();
    });

    test("select() before the first frame selects nothing", async () => {
      if (!container) return;
      const state = new FrameStateSource();
      const term = await createIsolatedTerminal({ cols: 8, rows: 2, state });
      term.open(container);
      vi.spyOn(state, "getDimensions").mockReturnValue({ cols: 0, rows: 0 });

      const selMgr = (term as any).selectionManager;
      selMgr.select(0, 0, 5);
      expect(selMgr.hasSelection()).toBe(false);
      term.dispose();
    });

    test("a word on the alternate screen isn't looked up in the scrollback", async () => {
      if (!container) return;
      const term = await createIsolatedTerminal({ cols: 12, rows: 2 });
      term.open(container);
      term.write("a b c\r\na b c\r\na b c\r\n\x1b[?1049h\x1b[Hword here");

      expect((term as any).selectionManager.getWordAtCell(1, 0)).toEqual({
        startCol: 0,
        endCol: 3,
      });
      term.dispose();
    });

    test("copying a wide cell does not insert a spacer", async () => {
      if (!container) return;
      const term = await createIsolatedTerminal({ cols: 8, rows: 2 });
      term.open(container);
      term.write("中x");

      const selMgr = (term as any).selectionManager;
      selMgr.select(0, 0, 2);

      expect(selMgr.getSelection()).toBe("中");
      term.dispose();
    });
  });

  describe("Mouse tracking (app-owned mouse)", () => {
    test("dblclick does not create a local selection while the app owns the mouse", async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container);

      term.write("Hello World\r\n");
      // App enables button-event tracking + SGR (what claude code does).
      term.write("\x1b[?1002h\x1b[?1006h");
      expect(term.hasMouseTracking()).toBe(true);

      const canvas = (term as any).canvas as HTMLCanvasElement;
      canvas.dispatchEvent(canvasMouseEvent("dblclick", 12, 5));

      // The double-click is reported to the app; no local word selection.
      expect(term.hasSelection()).toBe(false);

      term.dispose();
    });

    test("Shift+dblclick still creates a local selection while the app owns the mouse", async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container);

      term.write("Hello World\r\n");
      term.write("\x1b[?1002h\x1b[?1006h");

      const canvas = (term as any).canvas as HTMLCanvasElement;
      canvas.dispatchEvent(canvasMouseEvent("dblclick", 12, 5, { shiftKey: true }));

      // Shift bypasses mouse reporting (see tryEmitMouseReport), so the local
      // word selection must keep working.
      expect(term.hasSelection()).toBe(true);
      expect(term.getSelection()).toBe("Hello");

      term.dispose();
    });

    test("the app hears of a release only after a press in its own terminal", async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container);
      const sent: string[] = [];
      term.onData((data) => sent.push(data));
      term.write("\x1b[?1000h\x1b[?1006h");

      const release = () =>
        document.dispatchEvent(canvasMouseEvent("mouseup", 12, 5, { bubbles: true }));
      release();
      expect(sent).toEqual([]);

      const canvas = (term as any).canvas as HTMLCanvasElement;
      canvas.dispatchEvent(canvasMouseEvent("mousedown", 12, 5, { bubbles: true }));
      release();
      release();
      expect(sent.map((data) => data.at(-1))).toEqual(["M", "m"]);

      term.dispose();
    });

    test("a mousedown forwarded to the app clears a stale local selection", async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container);

      term.write("Hello World\r\n");

      const scrollbackLen = term.wasmTerm!.getScrollbackLength();
      setSelectionAbsolute(term, 0, scrollbackLen, 4, scrollbackLen);
      expect(term.hasSelection()).toBe(true);

      term.write("\x1b[?1000h");

      // Plain click while the app owns the mouse: reported to the app AND the
      // stale local selection goes away (xterm behavior).
      const canvas = (term as any).canvas as HTMLCanvasElement;
      canvas.dispatchEvent(canvasMouseEvent("mousedown", 12, 5));

      expect(term.hasSelection()).toBe(false);

      term.dispose();
    });
  });

  describe("selectLines() API", () => {
    test("selectLines() selects entire lines", async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container);

      term.write("Line 1\r\nLine 2\r\nLine 3\r\n");

      const selMgr = (term as any).selectionManager;
      selMgr.selectLines(0, 1);

      expect(selMgr.hasSelection()).toBe(true);

      const text = selMgr.getSelection();
      expect(text).toContain("Line 1");
      expect(text).toContain("Line 2");

      term.dispose();
    });
  });
});

describe("Ctrl+Shift+C with a selection", () => {
  test("copies the selected text to the clipboard", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
    term.open(container);
    term.write("hello world");
    term.select(0, 0, 5);

    const writeText = vi.fn(async (_text: string) => {});
    const original = Object.getOwnPropertyDescriptor(window.navigator, "clipboard");
    Object.defineProperty(window.navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    try {
      term.textarea!.dispatchEvent(
        new KeyboardEvent("keydown", {
          code: "KeyC",
          key: "C",
          keyCode: 67,
          ctrlKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith("hello"));
    } finally {
      if (original) Object.defineProperty(window.navigator, "clipboard", original);
      else delete (window.navigator as { clipboard?: unknown }).clipboard;
      term.dispose();
      container.remove();
    }
  });
});

describe("the text of a selection over soft-wrapped rows", () => {
  async function selectAll(output: string, cols: number) {
    const term = await createIsolatedTerminal({ cols, rows: 4 });
    term.open(document.createElement("div"));
    term.write(output);
    term.selectAll();
    const text = term.getSelection();
    term.dispose();
    return text.trimEnd();
  }

  test("keeps the spaces at the end of a row", async () => {
    expect(await selectAll("abc  def", 5)).toBe("abc  def");
    expect(await selectAll("abc       def  \r\nx", 5)).toBe("abc       def\nx");
  });

  test("leaves out the cell that a wide character didn't fit in", async () => {
    expect(await selectAll("abcd中x", 5)).toBe("abcd中x");
  });
});

describe("a click in the prompt", () => {
  const PROMPT = "\x1b]133;A;cl=line\x07> \x1b]133;B\x07hello";

  async function open(options: Record<string, unknown> = {}, output = PROMPT) {
    const host = document.body.appendChild(document.createElement("div"));
    const term = await createIsolatedTerminal({ cols: 20, rows: 3, ...options });
    term.open(host);
    term.write(output);
    term.focus();
    const sent: string[] = [];
    term.onData((data) => sent.push(data));
    const canvas = host.querySelector("canvas")!;
    const at = (type: string, col: number, init?: MouseEventInit) =>
      canvas.dispatchEvent(canvasMouseEvent(type, (col + 0.5) * term.renderer!.charWidth, 1, init));
    const click = (col: number, init?: MouseEventInit) => {
      at("mousedown", col, init);
      at("mouseup", col, init);
    };
    return { term, sent, at, click, [Symbol.dispose]: () => (term.dispose(), host.remove()) };
  }

  test("moves the cursor of the shell", async () => {
    using t = await open();
    t.click(5);
    expect(t.sent).toEqual(["\x1b[D\x1b[D"]);
  });

  test("can be turned off", async () => {
    using t = await open({ clickMovesCursor: false });
    t.click(5);
    t.term.options.clickMovesCursor = true;
    t.term.options.disableStdin = true;
    t.click(5);
    expect(t.sent).toEqual([]);
    t.term.options.disableStdin = false;
    t.click(5);
    expect(t.sent).toHaveLength(1);
  });

  test("does nothing else than what it is for", async () => {
    using t = await open();
    // A drag selects, and the next click only takes the selection away.
    t.at("mousedown", 3);
    t.at("mousemove", 5);
    t.at("mouseup", 5);
    expect(t.term.getSelection()).toBe("ell");
    t.click(5);
    expect(t.term.hasSelection()).toBe(false);

    // A drag that ends where it began selects nothing, but it is no click.
    t.at("mousedown", 3);
    t.at("mousemove", 5);
    t.at("mousemove", 3);
    t.at("mouseup", 3);

    for (const init of [{ metaKey: true }, { shiftKey: true }, { button: 2 }, { detail: 2 }]) {
      t.click(5, init);
    }

    // The first click into a terminal without the focus gives it the focus.
    t.term.textarea!.blur();
    t.click(5);
    expect(t.sent).toEqual([]);
    t.click(5);
    expect(t.sent).toHaveLength(1);
  });

  test("sends nothing without a shell that asks for it", async () => {
    using t = await open({}, "> hello");
    t.click(5);
    expect(t.sent).toEqual([]);
  });
});

describe("a selection follows its text", () => {
  async function open(scrollback: number, output: string, cols = 10, rows = 2) {
    const term = await createIsolatedTerminal({ cols, rows, scrollback });
    term.open(document.createElement("div"));
    term.write(output);
    return term;
  }
  const lines = (from: number, to: number) =>
    Array.from({ length: to - from }, (_, i) => `line${from + i}`).join("\r\n");

  test("when the history drops rows, until its own are gone", async () => {
    const term = await open(3, lines(0, 5));
    term.select(0, 2, 15);
    expect(term.getSelection()).toBe("line2\nline3");

    term.write("\r\nline5");
    expect(term.getSelection()).toBe("line2\nline3");
    expect(term.getSelectionPosition()!.start).toEqual({ x: 0, y: 1 });

    // The first of both rows leaves.
    term.write("\r\n" + lines(6, 8));
    expect(term.getSelection()).toBe("line3");
    expect(term.getSelectionPosition()).toEqual({ start: { x: 0, y: 0 }, end: { x: 4, y: 0 } });

    term.write("\r\nline8");
    expect(term.hasSelection()).toBe(false);
    expect(term.getSelection()).toBe("");
    term.dispose();
  });

  test("without a history", async () => {
    const term = await open(0, lines(0, 2));
    term.select(0, 1, 5);
    term.write("\r\nline2");
    expect(term.getSelection()).toBe("line1");
    term.write("\r\nline3");
    expect(term.hasSelection()).toBe(false);
    term.dispose();
  });

  test("clearing the history or resetting the terminal takes it away", async () => {
    for (const output of ["\x1b[3J", "\x1bc"]) {
      const term = await open(10, lines(0, 5));
      term.select(0, 0, 5);
      term.write(output);
      expect(term.hasSelection()).toBe(false);
      term.dispose();
    }
  });

  test("another screen clears it, another size doesn't", async () => {
    const term = await open(100, lines(0, 5));
    const changed = vi.fn();
    term.select(1, 1, 3);
    term.onSelectionChange(changed);
    for (const [cols, rows] of [
      [10, 3],
      [3, 3],
      [2, 1],
      [10, 2],
    ] as const) {
      term.resize(cols, rows);
      expect(term.getSelection()).toBe("ine");
    }
    expect(term.getSelectionPosition()).toEqual({ start: { x: 1, y: 1 }, end: { x: 3, y: 1 } });
    expect(changed).not.toHaveBeenCalled();

    term.write("\x1b[?1049h");
    expect(term.hasSelection()).toBe(false);
    term.dispose();
  });

  test("when a resize drops rows, until its own are gone", async () => {
    const term = await open(3, lines(0, 5));
    term.select(0, 1, 15);
    const changed = vi.fn();
    term.onSelectionChange(changed);
    term.resize(3, 2);
    // The oldest of the five rows that are left is the second half of line2.
    expect(term.getSelection()).toBe("e2");
    expect(changed).toHaveBeenCalledOnce();

    term.select(0, 0, 2);
    term.resize(1, 2);
    expect(term.hasSelection()).toBe(false);
    term.dispose();
  });

  test("of everything stays one when the terminal gets smaller both ways", async () => {
    const term = await open(100, "11111111\r\n22222222\r\n33333333\r\n44444444", 8, 6);
    term.selectAll();
    term.resize(4, 2);
    expect(term.getSelection().replaceAll("\n", "").trimEnd()).toBe(
      "11111111222222223333333344444444",
    );
    term.dispose();
  });

  test("is on its text and the terminal has its size when a resize tells of it", async () => {
    for (const event of ["selection", "scroll"] as const) {
      const term = await open(event === "selection" ? 3 : 100, lines(0, 5));
      term.select(0, 1, 15);
      term.scrollToTop();
      const sizes: number[][] = [];
      const listener = () => {
        sizes.push([term.cols, term.rows]);
        term.dispose();
      };
      if (event === "selection") term.onSelectionChange(listener);
      else term.onScroll(listener);
      term.resize(3, 2);
      expect(sizes).toEqual([[3, 2]]);
    }
  });

  test("with frames, which name the first row of the history", async () => {
    const row = (text: string) => ({
      cells: Array.from(text, (char) => ({
        codepoint: char.codePointAt(0)!,
        fg: "Default" as const,
        bg: "Default" as const,
        flags: 0,
        width: 1,
        hyperlink_id: 0,
        grapheme_idx: 0,
      })),
      wrapped: false,
    });
    const frame = (sequence: number, origin: number, epoch: number, rows: string[]) => ({
      sequence,
      payload: { Full: rows.map(row) },
      cursor: { x: 0, y: 0, visible: true, blinking: false, shape: "Block" as const },
      modes: 0,
      scrollback_total: 0,
      scrollback_origin: origin,
      scrollback_epoch: epoch,
      hyperlinks: [],
    });
    const state = new FrameStateSource();
    state.onFrame(frame(1, 0, 1, ["row0", "row1"]));
    const term = await createIsolatedTerminal({ cols: 4, rows: 2, state });
    term.open(document.createElement("div"));
    term.select(0, 1, 4);
    expect(term.getSelection()).toBe("row1");

    state.onFrame(frame(2, 1, 1, ["row1", "row2"]));
    expect(term.getSelection()).toBe("row1");
    expect(term.getSelectionPosition()!.start).toEqual({ x: 0, y: 0 });

    state.onFrame(frame(3, 1, 2, ["row1", "row2"]));
    expect(term.hasSelection()).toBe(false);
    term.dispose();
  });
});
