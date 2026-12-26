/**
 * Logic-focused tests. Visual/rendering tests are skipped since they require a full browser
 * environment with canvas.
 *
 * Test isolation: createIsolatedTerminal() gives each test its own WASM instance.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { CanvasRenderer } from "./renderer";
import { Terminal, UnsupportedBackendOperationError } from "./terminal";
import { createIsolatedTerminal } from "./test-helpers";
import { FrameStateSource } from "./sources/frame-source";
import { Key, KeyAction, Mods, type TerminalKeyInput } from "./types";
import type { FrameUpdate } from "./types/frame";
import { RenderCoordinator } from "./render-coordinator";
import { WebGPUCells } from "./renderers/webgpu-cells";
import { WebGPURenderer } from "./webgpu-renderer";

function frameFixture(sequence = 1, codepoint = 0x41, blinking = false): FrameUpdate {
  return {
    sequence,
    cursor: { x: 0, y: 0, visible: true, blinking, shape: "Block" },
    modes: 0,
    payload: {
      Full: [
        {
          cells: [
            {
              codepoint,
              fg: "Default",
              bg: "Default",
              flags: 0,
              width: 1,
              hyperlink_id: 0,
              grapheme_idx: 0,
            },
            {
              codepoint: 0x42,
              fg: "Default",
              bg: "Default",
              flags: 0,
              width: 1,
              hyperlink_id: 0,
              grapheme_idx: 0,
            },
          ],
          wrapped: false,
        },
      ],
    },
    hyperlinks: [],
  };
}

function collectControlStrings(term: Terminal): string[] {
  const reports: string[] = [];
  term.onControlData((bytes) => {
    let report = "";
    for (const byte of bytes) report += String.fromCharCode(byte);
    reports.push(report);
  });
  return reports;
}

function installManualAnimationFrames(): {
  readonly pending: number;
  flush(timestamp?: number): void;
  restore(): void;
} {
  let nextId = 1;
  const callbacks = new Map<number, FrameRequestCallback>();
  const request = vi
    .spyOn(globalThis, "requestAnimationFrame")
    .mockImplementation((callback: FrameRequestCallback) => {
      const id = nextId++;
      callbacks.set(id, callback);
      return id;
    });
  const cancel = vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation((id: number) => {
    callbacks.delete(id);
  });

  return {
    get pending() {
      return callbacks.size;
    },
    flush(timestamp = 0) {
      const batch = [...callbacks.values()];
      callbacks.clear();
      for (const callback of batch) callback(timestamp);
    },
    restore() {
      request.mockRestore();
      cancel.mockRestore();
    },
  };
}

function viewportRowToAbsolute(term: Terminal, viewportRow: number): number {
  const scrollbackLength = term.wasmTerm?.getScrollbackLength() ?? 0;
  const viewportY = Math.floor(term.getViewportY());
  return scrollbackLength + viewportRow - viewportY;
}

function setSelectionViewportRelative(
  term: Terminal,
  startCol: number,
  startViewportRow: number,
  endCol: number,
  endViewportRow: number,
): void {
  const selMgr = (term as any).selectionManager;
  if (selMgr) {
    (selMgr as any).selectionStart = {
      col: startCol,
      absoluteRow: viewportRowToAbsolute(term, startViewportRow),
    };
    (selMgr as any).selectionEnd = {
      col: endCol,
      absoluteRow: viewportRowToAbsolute(term, endViewportRow),
    };
  }
}

describe("Terminal", () => {
  let container: HTMLElement;

  beforeEach(async () => {
    if (typeof document !== "undefined") {
      container = document.createElement("div");
      document.body.appendChild(container);
    }
  });

  afterEach(() => {
    if (container && container.parentNode) {
      container.parentNode.removeChild(container);
      container = null!;
    }
  });

  describe("frame mode (caller-supplied state source)", () => {
    test("open() does not allocate a WASM VT but wires the state source", async () => {
      const state = new FrameStateSource();
      state.onFrame(frameFixture());

      const term = await createIsolatedTerminal({ cols: 80, rows: 24, state });
      term.open(container);

      // Frame mode creates no per-pane WASM VT.
      expect(term.backend).toBe("frames");
      expect(term.wasmTerm).toBeUndefined();
      expect(term.state).toBe(state);

      term.dispose();
    });

    test("hides the hidden input textarea's native caret", async () => {
      // The textarea sits at the pane's top-left to capture keys. WKWebView
      // paints its native caret ignoring opacity, and clip-path alone is
      // defeated when container padding offsets the textarea, so the caret
      // leaks out as a phantom blinking cursor down the pane's left edge.
      // caret-color: transparent suppresses it regardless of clip/position.
      const state = new FrameStateSource();
      state.onFrame(frameFixture());

      const term = await createIsolatedTerminal({ cols: 80, rows: 24, state });
      term.open(container);

      expect(term.textarea?.style.caretColor).toBe("transparent");

      term.dispose();
    });

    test("mounts one owned root without mutating or deleting host state", async () => {
      const state = new FrameStateSource();
      state.onFrame(frameFixture());
      const hostChild = document.createElement("span");
      hostChild.textContent = "host-owned";
      container.appendChild(hostChild);
      container.setAttribute("role", "region");
      container.setAttribute("aria-label", "Pane host");
      container.setAttribute("tabindex", "-1");
      container.style.outline = "3px solid red";
      container.style.userSelect = "text";
      container.draggable = true;

      const term = await createIsolatedTerminal({
        cols: 80,
        rows: 24,
        state,
        accessibilityLabel: "Build terminal",
      });
      term.open(container);

      expect(term.element).not.toBe(container);
      expect(term.hostElement).toBe(container);
      expect(term.element?.parentElement).toBe(container);
      expect(term.element?.dataset.termsplitTerminalRoot).toBe("");
      expect(term.element?.getAttribute("role")).toBeNull();
      expect(term.element?.getAttribute("contenteditable")).toBeNull();
      expect(term.textarea?.getAttribute("aria-label")).toBe("Build terminal");
      term.options.accessibilityLabel = "Renamed terminal";
      expect(term.textarea?.getAttribute("aria-label")).toBe("Renamed terminal");
      expect(container.getAttribute("role")).toBe("region");
      expect(container.getAttribute("aria-label")).toBe("Pane host");
      expect(container.getAttribute("tabindex")).toBe("-1");
      expect(container.style.outline).toBe("red solid 3px");
      expect(container.style.userSelect).toBe("text");
      expect(container.draggable).toBe(true);
      expect(container.contains(hostChild)).toBe(true);

      term.dispose();

      expect(container.children).toHaveLength(1);
      expect(container.firstElementChild).toBe(hostChild);
      expect(container.querySelector("[data-termsplit-terminal-root]")).toBeNull();
      expect(container.getAttribute("role")).toBe("region");
      expect(container.style.outline).toBe("red solid 3px");
      expect(container.draggable).toBe(true);
    });

    test("follows device pixel ratio changes of its window", () => {
      const listeners: Array<() => void> = [];
      const queries: string[] = [];
      vi.stubGlobal("devicePixelRatio", 1);
      vi.stubGlobal("matchMedia", (media: string) => {
        queries.push(media);
        return {
          matches: true,
          media,
          addEventListener: (_type: string, listener: () => void) => listeners.push(listener),
          removeEventListener: () => {},
        };
      });
      try {
        const state = new FrameStateSource();
        state.onFrame(frameFixture());
        const term = new Terminal({ cols: 80, rows: 24, state });
        term.open(container);
        const setRatio = vi.spyOn(term.renderer as CanvasRenderer, "setDevicePixelRatio");
        expect(queries).toEqual(["(resolution: 1dppx)"]);

        vi.stubGlobal("devicePixelRatio", 2);
        listeners[listeners.length - 1]();

        expect(setRatio).toHaveBeenCalledWith(2);
        expect(queries).toEqual(["(resolution: 1dppx)", "(resolution: 2dppx)"]);

        // A rejected ratio keeps the watch armed for the next change.
        setRatio.mockImplementationOnce(() => {
          throw new RangeError("backing store over budget");
        });
        vi.stubGlobal("devicePixelRatio", 3);
        listeners[listeners.length - 1]();
        expect(queries[queries.length - 1]).toBe("(resolution: 3dppx)");
        vi.stubGlobal("devicePixelRatio", 1);
        listeners[listeners.length - 1]();
        expect(setRatio).toHaveBeenLastCalledWith(1);
        term.dispose();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    test("accepts mobile text input through the hidden textarea only", () => {
      const state = new FrameStateSource();
      state.onFrame(frameFixture());
      const term = new Terminal({ cols: 80, rows: 24, state });
      const text: string[] = [];
      term.onInputText((value) => text.push(value));
      term.open(container);

      expect(container.getAttribute("contenteditable")).toBeNull();
      expect(term.element?.getAttribute("contenteditable")).toBeNull();
      expect(term.textarea?.getAttribute("inputmode")).toBe("text");
      expect(term.textarea?.getAttribute("enterkeyhint")).toBe("enter");
      expect(term.textarea?.style.fontSize).toBe("16px");

      const textareaEvent = new InputEvent("beforeinput", {
        bubbles: true,
        cancelable: true,
        data: "mobile",
        inputType: "insertText",
      });
      term.textarea!.dispatchEvent(textareaEvent);
      expect(textareaEvent.defaultPrevented).toBe(false);

      term.textarea!.value = "mobile";
      term.textarea!.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          data: "mobile",
          inputType: "insertText",
        }),
      );
      expect(text).toEqual(["mobile"]);
      // Kept, not cleared: the OS keyboard replaces already-typed text in
      // place (predictive bar, autocorrect) and only the diff is emitted.
      expect(term.textarea!.value).toBe("mobile");

      // A replacement commit emits just the unsent tail.
      term.textarea!.value = "mobiles";
      term.textarea!.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          data: "mobiles",
          inputType: "insertText",
        }),
      );
      expect(text).toEqual(["mobile", "s"]);

      term.dispose();
    });

    test("resetInputBuffer() drops the buffered text and the diff baseline", () => {
      const state = new FrameStateSource();
      state.onFrame(frameFixture());
      const term = new Terminal({ cols: 80, rows: 24, state });
      const text: string[] = [];
      term.onInputText((value) => text.push(value));
      term.open(container);

      term.textarea!.value = "hello";
      term.textarea!.dispatchEvent(
        new InputEvent("input", { bubbles: true, data: "hello", inputType: "insertText" }),
      );
      expect(text).toEqual(["hello"]);

      // Out-of-band input (e.g. a native toolbar key) moved the PTY line
      // state; the embedder resets the buffer before sending it.
      term.resetInputBuffer();
      expect(term.textarea!.value).toBe("");

      // The next commit types whole instead of diffing against the dead line.
      term.textarea!.value = "ls";
      term.textarea!.dispatchEvent(
        new InputEvent("input", { bubbles: true, data: "ls", inputType: "insertText" }),
      );
      expect(text).toEqual(["hello", "ls"]);

      term.dispose();
    });

    test("disables native DOM selection for the terminal surface", async () => {
      // The terminal renderer owns text selection inside its own root.
      const state = new FrameStateSource();
      state.onFrame(frameFixture());

      const term = await createIsolatedTerminal({ cols: 80, rows: 24, state });
      term.open(container);

      expect(container.style.userSelect).toBe("");
      expect(term.element?.style.userSelect).toBe("none");
      if ("webkitUserSelect" in term.element!.style) {
        expect(term.element?.style.webkitUserSelect).toBe("none");
      }
      expect(term.element?.draggable).toBe(false);
      expect(term.canvas?.style.userSelect).toBe("none");
      if ("webkitUserSelect" in term.canvas!.style) {
        expect(term.canvas?.style.webkitUserSelect).toBe("none");
      }
      expect(term.canvas?.draggable).toBe(false);
      expect(term.textarea?.style.userSelect).toBe("text");

      term.dispose();
    });

    test("suppresses the hidden textarea selection without changing the host", async () => {
      const state = new FrameStateSource();
      state.onFrame(frameFixture());

      const term = await createIsolatedTerminal({ cols: 80, rows: 24, state });
      term.open(container);

      term.textarea!.value = "selected text";
      term.textarea!.focus();
      term.textarea!.setSelectionRange(0, term.textarea!.value.length);

      term.suppressNativeSelection();

      expect(term.textarea!.selectionStart).toBe(0);
      expect(term.textarea!.selectionEnd).toBe(0);
      expect(document.activeElement).not.toBe(term.textarea);
      expect(container.getAttribute("contenteditable")).toBeNull();
      expect(term.element?.getAttribute("contenteditable")).toBeNull();

      term.restoreNativeSelection();

      expect(container.getAttribute("contenteditable")).toBeNull();

      term.dispose();
    });

    test("focus and copy use the same textarea surface", async () => {
      const state = new FrameStateSource();
      state.onFrame(frameFixture());
      const term = await createIsolatedTerminal({ cols: 80, rows: 24, state, autoFocus: false });
      term.open(container);
      term.select(0, 0, 2);
      expect(term.getSelection()).toBe("AB");

      term.focus();
      expect(document.activeElement).toBe(term.textarea);
      const setData = vi.fn();
      const copy = new Event("copy", { bubbles: true, cancelable: true }) as ClipboardEvent;
      Object.defineProperty(copy, "clipboardData", {
        value: { setData, getData: () => "" },
      });
      term.textarea!.dispatchEvent(copy);

      expect(copy.defaultPrevented).toBe(true);
      expect(setData).toHaveBeenCalledWith("text/plain", "AB");
      term.dispose();
    });

    test("CSS cursor follows mouse-tracking mode with link overrides on top", async () => {
      const state = new FrameStateSource();
      state.onFrame(frameFixture());

      const term = await createIsolatedTerminal({ cols: 80, rows: 24, state });
      term.open(container);

      expect(term.element?.style.cursor).toBe("text");

      // ModeBits.MOUSE_VT200 (DECSET 1000) means the foreground app owns mouse
      // clicks, so the terminal should show the normal arrow cursor.
      state.onFrame({ ...frameFixture(), sequence: 2, modes: 1 << 4 });
      (term as unknown as { applyCssCursor(): void }).applyCssCursor();
      expect(term.element?.style.cursor).toBe("default");

      term.setCursorOverride("pointer");
      expect(term.element?.style.cursor).toBe("pointer");

      term.setCursorOverride(null);
      expect(term.element?.style.cursor).toBe("default");

      state.onFrame({ ...frameFixture(), sequence: 3, modes: 0 });
      (term as unknown as { applyCssCursor(): void }).applyCssCursor();
      expect(term.element?.style.cursor).toBe("text");

      term.dispose();
    });

    test("supported renderer lifecycle operations do not require a WASM VT", async () => {
      const state = new FrameStateSource();
      state.onFrame(frameFixture());

      const term = await createIsolatedTerminal({ cols: 80, rows: 24, state });
      term.open(container);

      expect(() => term.resize(100, 30)).not.toThrow();
      expect(() => term.scrollLines(-1)).not.toThrow();
      expect(() => term.dispose()).not.toThrow();
    });

    test("rejects operations that require an in-process VT", async () => {
      const state = new FrameStateSource();
      state.onFrame(frameFixture());
      const term = await createIsolatedTerminal({ cols: 80, rows: 24, state });
      term.open(container);
      const callback = vi.fn();

      expect(term.supports("write")).toBe(false);
      expect(term.supports("clear")).toBe(false);
      expect(term.supports("reset")).toBe(false);

      const expectUnsupported = (operation: () => void, method: string) => {
        let thrown: unknown;
        try {
          operation();
        } catch (error) {
          thrown = error;
        }
        expect(thrown).toMatchObject({
          name: "UnsupportedBackendOperationError",
          backend: "frames",
          operation: method,
          message: expect.stringContaining(`Terminal.${method}()`),
        });
        expect(thrown).toBeInstanceOf(UnsupportedBackendOperationError);
      };

      expectUnsupported(() => term.write("output", callback), "write");
      expectUnsupported(() => term.writeln("output", callback), "write");
      expectUnsupported(() => term.clear(), "clear");
      expectUnsupported(() => term.reset(), "reset");
      expectUnsupported(() => term.input("output"), "write");
      expect(callback).not.toHaveBeenCalled();
      term.dispose();
    });

    test("routes explicit user text through the producer text channel", async () => {
      const state = new FrameStateSource();
      state.onFrame(frameFixture());
      const term = await createIsolatedTerminal({ cols: 80, rows: 24, state });
      term.open(container);
      const text: string[] = [];
      const legacyData: string[] = [];
      term.onInputText((data) => text.push(data));
      term.onData((data) => legacyData.push(data));

      term.input("Grüße", true);

      expect(text).toEqual(["Grüße"]);
      expect(legacyData).toEqual([]);
      term.dispose();
    });

    test("typing while scrolled up snaps the viewport back to the cursor", async () => {
      // When the user has scrolled into history and then types, the keystroke
      // goes to the prompt at the bottom — jump back there so they can see what
      // they're typing instead of being stranded in scrollback.
      const state = new FrameStateSource();
      state.onFrame({
        sequence: 1,
        payload: { Full: [{ cells: [], wrapped: false }] },
        cursor: { x: 0, y: 0, visible: true, blinking: false, shape: "Block" },
        modes: 0,
        scrollback_total: 50,
        hyperlinks: [],
      } as unknown as FrameUpdate);

      const term = await createIsolatedTerminal({ cols: 80, rows: 24, state });
      term.open(container);

      term.scrollToTop();
      expect(term.getViewportY()).toBe(50);

      term.textarea?.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyA", key: "a", bubbles: true }),
      );

      expect(term.getViewportY()).toBe(0);

      term.dispose();
    });

    test("producer state can be sized before the first frame", async () => {
      const state = new FrameStateSource();
      state.resize(80, 24);

      expect(state.getDimensions()).toEqual({ cols: 80, rows: 24 });
      expect(state.getLine(0)).toHaveLength(80);
      expect(state.needsFullRedraw()).toBe(true);

      const term = await createIsolatedTerminal({ cols: 80, rows: 24, state });
      term.open(container);

      expect(term.state.getDimensions()).toEqual({ cols: 80, rows: 24 });

      term.dispose();
    });

    test("resize updates producer state while waiting for producer frames", async () => {
      const state = new FrameStateSource();
      state.resize(80, 24);

      const term = await createIsolatedTerminal({ cols: 80, rows: 24, state });
      term.open(container);

      term.resize(100, 30);

      expect(state.getDimensions()).toEqual({ cols: 100, rows: 30 });
      expect(state.getLine(29)).toHaveLength(100);

      term.dispose();
    });

    test("a resize that the engine refuses leaves the terminal at its size", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24, scrollback: 2_000_000 });
      term.open(container);
      const sizes: unknown[] = [];
      term.onResize((size) => sizes.push(size));

      expect(() => term.resize(600, 24)).toThrow(/scrollback budget/);

      expect({ cols: term.cols, rows: term.rows }).toEqual({ cols: 80, rows: 24 });
      expect(term.options.cols).toBe(80);
      expect(sizes).toEqual([]);
      term.write("a");
      term.resize(100, 30);
      expect(sizes).toEqual([{ cols: 100, rows: 30 }]);
      term.dispose();
    });

    test("rejects unsafe public resizes without changing terminal or producer state", () => {
      const state = new FrameStateSource(80, 24);
      const term = new Terminal({ cols: 80, rows: 24, state, autoFocus: false });
      term.open(container);

      expect(() => term.resize(Number.POSITIVE_INFINITY, 24)).toThrow(/cols/);
      expect(() => term.resize(4_096, 257)).toThrow(/at most/);
      expect(() => term.resize(4_096, 256)).toThrow(/pixels per axis/);
      expect(() => {
        term.options.cols = 4_096;
      }).toThrow(/pixels per axis/);
      expect({ cols: term.cols, rows: term.rows }).toEqual({ cols: 80, rows: 24 });
      expect(term.options.cols).toBe(80);
      expect(state.getDimensions()).toEqual({ cols: 80, rows: 24 });

      term.dispose();
    });

    test("input marked as user input uses the producer text-input channel", async () => {
      const state = new FrameStateSource();
      state.onFrame(frameFixture());

      const term = await createIsolatedTerminal({ cols: 80, rows: 24, state });
      term.open(container);
      const text: string[] = [];
      const raw: string[] = [];
      term.onInputText((data) => text.push(data));
      term.onData((data) => raw.push(data));

      term.input("\x16\n", true);

      expect(text).toEqual(["\x16\n"]);
      expect(raw).toEqual([]);
      term.dispose();
    });
  });

  describe("Constructor", () => {
    test("rejects missing or contradictory backend configuration", () => {
      const state = new FrameStateSource();
      expect(() => new Terminal({} as never)).toThrow(/exactly one backend/);
      expect(
        () =>
          new Terminal({ state, engine: {} } as unknown as ConstructorParameters<
            typeof Terminal
          >[0]),
      ).toThrow(/exactly one backend/);
    });

    test("creates terminal with default size", async () => {
      const term = await createIsolatedTerminal();
      expect(term.cols).toBe(80);
      expect(term.rows).toBe(24);
      expect(term.backend).toBe("wasm");
      expect(term.supports("write")).toBe(true);
      expect(term.supports("clear")).toBe(true);
      expect(term.supports("reset")).toBe(true);
      expect(term.options.scrollback).toBe(10000);
      expect(term.options.autoFocus).toBe(true);
      expect(term.options.focusHighlight).toBe(false);
      term.dispose();
    });

    test("creates terminal with custom size", async () => {
      const term = await createIsolatedTerminal({ cols: 100, rows: 30 });
      expect(term.cols).toBe(100);
      expect(term.rows).toBe(30);
      expect(term.options.cols).toBe(100);
      expect(term.options.rows).toBe(30);
    });

    test("rejects unsafe runtime dimensions and numeric options", () => {
      const state = new FrameStateSource();

      expect(() => new Terminal({ state, cols: Number.POSITIVE_INFINITY } as never)).toThrow(
        /cols/,
      );
      expect(() => new Terminal({ state, rows: 24.5 } as never)).toThrow(/rows/);
      expect(() => new Terminal({ state, cols: 4_096, rows: 257 } as never)).toThrow(/at most/);
      expect(() => new Terminal({ state, smoothScrollDuration: Number.NaN } as never)).toThrow(
        /smoothScrollDuration/,
      );
    });

    test("rejects invalid live options without mutating the option view", () => {
      const term = new Terminal({ state: new FrameStateSource(), cols: 80, rows: 24 });

      expect(() => {
        term.options.cols = Number.POSITIVE_INFINITY;
      }).toThrow(/cols/);
      expect(() => {
        term.options.stemDarkening = 2;
      }).toThrow(/stemDarkening/);
      expect(() => {
        term.options.accessibilityLabel = "";
      }).toThrow(/accessibilityLabel/);
      expect(term.options.cols).toBe(80);
      expect(term.options.stemDarkening).toBe(0);
      expect(term.options.accessibilityLabel).toBe("Terminal input");
      expect(term.cols).toBe(80);
    });

    test("creates terminal with custom options", async () => {
      const term = await createIsolatedTerminal({
        cols: 120,
        rows: 40,
        scrollback: 5000,
        fontSize: 14,
        fontFamily: "Courier New",
      });
      expect(term.cols).toBe(120);
      expect(term.rows).toBe(40);
    });

    test("exposes a normalized backend-free option view", async () => {
      const term = await createIsolatedTerminal({
        transparentBackground: "#123456",
        autoFocus: false,
      });
      expect(term.options.transparentBackground).toBe("#123456");
      expect(term.options.autoFocus).toBe(false);
      expect("engine" in term.options).toBe(false);
      expect("state" in term.options).toBe(false);
      term.dispose();
    });
  });

  describe("Render source", () => {
    // Scheduled paints must read cells from the terminal's IStateSource (`terminal.state`), not
    // from the raw wasmTerm. On the producer path the wasmTerm is an empty local VT, so
    // rendering it produces a blank screen and blinking cursor while frame data sits unread in
    // the state source.
    test("render() is driven by terminal.state, not the raw wasmTerm", async () => {
      const renderSpy = vi.spyOn(CanvasRenderer.prototype, "render");
      try {
        const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
        term.open(container!);

        expect(renderSpy).toHaveBeenCalled();
        const firstArg = renderSpy.mock.calls[0]?.[0];
        expect(firstArg).toBe(term.state);
        expect(firstArg).not.toBe(term.wasmTerm);

        term.dispose();
      } finally {
        renderSpy.mockRestore();
      }
    });
  });

  describe("event-driven render scheduling", () => {
    test.each(["canvas", "webgpu"] as const)(
      "keeps %s independent by default when no GPU device is acquired",
      async (renderer) => {
        const raf = installManualAnimationFrames();
        const states = [new FrameStateSource(), new FrameStateSource()];
        const terms = states.map((state) => new Terminal({ state, renderer, autoFocus: false }));
        try {
          for (const term of terms) term.open(container);
          for (const term of terms) {
            if (term.renderer instanceof WebGPURenderer)
              expect(await term.renderer.ready).toBe(false);
          }
          for (const state of states) state.onFrame(frameFixture());
          expect(raf.pending).toBe(2);
        } finally {
          for (const term of terms) term.dispose();
          raf.restore();
        }
      },
    );

    test("transfers pending paints after GPU acquisition, respecting opt-out and disposal", async () => {
      const raf = installManualAnimationFrames();
      let resolveReady!: (ready: boolean) => void;
      const ready = new Promise<boolean>((resolve) => {
        resolveReady = resolve;
      });
      // Exercise the asynchronous acquisition boundary without a GPU in happy-dom.
      const acquire = vi
        .spyOn(WebGPUCells.prototype as unknown as { initialize(): Promise<boolean> }, "initialize")
        .mockReturnValue(ready);
      const states = Array.from({ length: 4 }, () => new FrameStateSource());
      const terms = states.map(
        (state, i) =>
          new Terminal({
            state,
            renderer: "webgpu",
            autoFocus: false,
            renderCoordinator: i === 2 ? false : undefined,
          }),
      );
      try {
        for (const term of terms) term.open(container);
        for (const state of states) state.onFrame(frameFixture());
        expect(raf.pending).toBe(4);
        const paints = terms.map((term) => vi.spyOn(term.renderer!, "render"));
        terms[3].dispose();
        expect(raf.pending).toBe(3);
        resolveReady(true);
        await ready;
        expect(raf.pending).toBe(2); // one shared callback plus the opted-out pane
        raf.flush(16);
        for (const paint of paints.slice(0, 3)) expect(paint).toHaveBeenCalledOnce();
        expect(paints[3]).not.toHaveBeenCalled();
        expect(raf.pending).toBe(0);
      } finally {
        for (const term of terms) term.dispose();
        acquire.mockRestore();
        vi.restoreAllMocks();
        raf.restore();
      }
    });

    test("applies ordered frames while a shared budget defers their paint", () => {
      const raf = installManualAnimationFrames();
      const coordinator = new RenderCoordinator({ frameBudgetMs: 1 });
      const states = [new FrameStateSource(2, 1), new FrameStateSource(2, 1)];
      const terms = states.map(
        (state) =>
          new Terminal({
            state,
            cols: 2,
            rows: 1,
            autoFocus: false,
            renderCoordinator: coordinator,
          }),
      );
      let clock = 0;
      const time = vi.spyOn(performance, "now").mockImplementation(() => clock);
      const resync = vi.fn();
      try {
        for (let i = 0; i < terms.length; i++) {
          states[i].onFrame(frameFixture());
          terms[i].setFocused(false);
          terms[i].open(container);
          states[i].onResyncRequest = resync;
        }
        const firstRender = terms[0].renderer!.render.bind(terms[0].renderer);
        vi.spyOn(terms[0].renderer!, "render").mockImplementation((...args) => {
          firstRender(...args);
          clock += 5;
        });
        const secondRender = vi.spyOn(terms[1].renderer!, "render");
        states[0].onFrame(frameFixture(2));
        states[1].onFrame(frameFixture(2, 0x43));
        expect(raf.pending).toBe(1);
        raf.flush(16);
        expect(secondRender).not.toHaveBeenCalled();
        expect(coordinator.getDiagnostics().pendingPaints).toBe(1);

        // A metadata-only incremental depends on the deferred frame's cells.
        states[1].onFrame({ ...frameFixture(3), payload: { Incremental: [] }, title: "latest" });
        expect(states[1].getLine(0)?.[0].codepoint).toBe(0x43);
        expect(secondRender).not.toHaveBeenCalled();
        raf.flush(32);
        expect(secondRender).toHaveBeenCalledOnce();
        expect(secondRender.mock.calls[0][0]).toBe(states[1]);
        expect(states[1].getTitle()).toBe("latest");
        expect(resync).not.toHaveBeenCalled();
        expect(raf.pending).toBe(0);
      } finally {
        for (const term of terms) term.dispose();
        vi.restoreAllMocks();
        time.mockRestore();
        raf.restore();
      }
    });

    test("cancels only the disposed pane's shared paint", () => {
      const raf = installManualAnimationFrames();
      const coordinator = new RenderCoordinator();
      const states = [new FrameStateSource(), new FrameStateSource()];
      const terms = states.map(
        (state) => new Terminal({ state, autoFocus: false, renderCoordinator: coordinator }),
      );
      try {
        for (const term of terms) term.open(container);
        const paint = vi.spyOn(terms[1].renderer!, "render");
        for (const state of states) state.onFrame(frameFixture());
        terms[0].dispose();
        expect(coordinator.getDiagnostics().pendingPaints).toBe(1);
        raf.flush(16);
        expect(paint).toHaveBeenCalledOnce();
        expect(raf.pending).toBe(0);
      } finally {
        for (const term of terms) term.dispose();
        vi.restoreAllMocks();
        raf.restore();
      }
    });

    test("supports independent scheduling and freezes coordinator selection at open", () => {
      const raf = installManualAnimationFrames();
      const states = [new FrameStateSource(), new FrameStateSource()];
      const terms = states.map(
        (state) => new Terminal({ state, autoFocus: false, renderCoordinator: false }),
      );
      try {
        for (const term of terms) term.open(container);
        for (const state of states) state.onFrame(frameFixture());
        expect(raf.pending).toBe(2);
        expect(() => {
          terms[0].options.renderCoordinator = new RenderCoordinator();
        }).toThrow(/selected at open/);
        expect(terms[0].options.renderCoordinator).toBe(false);
      } finally {
        for (const term of terms) term.dispose();
        raf.restore();
      }
    });

    test("rejects a source with no render invalidation event", async () => {
      const state = new FrameStateSource();
      Object.defineProperty(state, "onRenderInvalidated", { value: undefined });
      const term = await createIsolatedTerminal({ state, autoFocus: false });

      expect(() => term.open(container!)).toThrow(/must implement onRenderInvalidated/);
      expect(term.element).toBeUndefined();
      expect(term.hostElement).toBeUndefined();
      expect(container!.querySelector("[data-termsplit-terminal-root]")).toBeNull();
      term.dispose();
    });

    test("is idle after open and coalesces source plus renderer invalidations", async () => {
      const raf = installManualAnimationFrames();
      const renderSpy = vi.spyOn(CanvasRenderer.prototype, "render");
      const state = new FrameStateSource();
      state.onFrame(frameFixture());
      let term: Terminal | undefined;
      try {
        term = await createIsolatedTerminal({ cols: 80, rows: 24, state });
        term.setFocused(false); // construction-time setter invalidation is consumed by open()
        term.open(container!);

        // open() paints synchronously, then retains no idle animation frame.
        expect(renderSpy).toHaveBeenCalledTimes(1);
        expect(raf.pending).toBe(0);

        // Two committed frames and renderer-owned hover state still produce
        // exactly one scheduled paint.
        state.onFrame(frameFixture(2, 0x43));
        state.onFrame(frameFixture(3, 0x44));
        term.renderer!.setHoveredHyperlinkId(7);
        expect(renderSpy).toHaveBeenCalledTimes(1);
        expect(raf.pending).toBe(1);

        raf.flush(16);
        expect(renderSpy).toHaveBeenCalledTimes(2);
        expect(raf.pending).toBe(0);

        // Advancing time without another invalidation does no work.
        raf.flush(32);
        expect(renderSpy).toHaveBeenCalledTimes(2);
      } finally {
        term?.dispose();
        renderSpy.mockRestore();
        raf.restore();
      }
    });

    test("selection drag and clear request coalesced paints before mouseup", async () => {
      const raf = installManualAnimationFrames();
      const renderSpy = vi.spyOn(CanvasRenderer.prototype, "render");
      const state = new FrameStateSource();
      state.onFrame(frameFixture());
      let term: Terminal | undefined;
      try {
        term = await createIsolatedTerminal({ state, autoFocus: false });
        term.open(container!);
        const canvas = term.renderer!.getCanvas();
        Object.defineProperty(canvas, "clientHeight", { configurable: true, value: 200 });
        const mouseEvent = (type: "mousedown" | "mousemove", offsetX: number): MouseEvent => {
          const event = new MouseEvent(type, {
            button: 0,
            buttons: type === "mousemove" ? 1 : 0,
            bubbles: true,
            cancelable: true,
          });
          Object.defineProperty(event, "offsetX", { value: offsetX });
          Object.defineProperty(event, "offsetY", { value: 100 });
          return event;
        };

        canvas.dispatchEvent(mouseEvent("mousedown", 1));
        canvas.dispatchEvent(mouseEvent("mousemove", 10));
        canvas.dispatchEvent(mouseEvent("mousemove", 15));

        expect(term.hasSelection()).toBe(true);
        expect(renderSpy).toHaveBeenCalledTimes(1);
        expect(raf.pending).toBe(1);

        raf.flush(16);
        expect(renderSpy).toHaveBeenCalledTimes(2);
        expect(raf.pending).toBe(0);

        document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
        expect(raf.pending).toBe(0);

        term.clearSelection();
        expect(raf.pending).toBe(1);
        raf.flush(32);
        expect(renderSpy).toHaveBeenCalledTimes(3);
        expect(raf.pending).toBe(0);
      } finally {
        term?.dispose();
        renderSpy.mockRestore();
        raf.restore();
      }
    });

    // One transient render failure waits for the next real invalidation. It
    // must recover without either freezing permanently or spinning at 60 Hz.
    test("retries a failed scheduled paint on the next invalidation", async () => {
      const raf = installManualAnimationFrames();
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      let threwInScheduledPaint = false;
      const renderSpy = vi.spyOn(CanvasRenderer.prototype, "render").mockImplementation(((
        _state: unknown,
        fullRedraw: boolean,
      ) => {
        if (fullRedraw === false && !threwInScheduledPaint) {
          threwInScheduledPaint = true;
          throw new Error("render boom");
        }
      }) as never);
      const state = new FrameStateSource();
      state.onFrame(frameFixture());
      let term: Terminal | undefined;
      try {
        term = await createIsolatedTerminal({ cols: 80, rows: 24, state });
        term.open(container!);

        state.onFrame(frameFixture(2, 0x43));
        raf.flush(16);
        expect(threwInScheduledPaint).toBe(true);
        expect(errSpy).toHaveBeenCalledOnce();
        expect(raf.pending).toBe(0);

        state.onFrame(frameFixture(3, 0x44));
        expect(raf.pending).toBe(1);
        raf.flush(32);
        expect(renderSpy).toHaveBeenCalledTimes(3); // initial, failed, recovered
        expect(renderSpy.mock.calls[2]?.[1]).toBe(true);
        expect(raf.pending).toBe(0);
      } finally {
        term?.dispose();
        renderSpy.mockRestore();
        errSpy.mockRestore();
        raf.restore();
      }
    });

    test("pauses while hidden or offscreen and full-repaints once on return", async () => {
      const raf = installManualAnimationFrames();
      let observerCallback: IntersectionObserverCallback | undefined;
      let observerInstance: FakeIntersectionObserver | undefined;
      let resizeCallback: ResizeObserverCallback | undefined;
      let resizeInstance: FakeResizeObserver | undefined;
      class FakeIntersectionObserver {
        readonly root = null;
        readonly rootMargin = "0px";
        readonly thresholds = [0];
        readonly disconnect = vi.fn();
        readonly observe = vi.fn();
        readonly takeRecords = vi.fn(() => [] as IntersectionObserverEntry[]);
        readonly unobserve = vi.fn();

        constructor(callback: IntersectionObserverCallback) {
          observerCallback = callback;
          observerInstance = this;
        }
      }
      class FakeResizeObserver {
        readonly disconnect = vi.fn();
        readonly observe = vi.fn();
        readonly unobserve = vi.fn();

        constructor(callback: ResizeObserverCallback) {
          resizeCallback = callback;
          resizeInstance = this;
        }
      }
      const originalObserver = Object.getOwnPropertyDescriptor(window, "IntersectionObserver");
      const originalResizeObserver = Object.getOwnPropertyDescriptor(window, "ResizeObserver");
      Object.defineProperty(window, "IntersectionObserver", {
        configurable: true,
        writable: true,
        value: FakeIntersectionObserver,
      });
      Object.defineProperty(window, "ResizeObserver", {
        configurable: true,
        writable: true,
        value: FakeResizeObserver,
      });

      const renderSpy = vi.spyOn(CanvasRenderer.prototype, "render");
      const visibilitySpy = vi.spyOn(CanvasRenderer.prototype, "setRenderVisible");
      const state = new FrameStateSource();
      state.onFrame(frameFixture());
      let term: Terminal | undefined;
      try {
        term = await createIsolatedTerminal({ cols: 80, rows: 24, state });
        term.open(container!);

        const emitVisibility = (...changes: boolean[]) => {
          observerCallback!(
            changes.map(
              (visible) =>
                ({
                  target: container,
                  isIntersecting: visible,
                  intersectionRatio: visible ? 1 : 0,
                }) as IntersectionObserverEntry,
            ),
            observerInstance as unknown as IntersectionObserver,
          );
        };
        const emitLayout = (width: number, height: number) => {
          resizeCallback!(
            [
              {
                target: container,
                contentRect: { width, height },
              } as ResizeObserverEntry,
            ],
            resizeInstance as unknown as ResizeObserver,
          );
        };

        emitVisibility(false);
        expect(visibilitySpy).toHaveBeenLastCalledWith(false);
        state.onFrame(frameFixture(2, 0x43));
        state.onFrame(frameFixture(3, 0x44));
        expect(raf.pending).toBe(0);
        expect(renderSpy).toHaveBeenCalledTimes(1);

        emitVisibility(true);
        expect(visibilitySpy).toHaveBeenLastCalledWith(true);
        expect(raf.pending).toBe(1);
        raf.flush(16);
        expect(renderSpy).toHaveBeenCalledTimes(2);
        expect(renderSpy.mock.calls[1]?.[1]).toBe(true);
        expect(raf.pending).toBe(0);

        emitLayout(0, 0);
        expect(visibilitySpy).toHaveBeenLastCalledWith(false);
        state.onFrame(frameFixture(4, 0x45));
        expect(raf.pending).toBe(0);
        expect(renderSpy).toHaveBeenCalledTimes(2);

        emitLayout(800, 600);
        expect(visibilitySpy).toHaveBeenLastCalledWith(true);
        expect(raf.pending).toBe(1);
        raf.flush(32);
        expect(renderSpy).toHaveBeenCalledTimes(3);
        expect(renderSpy.mock.calls[2]?.[1]).toBe(true);
        expect(raf.pending).toBe(0);

        term.setRenderVisible(false);
        expect(visibilitySpy).toHaveBeenLastCalledWith(false);
        state.onFrame(frameFixture(5, 0x46));
        emitVisibility(true);
        emitLayout(800, 600);
        term.setFocused(true);
        expect(raf.pending).toBe(0);
        expect(visibilitySpy).toHaveBeenLastCalledWith(false);
        term.setRenderVisible(true);
        term.setRenderVisible(true);
        expect(raf.pending).toBe(1);
        raf.flush(48);
        expect(renderSpy).toHaveBeenCalledTimes(4);
        expect(renderSpy.mock.calls[3]?.[1]).toBe(true);

        // A quick scroll can deliver both changes at once, the oldest first.
        emitVisibility(false, true);
        expect(visibilitySpy).toHaveBeenLastCalledWith(true);
        state.onFrame(frameFixture(6, 0x47));
        raf.flush(64);
        expect(renderSpy).toHaveBeenCalledTimes(5);
      } finally {
        term?.dispose();
        renderSpy.mockRestore();
        visibilitySpy.mockRestore();
        raf.restore();
        if (originalObserver) {
          Object.defineProperty(window, "IntersectionObserver", originalObserver);
        } else {
          delete (window as unknown as Record<string, unknown>).IntersectionObserver;
        }
        if (originalResizeObserver) {
          Object.defineProperty(window, "ResizeObserver", originalResizeObserver);
        } else {
          delete (window as unknown as Record<string, unknown>).ResizeObserver;
        }
      }
    });

    test("host can hide a terminal before open and resume the latest frame", async () => {
      const raf = installManualAnimationFrames();
      const renderSpy = vi.spyOn(CanvasRenderer.prototype, "render");
      const state = new FrameStateSource();
      state.onFrame(frameFixture());
      const term = await createIsolatedTerminal({ cols: 80, rows: 24, state });
      try {
        term.setRenderVisible(false);
        term.open(container!);
        state.onFrame(frameFixture(2, 0x43));
        expect(renderSpy).not.toHaveBeenCalled();
        expect(raf.pending).toBe(0);
        term.setRenderVisible(true);
        raf.flush(16);
        expect(renderSpy).toHaveBeenCalledOnce();
        expect(renderSpy.mock.calls[0]?.[1]).toBe(true);
        state.onFrame(frameFixture(3, 0x44));
        expect(raf.pending).toBe(1);
        term.setRenderVisible(false);
        expect(raf.pending).toBe(0);
        term.dispose();
        expect(() => term.setRenderVisible(true)).not.toThrow();
        expect(raf.pending).toBe(0);
      } finally {
        term.dispose();
        renderSpy.mockRestore();
        raf.restore();
      }
    });

    test("cursor blink schedules only the tick's paint", async () => {
      const raf = installManualAnimationFrames();
      let blinkTick: (() => void) | undefined;
      const intervalSpy = vi.spyOn(window, "setInterval").mockImplementation(((handler) => {
        if (typeof handler === "function") blinkTick = () => handler();
        return 101;
      }) as typeof window.setInterval);
      const clearIntervalSpy = vi.spyOn(window, "clearInterval").mockImplementation(() => {});
      const renderSpy = vi.spyOn(CanvasRenderer.prototype, "render");
      const state = new FrameStateSource();
      state.onFrame(frameFixture(1, 0x41, true));
      let term: Terminal | undefined;
      try {
        term = await createIsolatedTerminal({ cols: 80, rows: 24, state });
        term.open(container!);
        expect(blinkTick).toBeDefined();
        expect(raf.pending).toBe(0);

        blinkTick!();
        expect(raf.pending).toBe(1);
        raf.flush(530);
        expect(renderSpy).toHaveBeenCalledTimes(2);
        expect(raf.pending).toBe(0);
      } finally {
        term?.dispose();
        renderSpy.mockRestore();
        clearIntervalSpy.mockRestore();
        intervalSpy.mockRestore();
        raf.restore();
      }
    });
  });

  describe("Lifecycle", () => {
    test("terminal is not open before open() is called", async () => {
      const term = await createIsolatedTerminal();
      expect(() => term.write("test")).toThrow("Terminal must be opened");
    });

    test("can be disposed without being opened", async () => {
      const term = await createIsolatedTerminal();
      expect(() => term.dispose()).not.toThrow();
    });

    test("cannot write after disposal", async () => {
      const term = await createIsolatedTerminal();
      term.open(container!);
      term.dispose();

      expect(() => term.write("test")).toThrow("Terminal has been disposed");
    });

    test("cannot open twice", async () => {
      const term = await createIsolatedTerminal();
      term.open(container!);

      // open() is synchronous and throws immediately
      expect(() => term.open(container!)).toThrow("already open");

      term.dispose();
    });

    test("cannot open after disposal", async () => {
      const term = await createIsolatedTerminal();
      term.dispose();

      // open() is synchronous and throws immediately
      expect(() => term.open(container!)).toThrow("has been disposed");
    });

    test("removes only the partial owned root after an open failure and can retry", () => {
      const state = new FrameStateSource(80, 24);
      const term = new Terminal({ state, autoFocus: false });
      const hostChild = document.createElement("span");
      container.appendChild(hostChild);
      container.setAttribute("role", "region");
      container.style.outline = "2px solid blue";
      const resize = vi.spyOn(CanvasRenderer.prototype, "resize").mockImplementationOnce(() => {
        throw new Error("synthetic canvas failure");
      });

      expect(() => term.open(container)).toThrow(/synthetic canvas failure/);
      expect(container.children).toHaveLength(1);
      expect(container.firstElementChild).toBe(hostChild);
      expect(container.getAttribute("role")).toBe("region");
      expect(container.style.outline).toBe("blue solid 2px");

      resize.mockRestore();
      expect(() => term.open(container)).not.toThrow();
      term.dispose();
    });

    test("exposes a search engine after open", async () => {
      const container = document.createElement("div");
      document.body.appendChild(container);
      const t = await createIsolatedTerminal({ cols: 80, rows: 24 });
      t.open(container);
      expect(t.search).toBeDefined();
      expect(typeof t.search.findNext).toBe("function");
      expect(typeof t.search.findPrevious).toBe("function");
      expect(typeof t.search.clearDecorations).toBe("function");
      expect(typeof t.search.onDidChangeResults).toBe("function");
      t.dispose();
      container.remove();
    });

    test("a match in the scrollback comes into view", async () => {
      const container = document.createElement("div");
      document.body.appendChild(container);
      const t = await createIsolatedTerminal({ cols: 20, rows: 4, scrollback: 100 });
      t.open(container);
      t.write(Array.from({ length: 30 }, (_, i) => `row${i}.`).join("\r\n"));
      t.search.findNext("row5.");
      const top = t.buffer.active.viewportY;
      expect(top).toBeLessThanOrEqual(5);
      expect(top + t.rows).toBeGreaterThan(5);
      t.dispose();
      container.remove();
    });
  });

  describe("Properties", () => {
    test("exposes cols and rows", async () => {
      const term = await createIsolatedTerminal({ cols: 90, rows: 25 });
      expect(term.cols).toBe(90);
      expect(term.rows).toBe(25);
    });

    test("exposes element after open", async () => {
      const term = await createIsolatedTerminal();
      expect(term.element).toBeUndefined();

      term.open(container!);
      expect(term.element?.parentElement).toBe(container);
      expect(term.element?.dataset.termsplitTerminalRoot).toBe("");

      term.dispose();
    });
  });

  describe("Events", () => {
    test("onData event exists", async () => {
      const term = await createIsolatedTerminal();
      expect(typeof term.onData).toBe("function");
    });

    test("onResize event exists", async () => {
      const term = await createIsolatedTerminal();
      expect(typeof term.onResize).toBe("function");
    });

    test("onBell event exists", async () => {
      const term = await createIsolatedTerminal();
      expect(typeof term.onBell).toBe("function");
    });

    test("onData can register listeners", async () => {
      const term = await createIsolatedTerminal();
      const disposable = term.onData((data) => {});
      expect(typeof disposable.dispose).toBe("function");
      disposable.dispose();
    });

    test("drains every WASM response chunk generated by one write", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container!);
      const responses: string[] = [];
      term.onData((data) => responses.push(data));

      term.write("\x1b[5n".repeat(100));

      expect(responses.length).toBeGreaterThan(1);
      expect(responses.join("")).toBe("\x1b[0n".repeat(100));
      expect(term.wasmTerm?.hasResponse()).toBe(false);
      term.dispose();
    });

    test("a write gets all its replies, however many it asks for", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container!);
      let responses = "";
      term.onData((data) => {
        responses += data;
      });
      for (const [query, count] of [
        ["\x1b[6n", 174_763],
        [`\x1b]10;${"?;".repeat(9)}?\x1b\\`, 20_000],
        ["\x1b]4;0;?;1;?\x07", 40_000],
        ["\x1b[>q", 60_000],
        ["\x1bP+q636F;;;;;;;;\x1b\\", 20_000],
      ] as const) {
        responses = "";
        term.write(query);
        const reply = responses;
        responses = "";
        term.write(query.repeat(count));
        expect(responses.length).toBe(reply.length * count);
      }
      term.dispose();
    });

    test("onResize fires when terminal is resized", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container!);

      let resizeEvent: { cols: number; rows: number } | null = null;
      term.onResize((e) => {
        resizeEvent = e;
      });

      term.resize(100, 30);

      expect(resizeEvent).not.toBeNull();
      expect(resizeEvent!.cols).toBe(100);
      expect(resizeEvent!.rows).toBe(30);

      term.dispose();
    });

    test("onBell fires on bell character", async () => {
      const term = await createIsolatedTerminal();
      term.open(container!);

      let bellFired = false;
      term.onBell(() => {
        bellFired = true;
      });

      term.write("\x07");

      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(bellFired).toBe(true);

      term.dispose();
    });

    test("isolates public listener failures and reports them through onListenerError", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const term = await createIsolatedTerminal({ autoFocus: false });
      term.open(container!);
      const failure = new Error("bell listener failed");
      const later = vi.fn();
      const reported: unknown[] = [];
      term.onListenerError((event) => reported.push(event));
      term.onBell(() => {
        throw failure;
      });
      term.onBell(later);

      try {
        expect(() => term.write("\x07")).not.toThrow();
        expect(later).toHaveBeenCalledOnce();
        expect(reported).toEqual([{ event: "bell", error: failure }]);
      } finally {
        term.dispose();
        errorSpy.mockRestore();
      }
    });
  });

  describe("Writing", () => {
    test("write() does not throw after open", async () => {
      const term = await createIsolatedTerminal();
      term.open(container!);

      expect(() => term.write("Hello, World!")).not.toThrow();

      term.dispose();
    });

    test("write() accepts string", async () => {
      const term = await createIsolatedTerminal();
      term.open(container!);

      expect(() => term.write("test string")).not.toThrow();

      term.dispose();
    });

    test("write() accepts Uint8Array", async () => {
      const term = await createIsolatedTerminal();
      term.open(container!);

      const data = new TextEncoder().encode("test");
      expect(() => term.write(data)).not.toThrow();

      term.dispose();
    });

    test("writeln() adds newline", async () => {
      const term = await createIsolatedTerminal();
      term.open(container!);

      expect(() => term.writeln("test line")).not.toThrow();

      term.dispose();
    });
  });

  describe("Resizing", () => {
    test("resize() updates dimensions", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container!);

      term.resize(100, 30);

      expect(term.cols).toBe(100);
      expect(term.rows).toBe(30);
      expect(term.options.cols).toBe(100);
      expect(term.options.rows).toBe(30);

      term.dispose();
    });

    test("resize() with same dimensions is no-op", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container!);

      let resizeCount = 0;
      term.onResize(() => resizeCount++);

      term.resize(80, 24);

      expect(resizeCount).toBe(0);

      term.dispose();
    });

    test("resize() throws if not open", async () => {
      const term = await createIsolatedTerminal();
      expect(() => term.resize(100, 30)).toThrow("must be opened");
    });
  });

  describe("Control Methods", () => {
    test("clear() does not throw", async () => {
      const term = await createIsolatedTerminal();
      term.open(container!);

      expect(() => term.clear()).not.toThrow();

      term.dispose();
    });

    test("reset() does not throw", async () => {
      const term = await createIsolatedTerminal();
      term.open(container!);

      expect(() => term.reset()).not.toThrow();

      term.dispose();
    });

    test("focus() does not throw", async () => {
      const term = await createIsolatedTerminal();
      term.open(container!);

      expect(() => term.focus()).not.toThrow();

      term.dispose();
    });

    test("focus() before open does not throw", async () => {
      const term = await createIsolatedTerminal();
      expect(() => term.focus()).not.toThrow();
    });

    test("focusInput() focuses the hidden textarea", () => {
      const state = new FrameStateSource(80, 24);
      const term = new Terminal({ autoFocus: false, state });
      term.open(container!);

      term.focusInput();

      expect(document.activeElement).toBe(term.textarea);
      term.dispose();
    });

    test("focusInput() before open does not throw", () => {
      const term = new Terminal({ state: new FrameStateSource() });
      expect(() => term.focusInput()).not.toThrow();
    });
  });

  describe("Addons", () => {
    test("loadAddon() accepts addon", async () => {
      const term = await createIsolatedTerminal();
      term.open(container!);

      const mockAddon = {
        activate: (terminal: any) => {},
        dispose: () => {},
      };

      expect(() => term.loadAddon(mockAddon)).not.toThrow();

      term.dispose();
    });

    test("loadAddon() calls activate", async () => {
      const term = await createIsolatedTerminal();
      term.open(container!);

      let activateCalled = false;
      const mockAddon = {
        activate: (terminal: any) => {
          activateCalled = true;
        },
        dispose: () => {},
      };

      term.loadAddon(mockAddon);

      expect(activateCalled).toBe(true);

      term.dispose();
    });

    test("cleans up an addon whose activation fails without registering it", async () => {
      const term = await createIsolatedTerminal();
      const dispose = vi.fn();

      expect(() =>
        term.loadAddon({
          activate: () => {
            throw new Error("activation failed");
          },
          dispose,
        }),
      ).toThrow("activation failed");
      expect(dispose).toHaveBeenCalledOnce();

      term.dispose();
      expect(dispose).toHaveBeenCalledOnce();
    });

    test("dispose() calls addon dispose", async () => {
      const term = await createIsolatedTerminal();
      term.open(container!);

      let disposeCalled = false;
      const mockAddon = {
        activate: (terminal: any) => {},
        dispose: () => {
          disposeCalled = true;
        },
      };

      term.loadAddon(mockAddon);
      term.dispose();

      expect(disposeCalled).toBe(true);
    });

    test("completes teardown and aggregates errors when an addon throws", async () => {
      const term = await createIsolatedTerminal({ autoFocus: false });
      term.open(container!);
      const laterDispose = vi.fn();
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      term.loadAddon({
        activate: () => {},
        dispose: () => {
          throw new Error("addon cleanup failed");
        },
      });
      term.loadAddon({ activate: () => {}, dispose: laterDispose });

      try {
        expect(() => term.dispose()).not.toThrow();
        expect(laterDispose).toHaveBeenCalledOnce();
        expect(term.disposed).toBe(true);
        expect(term.lastDisposalErrors).toHaveLength(1);
        expect(term.element).toBeUndefined();
        expect(term.hostElement).toBeUndefined();
        expect(term.textarea).toBeUndefined();
        expect(container!.querySelector("[data-termsplit-terminal-root]")).toBeNull();
        expect(() => term.disposeOrThrow()).toThrow(AggregateError);
        expect(() => term.dispose()).not.toThrow();
      } finally {
        errorSpy.mockRestore();
      }
    });
  });

  describe("default addons", () => {
    test("search and link addons are loaded by default", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container!);

      expect(term.search).toBeDefined();
      expect(typeof term.search.findNext).toBe("function");
      expect(() =>
        term.registerLinkProvider({ provideLinks: (_y, cb) => cb(undefined) }),
      ).not.toThrow();

      term.dispose();
    });

    test("search and link addons can be opted out via disableDefaultAddons", async () => {
      const engine = await (await import("./vt-engine")).VtEngine.load();
      const term = new (await import("./terminal")).Terminal({
        cols: 80,
        rows: 24,
        engine,
        disableDefaultAddons: ["search", "links"],
      });
      term.open(container!);

      expect(() => term.search).toThrow(/disabled/);
      expect(() => term.registerLinkProvider({ provideLinks: (_y, cb) => cb(undefined) })).toThrow(
        /disabled/,
      );

      term.dispose();
    });

    test("a manually loaded addon (after opting out) wires term.search + registerLinkProvider", async () => {
      const engine = await (await import("./vt-engine")).VtEngine.load();
      const { Terminal } = await import("./terminal");
      const { SearchAddon } = await import("./addons/search-addon");
      const { LinkAddon } = await import("./addons/link-addon");
      const term = new Terminal({
        cols: 80,
        rows: 24,
        engine,
        disableDefaultAddons: ["search", "links"],
      });
      term.open(container!);

      // Defaults are absent before the manual load.
      expect(() => term.search).toThrow(/disabled/);

      term.loadAddon(new SearchAddon());
      term.loadAddon(new LinkAddon());

      // The convenience accessors resolve to the manually-loaded addons.
      expect(typeof term.search.findNext).toBe("function");
      expect(() =>
        term.registerLinkProvider({ provideLinks: (_y, cb) => cb(undefined) }),
      ).not.toThrow();

      term.dispose();
    });
  });

  describe("Integration", () => {
    test("can write ANSI sequences", async () => {
      const term = await createIsolatedTerminal();
      term.open(container!);

      expect(() => term.write("\x1b[1;31mRed bold text\x1b[0m")).not.toThrow();
      expect(() => term.write("\x1b[32mGreen\x1b[0m")).not.toThrow();
      expect(() => term.write("\x1b[2J\x1b[H")).not.toThrow(); // Clear and home

      term.dispose();
    });

    test("can handle cursor movement sequences", async () => {
      const term = await createIsolatedTerminal();
      term.open(container!);

      expect(() => term.write("\x1b[5;10H")).not.toThrow();
      expect(() => term.write("\x1b[2A")).not.toThrow();
      expect(() => term.write("\x1b[3B")).not.toThrow();

      term.dispose();
    });

    test("multiple write calls work", async () => {
      const term = await createIsolatedTerminal();
      term.open(container!);

      expect(() => {
        term.write("Line 1\r\n");
        term.write("Line 2\r\n");
        term.write("Line 3\r\n");
      }).not.toThrow();

      term.dispose();
    });
  });

  describe("Disposal", () => {
    test("dispose() can be called multiple times", async () => {
      const term = await createIsolatedTerminal();
      term.open(container!);

      term.dispose();
      expect(() => term.dispose()).not.toThrow();
    });

    test("dispose() cleans up canvas element", async () => {
      const term = await createIsolatedTerminal();
      term.open(container!);

      const initialChildCount = container.children.length;
      expect(initialChildCount).toBeGreaterThan(0);

      term.dispose();

      const finalChildCount = container.children.length;
      expect(finalChildCount).toBe(0);
    });
  });

  describe("Focus", () => {
    test("setFocused() forwards to the renderer after open", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container!);

      const renderer = (term as unknown as { renderer: CanvasRenderer }).renderer;
      const spy = vi.spyOn(renderer, "setFocused");

      term.setFocused(false);
      expect(spy).toHaveBeenCalledWith(false);

      term.setFocused(true);
      expect(spy).toHaveBeenCalledWith(true);

      spy.mockRestore();
      term.dispose();
    });

    test("setFocused(false) immediately hides an active scrollbar", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container!);

      const raf = installManualAnimationFrames();
      const renderer = (term as unknown as { renderer: CanvasRenderer }).renderer;
      const renderSpy = vi.spyOn(renderer, "render");
      const internals = term as unknown as {
        scrollbarVisible: boolean;
        scrollbarOpacity: number;
      };
      try {
        internals.scrollbarVisible = true;
        internals.scrollbarOpacity = 1;

        term.setFocused(false);

        expect(internals.scrollbarVisible).toBe(false);
        expect(internals.scrollbarOpacity).toBe(0);
        expect(renderSpy).not.toHaveBeenCalled();
        expect(raf.pending).toBe(1);

        raf.flush(16);
        expect(renderSpy).toHaveBeenCalledWith(
          expect.anything(),
          false,
          term.getViewportY(),
          expect.anything(),
          0,
        );
      } finally {
        term.dispose();
        renderSpy.mockRestore();
        raf.restore();
      }
    });

    test("focus state set before open is applied to the renderer on open", async () => {
      const spy = vi.spyOn(CanvasRenderer.prototype, "setFocused");
      try {
        const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
        term.setFocused(false); // before open(): renderer doesn't exist yet
        term.open(container!);

        expect(spy).toHaveBeenCalledWith(false);
        term.dispose();
      } finally {
        spy.mockRestore();
      }
    });

    test("setFocused() before open does not throw", async () => {
      const term = await createIsolatedTerminal();
      expect(() => term.setFocused(false)).not.toThrow();
      term.dispose();
    });
  });

  describe("focus reporting (DECSET 1004)", () => {
    let focusContainer: HTMLElement;

    beforeEach(() => {
      focusContainer = document.createElement("div");
      document.body.appendChild(focusContainer);
    });

    afterEach(() => {
      focusContainer.parentNode?.removeChild(focusContainer);
    });

    const focusFrame = (modes: number): FrameUpdate => ({
      sequence: 1,
      payload: { Full: [{ cells: [], wrapped: false }] },
      cursor: { x: 0, y: 0, visible: true, blinking: false, shape: "Block" },
      modes,
      hyperlinks: [],
    });

    // Create WITHOUT opening, so a test can subscribe BEFORE open()'s
    // auto-focus fires — the only way to prove the open-time phantom is suppressed.
    async function makeFocusTerm(
      modes: number,
      options: { autoFocus?: boolean; focusHighlight?: boolean } = {},
    ): Promise<Terminal> {
      const state = new FrameStateSource();
      state.onFrame(focusFrame(modes));
      return createIsolatedTerminal({ cols: 80, rows: 24, state, autoFocus: false, ...options });
    }

    // Bubbling focusin/focusout dispatched on the hidden textarea — the element
    // the canvas mousedown handler focuses in real use.
    const dispatchOnTextarea = (term: Terminal, type: "focusin" | "focusout") => {
      term.textarea?.dispatchEvent(new FocusEvent(type, { bubbles: true }));
    };

    test("suppresses ONLY the phantom focusin from open()'s auto-focus", async () => {
      const term = await makeFocusTerm(0b100, { autoFocus: true }); // FOCUS_EVENTS
      const data = collectControlStrings(term); // subscribe BEFORE open()
      term.open(focusContainer); // auto-focus -> focusin -> swallowed by the armed flag
      expect(data).toEqual([]); // proves the open-time phantom ESC[I was suppressed

      // A subsequent real focusin reports normally (flag was disarmed after open()).
      dispatchOnTextarea(term, "focusin");
      expect(data).toEqual(["\x1b[I"]);
      term.dispose();
    });

    test("emits ESC[I on focusin and ESC[O on focusout when 1004 is on", async () => {
      const term = await makeFocusTerm(0b100);
      term.open(focusContainer); // auto-focus suppressed internally
      const data = collectControlStrings(term); // subscribe after open; flag already disarmed
      dispatchOnTextarea(term, "focusin");
      dispatchOnTextarea(term, "focusout");
      expect(data).toEqual(["\x1b[I", "\x1b[O"]);
      term.dispose();
    });

    test("focus()'s delayed retry does not steal focus moved elsewhere", async () => {
      const sentinel = document.createElement("button");
      document.body.appendChild(sentinel);

      const term = await makeFocusTerm(0);
      term.open(focusContainer);
      term.focus();
      expect(document.activeElement).toBe(term.textarea);

      // The embedder moves focus within the same task; the settled-DOM retry
      // must respect that instead of stealing it back.
      sentinel.focus();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(document.activeElement).toBe(sentinel);

      term.dispose();
      sentinel.remove();
    });

    test("suppression covers a delayed auto-focus retry after a dropped sync focus", async () => {
      // Simulate a browser dropping the synchronous focus (DOM not settled):
      // the first focus() call no-ops, focus()'s delayed retry then lands
      // (the spy falls back to the real implementation after the once-mock).
      const focusSpy = vi
        .spyOn(HTMLTextAreaElement.prototype, "focus")
        .mockImplementationOnce(() => {});
      try {
        const term = await makeFocusTerm(0b100, { autoFocus: true }); // FOCUS_EVENTS
        const data = collectControlStrings(term); // subscribe BEFORE open()
        term.open(focusContainer);
        expect(data).toEqual([]); // sync attempt dropped -> nothing to report yet

        await new Promise((resolve) => setTimeout(resolve, 0)); // retry + disarm timers
        expect(document.activeElement).toBe(term.textarea);
        expect(data).toEqual([]); // the retry's focusin was still swallowed

        // Suppression is disarmed afterwards: a real focusin reports normally.
        dispatchOnTextarea(term, "focusin");
        expect(data).toEqual(["\x1b[I"]);
        term.dispose();
      } finally {
        focusSpy.mockRestore();
      }
    });

    test("does not steal DOM focus when autoFocus is false", async () => {
      const sentinel = document.createElement("button");
      document.body.appendChild(sentinel);
      sentinel.focus();

      const term = await makeFocusTerm(0);
      term.open(focusContainer);
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(document.activeElement).toBe(sentinel);

      term.focus();
      expect(document.activeElement).toBe(term.textarea);
      expect(term.options.focusHighlight).toBe(false);
      expect(term.element?.hasAttribute("data-termsplit-terminal-focused")).toBe(true);
      expect(term.element?.hasAttribute("data-termsplit-terminal-focus-highlight")).toBe(false);
      expect(term.element?.style.outline).toBe("");

      term.blur();
      expect(term.element?.hasAttribute("data-termsplit-terminal-focused")).toBe(false);

      term.dispose();
      sentinel.remove();
    });

    test("supports an opt-in focus highlight with live API toggling and CSS hooks", async () => {
      const term = await makeFocusTerm(0, { focusHighlight: true });
      term.open(focusContainer);
      const root = term.element!;

      expect(root.hasAttribute("data-termsplit-terminal-focus-highlight")).toBe(true);
      expect(root.hasAttribute("data-termsplit-terminal-focused")).toBe(false);
      expect(root.style.outline).toBe("");

      term.focus();
      expect(root.hasAttribute("data-termsplit-terminal-focused")).toBe(true);
      expect(root.style.outlineWidth).toBe("2px");
      expect(root.style.outlineOffset).toBe("-2px");

      term.setFocusHighlight(false);
      expect(term.options.focusHighlight).toBe(false);
      expect(root.hasAttribute("data-termsplit-terminal-focus-highlight")).toBe(false);
      expect(root.hasAttribute("data-termsplit-terminal-focused")).toBe(true);
      expect(root.style.outline).toBe("");

      root.style.setProperty("--termsplit-terminal-focus-outline", "4px dotted hotpink");
      root.style.setProperty("--termsplit-terminal-focus-outline-offset", "-4px");
      term.options.focusHighlight = true;
      expect(root.hasAttribute("data-termsplit-terminal-focus-highlight")).toBe(true);
      expect(root.style.outlineWidth).toBe("4px");
      expect(root.style.outlineStyle).toBe("dotted");
      expect(root.style.outlineOffset).toBe("-4px");

      term.blur();
      expect(root.hasAttribute("data-termsplit-terminal-focused")).toBe(false);
      expect(root.style.outline).toBe("");

      term.dispose();
    });

    test("does not emit focus reports when 1004 is off", async () => {
      const term = await makeFocusTerm(0);
      term.open(focusContainer);
      const data = collectControlStrings(term);
      dispatchOnTextarea(term, "focusin");
      dispatchOnTextarea(term, "focusout");
      dispatchOnTextarea(term, "focusin");
      expect(data).toEqual([]);
      term.dispose();
    });

    test("keeps WASM control reports on the xterm-compatible onData event", async () => {
      const term = await createIsolatedTerminal({ autoFocus: false });
      term.open(focusContainer);
      term.write("\x1b[?1004h");
      const data: string[] = [];
      const controlData: Uint8Array[] = [];
      term.onData((report) => data.push(report));
      term.onControlData((report) => controlData.push(report));

      dispatchOnTextarea(term, "focusin");

      expect(data).toEqual(["\x1b[I"]);
      expect(controlData).toEqual([]);
      term.dispose();
    });
  });
});

describe("link hover row mapping", () => {
  let container: HTMLElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    if (container?.parentNode) {
      container.parentNode.removeChild(container);
      container = null!;
    }
  });

  test("hover maps alt-screen viewport row to a 0-based absolute row", async () => {
    const term = (await createIsolatedTerminal({ cols: 80, rows: 24 })) as any;
    term.open(container);

    const seen: number[] = [];
    // getLinkAt records the absolute row it was queried with. The hover logic lives in
    // LinkAddon, so stub the addon's detector.
    term.linkAddon.detector = {
      getLinkAt: (_x: number, row: number) => {
        seen.push(row);
        return Promise.resolve(undefined);
      },
      dispose: () => {},
    };
    // Alt screen: scrollback length is non-zero on the normal screen, but the alt buffer
    // is 0-based, so scrollbackLength must not be added here.
    term._state = {
      isAlternateScreen: () => true,
      getScrollbackLength: () => 50,
      getLine: (_y: number) => null,
      getScrollbackLine: (_o: number) => null,
    };
    // Renderer stub: fixed cell size + a no-op hovered-id setter. dispose() is
    // present so term.dispose() runs cleanupComponents to completion (otherwise
    // the document-level mouseup listener leaks into later tests).
    term.renderer = {
      charWidth: 10,
      charHeight: 20,
      gridSize: { cols: 80, rows: 24 },
      stripViewportY: null,
      setHoveredHyperlinkId: () => {},
      setHoveredLinkRange: () => {},
      clearHoveredLinkRange: () => {},
      dispose: () => {},
    };
    term.canvas = { getBoundingClientRect: () => ({ left: 0, top: 0 }) };
    // viewportY is 0 on the alt screen (nothing to scroll into).
    term.getViewportY = () => 0;

    // Mouse over viewport row 3 (y = 3 * charHeight + a bit). Call the addon's
    // (unthrottled) hover processor directly.
    term.linkAddon.processMouseMove({ clientX: 5, clientY: 3 * 20 + 5 } as MouseEvent);
    await Promise.resolve();

    // Absolute row must be the viewport row (3), NOT 50 + 3.
    expect(seen).toContain(3);
    expect(seen).not.toContain(53);

    term.dispose();
  });

  // ALT_SCREEN active + a nonzero NORMAL-screen scrollback total; OSC8 link on
  // alt-buffer screen row `row` (the alt buffer is 0-based, so absolute == row).
  function altScreenFrameWithLinkAtRow(row: number): FrameUpdate {
    const ALT_SCREEN = 1 << 0;
    const linkId = 9;
    const cell = (codepoint: number, hyperlink_id: number) => ({
      codepoint,
      fg: "Default" as const,
      bg: "Default" as const,
      flags: 0,
      width: 1,
      hyperlink_id,
      grapheme_idx: 0,
    });
    const rows = Array.from({ length: 24 }, (_, y) => ({
      cells:
        y === row
          ? // cols 0..5 carry the link id
            Array.from({ length: 6 }, () => cell(0x41, linkId))
          : [cell(0x20, 0)],
      wrapped: false,
    }));

    return {
      sequence: 1,
      payload: { Full: rows },
      cursor: { x: 0, y: 0, visible: true, blinking: false, shape: "Block" },
      modes: ALT_SCREEN,
      scrollback_total: 50,
      hyperlinks: [{ id: linkId, uri: "https://alt.example" }],
    };
  }

  // Drive the LinkAddon's (unthrottled) hover processor over cell (col,row) and
  // flush the async getLinkAt + setHoveredLinkRange chain.
  async function hoverCell(term: Terminal, col: number, row: number): Promise<void> {
    const t = term as unknown as {
      renderer: { charWidth: number; charHeight: number };
      linkAddon: { processMouseMove(e: MouseEvent): void };
    };
    const clientX = col * t.renderer.charWidth + 2;
    const clientY = row * t.renderer.charHeight + 2;
    t.linkAddon.processMouseMove({ clientX, clientY } as MouseEvent);
    // Flush the bounded per-provider scan + its hover continuation.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }

  test("alt-screen link hover maps setHoveredLinkRange to the on-screen row", async () => {
    const state = new FrameStateSource();
    state.onFrame(altScreenFrameWithLinkAtRow(3));
    const term = await createIsolatedTerminal({ cols: 80, rows: 24, state });
    term.open(container);
    const renderer = (term as unknown as { renderer: CanvasRenderer }).renderer;
    const spy = vi.spyOn(renderer, "setHoveredLinkRange");

    await hoverCell(term, 0, 3);

    expect(spy).toHaveBeenCalled();
    const range = spy.mock.calls.at(-1)![0];
    // viewportY = absoluteRow(3) - sb(0 on alt screen) + viewportY(0) = 3.
    // Using the raw normal-screen scrollback length here would give 3 - normalScrollback,
    // a negative row that hides the link.
    expect(range?.startY).toBe(3);
    expect(range?.endY).toBe(3);
    term.dispose();
  });

  test("custom multi-row link hover maps the whole range to viewport rows", async () => {
    const cell = (codepoint: number) => ({
      codepoint,
      fg: "Default" as const,
      bg: "Default" as const,
      flags: 0,
      width: 1,
      hyperlink_id: 0,
      grapheme_idx: 0,
    });
    const textRow = (text: string, wrapped = false) => ({
      cells: Array.from(text, (char) => cell(char.codePointAt(0)!)),
      wrapped,
    });
    const state = new FrameStateSource();
    state.onFrame({
      sequence: 1,
      payload: {
        Full: [
          textRow("error in src/superlong"),
          textRow("filename.ts here", true),
          ...Array.from({ length: 22 }, () => textRow("")),
        ],
      },
      cursor: { x: 0, y: 0, visible: true, blinking: false, shape: "Block" },
      modes: 0,
      scrollback_total: 0,
      hyperlinks: [],
    });
    const term = await createIsolatedTerminal({ cols: 80, rows: 24, state });
    term.open(container);
    term.registerLinkProvider({
      provideLinks(y, callback) {
        if (y !== 0 && y !== 1) return callback(undefined);
        callback([
          {
            text: "/repo/cwd/src/superlongfilename.ts",
            range: {
              start: { x: "error in ".length, y: 0 },
              end: { x: "filename.ts".length - 1, y: 1 },
            },
            activationTarget: { kind: "host" },
            activate: () => {},
          },
        ]);
      },
    });
    const renderer = (term as unknown as { renderer: CanvasRenderer }).renderer;
    const spy = vi.spyOn(renderer, "setHoveredLinkRange");
    const directLink = await (
      term as unknown as {
        linkAddon: { detector: { getLinkAt(x: number, y: number): Promise<unknown> } };
      }
    ).linkAddon.detector.getLinkAt("error in src/".length, 0);
    expect(directLink).toBeDefined();

    await hoverCell(term, "error in src/".length, 0);

    expect(spy).toHaveBeenCalled();
    expect(spy.mock.calls.at(-1)![0]).toEqual({
      startX: "error in ".length,
      startY: 0,
      endX: "filename.ts".length - 1,
      endY: 1,
    });

    await hoverCell(term, 0, 1);

    expect(spy.mock.calls.at(-1)![0]).toEqual({
      startX: "error in ".length,
      startY: 0,
      endX: "filename.ts".length - 1,
      endY: 1,
    });
    term.dispose();
  });

  // A multi-row link whose end falls off a viewport edge must clamp to the
  // continuation boundary. Top clip: startX/startY 0. Bottom clip: endX cols-1, endY rows-1.
  // The detector, state, and renderer are stubbed so the clamp math can be forced precisely;
  // scrollback 10 offsets the mapping.
  test("clamps a multi-row link clipped at the viewport top and bottom edges", async () => {
    const term = (await createIsolatedTerminal({ cols: 80, rows: 24 })) as any;
    term.open(container);

    const ranges: Array<unknown> = [];
    term._state = {
      isAlternateScreen: () => false,
      getScrollbackLength: () => 10,
      getDimensions: () => ({ cols: 80, rows: 24 }),
      getLine: () => null,
      getScrollbackLine: () => null,
    };
    term.renderer = {
      charWidth: 10,
      charHeight: 20,
      gridSize: { cols: 80, rows: 24 },
      stripViewportY: null,
      setHoveredHyperlinkId: () => {},
      setHoveredLinkRange: (r: unknown) => ranges.push(r),
      clearHoveredLinkRange: () => {},
      dispose: () => {},
    };
    term.canvas = { getBoundingClientRect: () => ({ left: 0, top: 0 }) };
    term.getViewportY = () => 0;

    const flush = async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    };

    // Top clip: link starts in history (abs y=5) and ends in the live screen
    // (abs y=11). startViewportY = 5 - 10 + 0 = -5 → startX/startY clamp to 0.
    term.linkAddon.detector = {
      isLinkCached: () => true,
      getLinkAt: () =>
        Promise.resolve({
          text: "x",
          range: { start: { x: 2, y: 5 }, end: { x: 8, y: 11 } },
          activate: () => {},
        }),
      dispose: () => {},
    };
    term.linkAddon.processMouseMove({ clientX: 25, clientY: 1 * 20 + 5 } as MouseEvent);
    await flush();
    expect(ranges.at(-1)).toEqual({ startX: 0, startY: 0, endX: 8, endY: 1 });

    // Bottom clip: link ends far below the viewport (abs y=40 → endViewportY=30)
    // → endX clamps to cols-1, endY to rows-1; the visible start keeps its x.
    term.linkAddon.detector = {
      isLinkCached: () => true,
      getLinkAt: () =>
        Promise.resolve({
          text: "y",
          range: { start: { x: 3, y: 11 }, end: { x: 8, y: 40 } },
          activate: () => {},
        }),
      dispose: () => {},
    };
    term.linkAddon.processMouseMove({ clientX: 35, clientY: 1 * 20 + 5 } as MouseEvent);
    await flush();
    expect(ranges.at(-1)).toEqual({ startX: 3, startY: 1, endX: 79, endY: 23 });

    term.dispose();
  });

  test("an applied frame invalidates cached link scans for its dirty rows", async () => {
    // In frame mode frames are the only content-change signal. Without the
    // onFrameApplied wiring, a row scanned for links keeps its stale result, even after
    // a resize reflows it.
    const cell = (codepoint: number) => ({
      codepoint,
      fg: "Default" as const,
      bg: "Default" as const,
      flags: 0,
      width: 1,
      hyperlink_id: 0,
      grapheme_idx: 0,
    });
    const textRow = (text: string, wrapped = false) => ({
      cells: Array.from(text, (ch) => cell(ch.codePointAt(0)!)),
      wrapped,
    });
    const baseFrame = (sequence: number, payload: unknown): FrameUpdate =>
      ({
        sequence,
        payload,
        cursor: { x: 0, y: 0, visible: true, blinking: false, shape: "Block" },
        modes: 0,
        scrollback_total: 0,
        hyperlinks: [],
      }) as unknown as FrameUpdate;

    const state = new FrameStateSource();
    state.onFrame(baseFrame(1, { Full: [textRow("first"), textRow("second")] }));
    const term = await createIsolatedTerminal({ cols: 80, rows: 24, state });
    term.open(container);

    const provideLinks = vi.fn((_y: number, cb: (links: undefined) => void) => cb(undefined));
    term.registerLinkProvider({ provideLinks });
    const detector = (
      term as unknown as {
        linkAddon: { detector: { getLinkAt(x: number, y: number): Promise<unknown> } };
      }
    ).linkAddon.detector;

    await detector.getLinkAt(0, 0);
    await detector.getLinkAt(0, 0);
    expect(provideLinks).toHaveBeenCalledTimes(1); // repeat hover served from cache

    // An incremental frame dirtying row 0 must force a rescan of that row.
    state.onFrame(baseFrame(2, { Incremental: [{ y: 0, ...textRow("redrawn") }] }));
    await detector.getLinkAt(0, 0);
    expect(provideLinks).toHaveBeenCalledTimes(2);

    // Row 1 was untouched by that incremental frame: still cached.
    await detector.getLinkAt(0, 1);
    await detector.getLinkAt(0, 1);
    expect(provideLinks).toHaveBeenCalledTimes(3);

    // A full redraw (what a resize reflow produces) clears every row.
    state.onFrame(baseFrame(3, { Full: [textRow("resized"), textRow("rows")] }));
    await detector.getLinkAt(0, 1);
    expect(provideLinks).toHaveBeenCalledTimes(4);

    term.dispose();
  });
});

describe("paste()", () => {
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

  describe("Basic functionality", () => {
    test("should fire onData event with pasted text", async () => {
      if (!container) return;
      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      if (!container) return;
      term.open(container!);

      let receivedData = "";
      term.onData((data) => {
        receivedData = data;
      });

      term.paste("hello world");

      expect(receivedData).toBe("hello world");
      term.dispose();
    });

    test("unbracketed paste sends line feeds as carriage returns", async () => {
      if (!container) return;
      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container!);

      let receivedData = "";
      term.onData((data) => {
        receivedData = data;
      });

      term.paste("first\nsecond\r\nthird");

      expect(receivedData).toBe("first\rsecond\r\rthird");
      term.dispose();
    });

    test("bracketed paste keeps line feeds", async () => {
      if (!container) return;
      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container!);
      term.write("\x1b[?2004h");

      let receivedData = "";
      term.onData((data) => {
        receivedData = data;
      });

      term.paste("first\nsecond");

      expect(receivedData).toBe("\x1b[200~first\nsecond\x1b[201~");
      term.dispose();
    });

    test("should respect disableStdin option", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24, disableStdin: true });
      if (!container) return;
      term.open(container!);

      let receivedData = "";
      term.onData((data) => {
        receivedData = data;
      });

      term.paste("hello world");

      expect(receivedData).toBe("");
      term.dispose();
    });

    test("should work before terminal is open", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      expect(() => term.paste("test")).toThrow();
      term.dispose();
    });
  });
});

describe("blur()", () => {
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

  describe("Basic functionality", () => {
    test("should not throw when terminal is open", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      if (!container) return;
      term.open(container!);

      expect(() => term.blur()).not.toThrow();
      term.dispose();
    });

    test("should not throw when terminal is closed", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      expect(() => term.blur()).not.toThrow();
      term.dispose();
    });

    test("should call blur on the input surface", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      if (!container) return;
      term.open(container!);

      const blurSpy = { called: false };
      if (term.textarea) {
        const originalBlur = term.textarea.blur;
        term.textarea.blur = () => {
          blurSpy.called = true;
          originalBlur.call(term.textarea);
        };
      }

      term.blur();
      expect(blurSpy.called).toBe(true);
      term.dispose();
    });
  });
});

describe("input()", () => {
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

  describe("Basic functionality", () => {
    test("should write data to terminal", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      if (!container) return;
      term.open(container!);

      term.input("test data");

      const cursor = term.wasmTerm!.getCursor();
      expect(cursor.x).toBeGreaterThan(0);
      term.dispose();
    });

    test("should fire onData when wasUserInput is true", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      if (!container) return;
      term.open(container!);

      let receivedData = "";
      term.onData((data) => {
        receivedData = data;
      });

      term.input("user input", true);

      expect(receivedData).toBe("user input");
      term.dispose();
    });

    test("should not fire onData when wasUserInput is false", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      if (!container) return;
      term.open(container!);

      let receivedData = "";
      term.onData((data) => {
        receivedData = data;
      });

      term.input("programmatic input", false);

      expect(receivedData).toBe("");
      term.dispose();
    });

    test("should respect disableStdin option", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24, disableStdin: true });
      if (!container) return;
      term.open(container!);

      let receivedData = "";
      term.onData((data) => {
        receivedData = data;
      });

      term.input("test", true);

      expect(receivedData).toBe("");
      term.dispose();
    });
  });
});

describe("select()", () => {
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

  describe("Basic functionality", () => {
    test("should create selection", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      if (!container) return;
      term.open(container!);

      term.select(0, 0, 10);

      expect(term.hasSelection()).toBe(true);
      term.dispose();
    });

    test("should handle selection wrapping to next line", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      if (!container) return;
      term.open(container!);

      term.select(0, 0, 100);

      const pos = term.getSelectionPosition();
      expect(pos).toBeTruthy();
      expect(pos!.start.y).toBe(0);
      expect(pos!.end.y).toBeGreaterThan(0);
      term.dispose();
    });

    test("should fire selectionChange event", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      if (!container) return;
      term.open(container!);

      let fired = false;
      term.onSelectionChange(() => {
        fired = true;
      });

      term.select(0, 0, 10);

      expect(fired).toBe(true);
      term.dispose();
    });

    test("should clear selection when clicking outside canvas", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      if (!container) return;
      term.open(container!);

      term.select(0, 0, 10);
      expect(term.hasSelection()).toBe(true);

      const clickEvent = new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        view: window,
      });
      document.body.dispatchEvent(clickEvent);

      expect(term.hasSelection()).toBe(false);
      term.dispose();
    });
  });
});

describe("selectLines()", () => {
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

  describe("Basic functionality", () => {
    test("should select entire lines", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      if (!container) return;
      term.open(container!);

      term.selectLines(0, 2);

      const pos = term.getSelectionPosition();
      expect(pos).toBeTruthy();
      expect(pos!.start.x).toBe(0);
      expect(pos!.start.y).toBe(0);
      expect(pos!.end.x).toBe(79);
      expect(pos!.end.y).toBe(2);
      term.dispose();
    });

    test("should handle reversed start/end", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      if (!container) return;
      term.open(container!);

      term.selectLines(5, 2);

      const pos = term.getSelectionPosition();
      expect(pos).toBeTruthy();
      expect(pos!.start.y).toBe(2);
      expect(pos!.end.y).toBe(5);
      term.dispose();
    });

    test("should fire selectionChange event", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      if (!container) return;
      term.open(container!);

      let fired = false;
      term.onSelectionChange(() => {
        fired = true;
      });

      term.selectLines(0, 2);

      expect(fired).toBe(true);
      term.dispose();
    });
  });
});

describe("getSelectionPosition()", () => {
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

  describe("Basic functionality", () => {
    test("should return null when no selection", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      if (!container) return;
      term.open(container!);

      const pos = term.getSelectionPosition();

      expect(pos).toBeUndefined();
      term.dispose();
    });

    test("should return correct position after select", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      if (!container) return;
      term.open(container!);

      term.select(5, 3, 10);
      const pos = term.getSelectionPosition();

      expect(pos).toBeTruthy();
      expect(pos!.start.x).toBe(5);
      expect(pos!.start.y).toBe(3);
      term.dispose();
    });

    test("should return undefined after clearSelection", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      if (!container) return;
      term.open(container!);

      term.select(0, 0, 10);
      term.clearSelection();
      const pos = term.getSelectionPosition();

      expect(pos).toBeUndefined();
      term.dispose();
    });
  });
});

describe("onKey event", () => {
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

  describe("Basic functionality", () => {
    test("should exist", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      if (!container) return;
      term.open(container!);

      expect(term.onKey).toBeTruthy();
      expect(typeof term.onKey).toBe("function");
      term.dispose();
    });

    test("should fire on keyboard events", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      if (!container) return;
      term.open(container!);

      let keyEvent: any = null;
      term.onKey((e) => {
        keyEvent = e;
      });

      const event = new KeyboardEvent("keydown", { code: "KeyA", key: "a", bubbles: true });
      term.textarea?.dispatchEvent(event);

      // Note: This may not fire in test environment without proper focus
      // but the API should exist and be callable
      expect(keyEvent).toBeTruthy();
      term.dispose();
    });
  });
});

describe("onTitleChange event", () => {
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

  describe("Basic functionality", () => {
    test("should exist", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      if (!container) return;
      term.open(container!);

      expect(term.onTitleChange).toBeTruthy();
      expect(typeof term.onTitleChange).toBe("function");
      term.dispose();
    });

    test("should fire when OSC 2 sequence is written", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      if (!container) return;
      term.open(container!);

      let receivedTitle = "";
      term.onTitleChange((title) => {
        receivedTitle = title;
      });

      term.write("\x1b]2;Test Title\x07");

      expect(receivedTitle).toBe("Test Title");
      term.dispose();
    });

    test("should fire when OSC 0 sequence is written", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      if (!container) return;
      term.open(container!);

      let receivedTitle = "";
      term.onTitleChange((title) => {
        receivedTitle = title;
      });

      term.write("\x1b]0;Another Title\x07");

      expect(receivedTitle).toBe("Another Title");
      term.dispose();
    });

    test("should handle ST terminator", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      if (!container) return;
      term.open(container!);

      let receivedTitle = "";
      term.onTitleChange((title) => {
        receivedTitle = title;
      });

      // Write OSC 2 with ST terminator (ESC \)
      term.write("\x1b]2;Title with ST\x1b\\");

      expect(receivedTitle).toBe("Title with ST");
      term.dispose();
    });
  });
});

describe("attachCustomKeyEventHandler()", () => {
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

  describe("Basic functionality", () => {
    test("should accept a custom handler", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      if (!container) return;
      term.open(container!);

      const handler = (e: KeyboardEvent) => false;
      expect(() => term.attachCustomKeyEventHandler(handler)).not.toThrow();
      term.dispose();
    });

    test("should accept undefined to clear handler", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      if (!container) return;
      term.open(container!);

      const handler = (e: KeyboardEvent) => false;
      expect(() => term.attachCustomKeyEventHandler(handler)).not.toThrow();
      term.dispose();
    });
  });
});

describe("Shift+PageUp and Shift+PageDown", () => {
  async function open(output: string) {
    const term = await createIsolatedTerminal({ cols: 20, rows: 10, scrollback: 1000 });
    const container = document.createElement("div");
    document.body.appendChild(container);
    term.open(container);
    term.write(output);
    const sent: string[] = [];
    term.onData((data) => sent.push(data));
    const press = (key: string, init: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent("keydown", {
        key,
        code: key,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
        ...init,
      });
      container.querySelector("textarea")!.dispatchEvent(event);
      return event;
    };
    const close = () => {
      term.dispose();
      container.remove();
    };
    return { term, sent, press, close };
  }

  test("scroll by a page and send nothing", async () => {
    const { term, sent, press, close } = await open("line\r\n".repeat(50));
    expect(press("PageUp").defaultPrevented).toBe(true);
    expect(term.getViewportY()).toBe(9);
    press("PageUp");
    expect(term.getViewportY()).toBe(18);
    press("PageDown");
    expect(term.getViewportY()).toBe(9);
    expect(sent).toEqual([]);
    close();
  });

  test("go to the program on the alternate screen and with other modifiers", async () => {
    const { term, sent, press, close } = await open("line\r\n".repeat(50));
    press("PageUp", { ctrlKey: true });
    press("PageUp", { shiftKey: false });
    term.write("\x1b[?1049h");
    press("PageUp");
    press("PageDown");
    expect(sent).toEqual(["\x1b[5;6~", "\x1b[5~", "\x1b[5;2~", "\x1b[6;2~"]);
    expect(term.getViewportY()).toBe(0);
    close();
  });

  test("are left alone when the custom handler says so", async () => {
    const { term, sent, press, close } = await open("line\r\n".repeat(50));
    const seen: string[] = [];
    term.attachCustomKeyEventHandler((event) => {
      seen.push(event.key);
      return event.key !== "PageUp";
    });
    expect(press("PageUp").defaultPrevented).toBe(false);
    expect(term.getViewportY()).toBe(0);
    press("ArrowUp", { shiftKey: false });
    expect(seen).toEqual(["PageUp", "ArrowUp"]);
    expect(sent).toEqual(["\x1b[A"]);
    close();
  });
});

describe("Terminal Options", () => {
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

  describe("convertEol and disableStdin", () => {
    test("convertEol option should convert newlines", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24, convertEol: true });
      if (!container) return;
      term.open(container!);

      term.write("line1\nline2");

      const cursor = term.wasmTerm!.getCursor();
      expect(cursor.x).toBe(5);
      expect(cursor.y).toBeGreaterThan(0);
      term.dispose();
    });

    test("disableStdin should prevent paste", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24, disableStdin: true });
      if (!container) return;
      term.open(container!);

      let received = false;
      term.onData(() => {
        received = true;
      });

      term.paste("test");

      expect(received).toBe(false);
      term.dispose();
    });

    test("disableStdin should prevent input with wasUserInput", async () => {
      const term = await createIsolatedTerminal({ cols: 80, rows: 24, disableStdin: true });
      if (!container) return;
      term.open(container!);

      let received = false;
      term.onData(() => {
        received = true;
      });

      term.input("test", true);

      expect(received).toBe(false);
      term.dispose();
    });
  });
});

describe("Buffer Access API", () => {
  let term: Terminal;
  let container: HTMLElement;

  beforeEach(async () => {
    term = await createIsolatedTerminal();
    if (typeof document !== "undefined") {
      container = document.createElement("div");
      document.body.appendChild(container);
    }
  });

  afterEach(() => {
    term.dispose();
    if (container && container.parentNode) {
      container.parentNode.removeChild(container);
    }
  });

  test("isAlternateScreen() starts false", async () => {
    if (!container) throw new Error("DOM environment not available - check happydom setup");

    term.open(container!);
    expect(term.wasmTerm?.isAlternateScreen()).toBe(false);
  });

  test("isAlternateScreen() detects alternate screen mode", async () => {
    if (!container) throw new Error("DOM environment not available - check happydom setup");

    term.open(container!);

    term.write("\x1b[?1049h");
    expect(term.wasmTerm?.isAlternateScreen()).toBe(true);

    term.write("\x1b[?1049l");
    expect(term.wasmTerm?.isAlternateScreen()).toBe(false);
  });

  test("alternate screen exit triggers full redraw (vim exit fix)", async () => {
    if (!container) throw new Error("DOM environment not available - check happydom setup");

    term.open(container!);

    term.write("Main screen content line 1\r\n");
    term.write("Main screen content line 2\r\n");

    term.wasmTerm?.clearDirty();

    const mainLine0 = term.wasmTerm?.getLine(0);
    expect(mainLine0).not.toBeNull();
    const mainContent = mainLine0!
      .map((c) => String.fromCodePoint(c.codepoint || 32))
      .join("")
      .trim();
    expect(mainContent).toBe("Main screen content line 1");

    term.write("\x1b[?1049h");
    expect(term.wasmTerm?.isAlternateScreen()).toBe(true);

    term.write("Alternate screen - vim content");

    term.wasmTerm?.clearDirty();

    term.write("\x1b[?1049l");
    expect(term.wasmTerm?.isAlternateScreen()).toBe(false);

    expect(term.wasmTerm?.needsFullRedraw()).toBe(true);

    // After the switch, update() should still return FULL (for subsequent calls before clearDirty)
    const dirtyState = term.wasmTerm?.update();
    expect(dirtyState).toBe(2); // DirtyState.FULL = 2

    const restoredLine0 = term.wasmTerm?.getLine(0);
    expect(restoredLine0).not.toBeNull();
    const restoredContent = restoredLine0!
      .map((c) => String.fromCodePoint(c.codepoint || 32))
      .join("")
      .trim();
    expect(restoredContent).toBe("Main screen content line 1");
  });

  test("dirty state is cleared after markClean() following screen switch", async () => {
    if (!container) throw new Error("DOM environment not available - check happydom setup");

    term.open(container!);

    term.write("\x1b[?1049h");
    term.write("\x1b[?1049l");

    expect(term.wasmTerm?.needsFullRedraw()).toBe(true);

    // Simulates render completion.
    term.wasmTerm?.clearDirty();

    // Now needsFullRedraw should return false (no changes since last render)
    expect(term.wasmTerm?.needsFullRedraw()).toBe(false);
  });

  test("multiple screen switches are handled correctly", async () => {
    if (!container) throw new Error("DOM environment not available - check happydom setup");

    term.open(container!);
    term.write("Initial content\r\n");
    term.wasmTerm?.clearDirty();

    term.write("\x1b[?1049h");
    expect(term.wasmTerm?.needsFullRedraw()).toBe(true);
    term.wasmTerm?.clearDirty();
    expect(term.wasmTerm?.needsFullRedraw()).toBe(false);

    term.write("\x1b[?1049l");
    expect(term.wasmTerm?.needsFullRedraw()).toBe(true);
    term.wasmTerm?.clearDirty();
    expect(term.wasmTerm?.needsFullRedraw()).toBe(false);

    term.write("\x1b[?1049h");
    expect(term.wasmTerm?.needsFullRedraw()).toBe(true);
    term.wasmTerm?.clearDirty();

    term.write("\x1b[?1049l");
    expect(term.wasmTerm?.needsFullRedraw()).toBe(true);
  });

  test("viewport content is correct after alternate screen exit", async () => {
    if (!container) throw new Error("DOM environment not available - check happydom setup");

    term.open(container!);

    term.write("MAIN_LINE_1\r\n");
    term.write("MAIN_LINE_2\r\n");
    term.write("MAIN_LINE_3\r\n");

    // Use getLine which calls update() first
    const mainLine0 = term.wasmTerm?.getLine(0);
    expect(mainLine0).not.toBeNull();

    const mainLine1 = mainLine0!
      .map((c) => String.fromCodePoint(c.codepoint || 32))
      .join("")
      .trim();
    expect(mainLine1).toBe("MAIN_LINE_1");

    // Simulates render completion.
    term.wasmTerm?.clearDirty();

    term.write("\x1b[?1049h");
    expect(term.wasmTerm?.isAlternateScreen()).toBe(true);

    term.write("ALT_LINE_1\r\n");
    term.write("ALT_LINE_2\r\n");

    // Skip checking alternate screen content - focus on the key issue:
    // Does main screen content get restored after exit?

    term.wasmTerm?.clearDirty();

    term.write("\x1b[?1049l");
    expect(term.wasmTerm?.isAlternateScreen()).toBe(false);

    expect(term.wasmTerm?.needsFullRedraw()).toBe(true);

    const restoredLine0 = term.wasmTerm?.getLine(0);
    expect(restoredLine0).not.toBeNull();

    const restoredLine1Content = restoredLine0!
      .map((c) => String.fromCodePoint(c.codepoint || 32))
      .join("")
      .trim();

    expect(restoredLine1Content).toBe("MAIN_LINE_1");

    const restoredLine1 = term.wasmTerm?.getLine(1);
    const restoredLine2Content = restoredLine1!
      .map((c) => String.fromCodePoint(c.codepoint || 32))
      .join("")
      .trim();
    expect(restoredLine2Content).toBe("MAIN_LINE_2");
  });

  test("background colors are correctly restored after alternate screen exit", async () => {
    if (!container) throw new Error("DOM environment not available - check happydom setup");

    term.open(container!);

    term.write("MAIN\r\n");
    term.wasmTerm?.update();
    term.wasmTerm?.markClean();

    term.write("\x1b[?1049h");
    term.write("\x1b[H");
    term.write("\x1b[44m");

    for (let y = 0; y < term.rows; y++) {
      term.write(" ".repeat(term.cols));
      if (y < term.rows - 1) term.write("\r\n");
    }

    term.wasmTerm?.update();
    term.wasmTerm?.markClean();

    const altViewport = term.wasmTerm?.getViewport();
    expect(altViewport![0].bg_r).not.toBe(0);

    term.write("\x1b[?1049l");
    term.wasmTerm?.update();

    const restoredViewport = term.wasmTerm?.getViewport();
    const firstCell = restoredViewport![0];

    // Main screen cells should have the default background (#1e1e1e, the default theme)
    expect(firstCell.bg_r).toBe(0x1e);
    expect(firstCell.bg_g).toBe(0x1e);
    expect(firstCell.bg_b).toBe(0x1e);

    expect(String.fromCodePoint(firstCell.codepoint)).toBe("M");
  });

  test("isRowWrapped() returns false for normal line breaks", async () => {
    if (!container) throw new Error("DOM environment not available - check happydom setup");

    term.open(container!);
    term.write("Line 1\r\nLine 2\r\n");

    expect(term.wasmTerm?.isRowWrapped(0)).toBe(false);
    expect(term.wasmTerm?.isRowWrapped(1)).toBe(false);
  });

  test("isRowWrapped() detects wrapped lines", async () => {
    if (typeof document === "undefined")
      throw new Error("DOM environment not available - check happydom setup");

    const narrowTerm = await createIsolatedTerminal({ cols: 20, rows: 10 });
    const narrowContainer = document.createElement("div");
    narrowTerm.open(narrowContainer);

    try {
      narrowTerm.write("This is a very long line that will definitely wrap");

      expect(narrowTerm.wasmTerm?.isRowWrapped(0)).toBe(false);

      expect(narrowTerm.wasmTerm?.isRowWrapped(1)).toBe(true);
    } finally {
      narrowTerm.dispose();
    }
  });

  test("isRowWrapped() handles edge cases", async () => {
    if (!container) throw new Error("DOM environment not available - check happydom setup");

    term.open(container!);

    // Row 0 can never be wrapped (nothing to wrap from)
    expect(term.wasmTerm?.isRowWrapped(0)).toBe(false);

    expect(term.wasmTerm?.isRowWrapped(-1)).toBe(false);
    expect(term.wasmTerm?.isRowWrapped(999)).toBe(false);
  });
});

describe("Terminal Config", () => {
  test("should pass scrollback option to WASM terminal", async () => {
    if (typeof document === "undefined") return;

    const term = await createIsolatedTerminal({ cols: 80, rows: 24, scrollback: 500 });
    const container = document.createElement("div");
    term.open(container);

    try {
      for (let i = 0; i < 600; i++) {
        term.write(`Line ${i}\r\n`);
      }

      const scrollbackLength = term.wasmTerm!.getScrollbackLength();
      // The actual value depends on ghostty's implementation but should be around 500.
      expect(scrollbackLength).toBeLessThan(600);
      expect(scrollbackLength).toBeGreaterThan(450);
    } finally {
      term.dispose();
    }
  });

  test("should pass theme colors to WASM terminal", async () => {
    if (typeof document === "undefined") return;

    const term = await createIsolatedTerminal({
      cols: 80,
      rows: 24,
      theme: {
        foreground: "#00ff00",
        background: "#000080",
      },
    });
    const container = document.createElement("div");
    term.open(container);

    try {
      const colors = term.wasmTerm!.getColors();

      expect(colors.foreground.r).toBe(0);
      expect(colors.foreground.g).toBe(255);
      expect(colors.foreground.b).toBe(0);

      expect(colors.background.r).toBe(0);
      expect(colors.background.g).toBe(0);
      expect(colors.background.b).toBe(128);
    } finally {
      term.dispose();
    }
  });

  test("should pass palette colors to WASM terminal", async () => {
    if (typeof document === "undefined") return;

    const term = await createIsolatedTerminal({
      cols: 80,
      rows: 24,
      theme: {
        red: "#ff0000",
      },
    });
    const container = document.createElement("div");
    term.open(container);

    try {
      term.write("\x1b[31mRed text\x1b[0m");

      const line = term.wasmTerm!.getLine(0);
      const firstCell = line[0];

      expect(firstCell.fg_r).toBe(255);
      expect(firstCell.fg_g).toBe(0);
      expect(firstCell.fg_b).toBe(0);
    } finally {
      term.dispose();
    }
  });

  test("should use default config when no options provided", async () => {
    if (typeof document === "undefined") return;

    const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
    const container = document.createElement("div");
    term.open(container);

    try {
      const colors = term.wasmTerm!.getColors();

      // Default colors are light gray foreground on a black background.
      expect(colors.foreground).toBeDefined();
      expect(colors.background).toBeDefined();
    } finally {
      term.dispose();
    }
  });
});

describe("Terminal Modes", () => {
  test("should detect bracketed paste mode", async () => {
    if (typeof document === "undefined") return;
    const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
    const container = document.createElement("div");
    term.open(container!);

    expect(term.hasBracketedPaste()).toBe(false);
    term.write("\x1b[?2004h");
    expect(term.hasBracketedPaste()).toBe(true);
    term.write("\x1b[?2004l");
    expect(term.hasBracketedPaste()).toBe(false);

    term.dispose();
  });

  test("paste() should use bracketed paste when enabled", async () => {
    if (typeof document === "undefined") return;
    const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
    const container = document.createElement("div");
    term.open(container!);

    let receivedData = "";
    term.onData((data) => {
      receivedData = data;
    });

    term.paste("test");
    expect(receivedData).toBe("test");

    term.write("\x1b[?2004h");
    term.paste("test2");
    expect(receivedData).toBe("\x1b[200~test2\x1b[201~");

    term.dispose();
  });

  test("bracketed paste replaces embedded terminators with spaces before wrapping", async () => {
    if (typeof document === "undefined") return;
    const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
    const container = document.createElement("div");
    term.open(container);
    let receivedData = "";
    term.onData((data) => (receivedData = data));

    term.write("\x1b[?2004h");
    term.paste("safe\x1b[201~middle\x9b201~tail");

    expect(receivedData).toBe("\x1b[200~safe [201~middle 201~tail\x1b[201~");
    term.dispose();
  });

  test("paste replaces the control bytes a program can act on with spaces, in both modes", async () => {
    if (typeof document === "undefined") return;
    const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
    term.open(document.createElement("div"));
    let receivedData = "";
    term.onData((data) => (receivedData = data));

    const replaced = [
      0x00, 0x03, 0x04, 0x05, 0x08, 0x0f, 0x11, 0x12, 0x13, 0x15, 0x16, 0x17, 0x1a, 0x1b, 0x1c,
      0x7f,
    ];
    const text = "a" + replaced.map((code) => String.fromCharCode(code)).join("") + "b";
    const spaces = "a" + " ".repeat(replaced.length) + "b";

    term.paste(text);
    expect(receivedData).toBe(spaces);

    term.write("\x1b[?2004h");
    term.paste(text);
    expect(receivedData).toBe(`\x1b[200~${spaces}\x1b[201~`);
    term.dispose();
  });

  test("paste maps every C0 control and DEL once, in both modes", async () => {
    if (typeof document === "undefined") return;
    const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
    term.open(document.createElement("div"));
    let receivedData = "";
    term.onData((data) => (receivedData = data));

    const replaced = new Set([
      0x00, 0x03, 0x04, 0x05, 0x08, 0x0f, 0x11, 0x12, 0x13, 0x15, 0x16, 0x17, 0x1a, 0x1b, 0x1c,
      0x7f,
    ]);
    const codes = [...Array.from({ length: 0x20 }, (_, code) => code), 0x7f];
    for (const code of codes) {
      const ch = String.fromCharCode(code);
      const label = code.toString(16);
      const mapped = replaced.has(code) ? " " : ch;

      term.paste("a" + ch + "b");
      expect(receivedData, `unbracketed 0x${label}`).toBe(
        "a" + (code === 0x0a ? "\r" : mapped) + "b",
      );

      term.write("\x1b[?2004h");
      term.paste("a" + ch + "b");
      expect(receivedData, `bracketed 0x${label}`).toBe("\x1b[200~a" + mapped + "b\x1b[201~");
      term.write("\x1b[?2004l");
    }
    term.dispose();
  });

  test("paste keeps tab, carriage return and printable text unchanged", async () => {
    if (typeof document === "undefined") return;
    const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
    term.open(document.createElement("div"));
    let receivedData = "";
    term.onData((data) => (receivedData = data));

    term.paste("x\ty\rz é 日");
    expect(receivedData).toBe("x\ty\rz é 日");
    term.dispose();
  });

  test("should query arbitrary DEC modes", async () => {
    if (typeof document === "undefined") return;
    const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
    const container = document.createElement("div");
    term.open(container!);

    expect(term.getMode(25)).toBe(true); // Cursor visible
    term.write("\x1b[?25l");
    expect(term.getMode(25)).toBe(false);

    term.dispose();
  });

  test("should detect focus event mode", async () => {
    if (typeof document === "undefined") return;
    const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
    const container = document.createElement("div");
    term.open(container!);

    expect(term.hasFocusEvents()).toBe(false);
    term.write("\x1b[?1004h");
    expect(term.hasFocusEvents()).toBe(true);

    term.dispose();
  });

  test("should detect mouse tracking modes", async () => {
    if (typeof document === "undefined") return;
    const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
    const container = document.createElement("div");
    term.open(container!);

    expect(term.hasMouseTracking()).toBe(false);
    term.write("\x1b[?1000h");
    expect(term.hasMouseTracking()).toBe(true);

    term.dispose();
  });

  test("should query ANSI modes vs DEC modes", async () => {
    if (typeof document === "undefined") return;
    const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
    const container = document.createElement("div");
    term.open(container!);

    expect(term.getMode(4, true)).toBe(false); // Insert mode
    term.write("\x1b[4h");
    expect(term.getMode(4, true)).toBe(true);

    term.dispose();
  });

  test("should handle multiple modes set simultaneously", async () => {
    if (typeof document === "undefined") return;
    const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
    const container = document.createElement("div");
    term.open(container!);

    term.write("\x1b[?2004h\x1b[?1004h\x1b[?1000h");
    expect(term.hasBracketedPaste()).toBe(true);
    expect(term.hasFocusEvents()).toBe(true);
    expect(term.hasMouseTracking()).toBe(true);

    term.dispose();
  });

  test("getMode() throws when terminal not open", async () => {
    const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
    expect(() => term.getMode(25)).toThrow();
  });

  test("hasBracketedPaste() throws when terminal not open", async () => {
    const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
    expect(() => term.hasBracketedPaste()).toThrow();
  });

  test("alternate screen mode via getMode()", async () => {
    if (typeof document === "undefined") return;
    const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
    const container = document.createElement("div");
    term.open(container!);

    expect(term.getMode(1049)).toBe(false);
    term.write("\x1b[?1049h");
    expect(term.getMode(1049)).toBe(true);

    term.dispose();
  });
});

describe("mouse reporting (DOM -> PTY)", () => {
  let container: HTMLElement;

  // Mirrors ModeBits from lib/sources/frame-source.ts.
  const VT200 = 1 << 4; // 16  -> mode 1000
  const BTN = 1 << 5; //   32  -> mode 1002
  const ANY = 1 << 6; //   64  -> mode 1003
  const SGR = 1 << 7; //  128  -> mode 1006
  const X10 = 1 << 3; //    8  -> mode 9
  const ALT_SCREEN = 1 << 0;
  const CURSOR_KEY_APP = 1 << 9;
  // Mode 1007 is default-ON, so the wire bit encodes the NON-default (disabled)
  // state: absent = alt-scroll on, present = app sent 1007l. This keeps scroll
  // working when a producer does not send the bit.
  const ALT_SCROLL_DISABLED = 1 << 20;

  const trackingFrame = (modes: number, scrollbackTotal = 0, cols = 80): FrameUpdate => ({
    sequence: 1,
    payload: {
      Full: [
        {
          cells: Array.from({ length: cols }, () => ({
            codepoint: 0,
            fg: "Default" as const,
            bg: "Default" as const,
            flags: 0,
            width: 1,
            hyperlink_id: 0,
            grapheme_idx: 0,
          })),
          wrapped: false,
        },
      ],
    },
    cursor: { x: 0, y: 0, visible: true, blinking: false, shape: "Block" },
    modes,
    scrollback_total: scrollbackTotal,
    hyperlinks: [],
  });

  async function openTracking(modes: number, scrollbackTotal = 0, cols = 80): Promise<Terminal> {
    const state = new FrameStateSource();
    state.onFrame(trackingFrame(modes, scrollbackTotal, cols));
    const term = await createIsolatedTerminal({ cols, rows: 24, state });
    term.open(container);
    return term;
  }

  const sgrReports = (data: string[]): string[] =>
    data.filter((d) => d.startsWith("\x1b[<") || d.startsWith("\x1b[M"));

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
  });
  afterEach(() => {
    container.parentNode?.removeChild(container);
  });

  test("emits SGR press on left mousedown when tracking is on", async () => {
    const term = await openTracking(VT200 | SGR);
    const data = collectControlStrings(term);
    term.element!.dispatchEvent(
      new MouseEvent("mousedown", { button: 0, clientX: 0, clientY: 0, bubbles: true }),
    );
    expect(data).toContain("\x1b[<0;1;1M");
    term.dispose();
  });

  test.each(["metaKey", "ctrlKey"] as const)(
    "%s-click opens the OSC 8 destination once without also reporting a TUI click",
    async (modifier) => {
      const state = new FrameStateSource(80, 24);
      const frame = frameFixture();
      frame.modes = VT200 | SGR | ALT_SCREEN;
      if ("Full" in frame.payload) frame.payload.Full[0].cells[0].hyperlink_id = 1;
      frame.hyperlinks = [{ id: 1, uri: "https://actual.example/plan" }];
      state.onFrame(frame);
      const activate = vi.fn();
      const term = new Terminal({ state, urlLinks: { activateHandler: activate } });
      term.open(container);
      const data = collectControlStrings(term);
      try {
        for (const type of ["mousedown", "mouseup", "click"]) {
          term.element!.dispatchEvent(
            new MouseEvent(type, { button: 0, [modifier]: true, bubbles: true }),
          );
        }
        await vi.waitFor(() => expect(activate).toHaveBeenCalledTimes(1));
        expect(activate.mock.calls[0][0]).toBe("https://actual.example/plan");
        expect(sgrReports(data)).toEqual([]);

        // Releasing the modifier before the button must not leak an orphan release.
        term.element!.dispatchEvent(
          new MouseEvent("mousedown", { button: 0, [modifier]: true, bubbles: true }),
        );
        document.dispatchEvent(new MouseEvent("mouseup", { button: 0 }));
        expect(sgrReports(data)).toEqual([]);

        for (const type of ["mousedown", "mouseup"]) {
          term.element!.dispatchEvent(new MouseEvent(type, { button: 0, bubbles: true }));
        }
        expect(sgrReports(data)).toEqual(["\x1b[<0;1;1M", "\x1b[<0;1;1m"]);
      } finally {
        term.dispose();
      }
    },
  );

  test("emits SGR release on mouseup when tracking is on", async () => {
    const term = await openTracking(VT200 | SGR);
    const data = collectControlStrings(term);
    term.element!.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
    document.dispatchEvent(
      new MouseEvent("mouseup", { button: 0, clientX: 0, clientY: 0, bubbles: true }),
    );
    expect(data).toContain("\x1b[<0;1;1m"); // lowercase 'm' = release
    term.dispose();
  });

  test("does NOT emit any report when tracking is off", async () => {
    const term = await openTracking(0);
    const data = collectControlStrings(term);
    term.element!.dispatchEvent(
      new MouseEvent("mousedown", { button: 0, clientX: 0, clientY: 0, bubbles: true }),
    );
    expect(sgrReports(data)).toHaveLength(0);
    term.dispose();
  });

  test("Shift held bypasses mouse reporting (local selection)", async () => {
    const term = await openTracking(VT200 | SGR);
    const data = collectControlStrings(term);
    term.element!.dispatchEvent(
      new MouseEvent("mousedown", {
        button: 0,
        clientX: 0,
        clientY: 0,
        shiftKey: true,
        bubbles: true,
      }),
    );
    expect(sgrReports(data)).toHaveLength(0);
    term.dispose();
  });

  test("mode 1000 (basic click) does NOT emit drag or bare-move", async () => {
    const term = await openTracking(VT200 | SGR); // 1000-class: no motion bits
    const data = collectControlStrings(term);
    term.element!.dispatchEvent(
      new MouseEvent("mousemove", { buttons: 1, clientX: 0, clientY: 0, bubbles: true }),
    );
    term.element!.dispatchEvent(
      new MouseEvent("mousemove", { buttons: 0, clientX: 0, clientY: 0, bubbles: true }),
    );
    expect(sgrReports(data)).toHaveLength(0);
    term.dispose();
  });

  test("mode 1002 (button-event) emits DRAG but NOT bare-move", async () => {
    const term = await openTracking(BTN | SGR);
    const data = collectControlStrings(term);
    // Drag (button held) -> motion bit 32 + left 0 = 32.
    term.element!.dispatchEvent(
      new MouseEvent("mousemove", { buttons: 1, clientX: 0, clientY: 0, bubbles: true }),
    );
    expect(data).toContain("\x1b[<32;1;1M");
    const before = sgrReports(data).length;
    // Bare move (no button) must NOT report under 1002.
    term.element!.dispatchEvent(
      new MouseEvent("mousemove", { buttons: 0, clientX: 0, clientY: 0, bubbles: true }),
    );
    expect(sgrReports(data)).toHaveLength(before);
    term.dispose();
  });

  test.each([
    [2, 34],
    [4, 33],
    [3, 32],
  ])("a drag with the buttons %i held reports code %i", async (buttons, code) => {
    const term = await openTracking(BTN | SGR);
    const data = collectControlStrings(term);
    // The browser gives a move the `button` 0, whatever is held.
    term.element!.dispatchEvent(new MouseEvent("mousemove", { button: 0, buttons, bubbles: true }));
    expect(sgrReports(data)).toEqual([`\x1b[<${code};1;1M`]);
    term.dispose();
  });

  test("the back and forward buttons are no left clicks", async () => {
    const term = await openTracking(BTN | SGR);
    const data = collectControlStrings(term);
    for (const button of [3, 4]) {
      const buttons = 1 << button;
      term.element!.dispatchEvent(new MouseEvent("mousedown", { button, buttons, bubbles: true }));
      term.element!.dispatchEvent(new MouseEvent("mousemove", { buttons, bubbles: true }));
      term.element!.dispatchEvent(new MouseEvent("mouseup", { button, bubbles: true }));
    }
    expect(sgrReports(data)).toEqual([]);
    term.dispose();
  });

  test("mode 1003 (any-event) emits bare-move", async () => {
    const term = await openTracking(ANY | SGR);
    const data = collectControlStrings(term);
    // Bare move (no button) -> button 3 + motion 32 = 35.
    term.element!.dispatchEvent(
      new MouseEvent("mousemove", { buttons: 0, clientX: 0, clientY: 0, bubbles: true }),
    );
    expect(data).toContain("\x1b[<35;1;1M");
    term.dispose();
  });

  test("motion reports dedup to cell transitions (no per-pixel spam)", async () => {
    const term = await openTracking(ANY | SGR);
    const canvas = (term as unknown as { canvas: HTMLCanvasElement }).canvas;
    canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 480 }) as DOMRect;
    const charWidth = (term as unknown as { renderer: { charWidth: number } }).renderer.charWidth;
    const data = collectControlStrings(term);

    // Two moves within the same cell -> a single report.
    term.element!.dispatchEvent(
      new MouseEvent("mousemove", { buttons: 0, clientX: 1, bubbles: true }),
    );
    term.element!.dispatchEvent(
      new MouseEvent("mousemove", { buttons: 0, clientX: 2, bubbles: true }),
    );
    expect(sgrReports(data)).toHaveLength(1);

    // Crossing into the next cell reports again.
    term.element!.dispatchEvent(
      new MouseEvent("mousemove", { buttons: 0, clientX: charWidth + 1, bubbles: true }),
    );
    expect(sgrReports(data)).toHaveLength(2);
    term.dispose();
  });

  test("a drag and its release outside the terminal end at the last cell", async () => {
    const term = await openTracking(BTN | SGR);
    const canvas = (term as unknown as { canvas: HTMLCanvasElement }).canvas;
    canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 480 }) as DOMRect;
    const data = collectControlStrings(term);
    const at = { clientX: 5000, clientY: 5000, bubbles: true };
    const lastRow = term.state.getDimensions().rows;

    term.element!.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
    term.element!.dispatchEvent(new MouseEvent("mousemove", { buttons: 1, ...at }));
    document.dispatchEvent(new MouseEvent("mouseup", { button: 0, ...at }));
    expect(sgrReports(data)).toEqual([
      "\x1b[<0;1;1M",
      `\x1b[<32;80;${lastRow}M`,
      `\x1b[<0;80;${lastRow}m`,
    ]);
    term.dispose();
  });

  test("a move in the same cell is reported again once the modes or the grid changed", async () => {
    const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
    term.open(container);
    const data: string[] = [];
    term.onData((report) => data.push(report));
    const move = () => {
      data.length = 0;
      term.element!.dispatchEvent(new MouseEvent("mousemove", { buttons: 0, bubbles: true }));
      return sgrReports(data).length;
    };

    term.write("\x1b[?1003h\x1b[?1006h");
    expect([move(), move()]).toEqual([1, 0]);
    term.write("\x1b[?1006l");
    expect([move(), move()]).toEqual([1, 0]);
    term.resize(70, 24);
    expect([move(), move()]).toEqual([1, 0]);
    term.write("\x1b[?1003l\x1b[?1002h");
    expect(move()).toBe(0);
    term.dispose();
  });

  test("X10 (mode 9) emits press only, no release, no modifier bits", async () => {
    const term = await openTracking(X10); // X10 only, no SGR -> legacy encoding
    const data = collectControlStrings(term);
    term.element!.dispatchEvent(
      new MouseEvent("mousedown", {
        button: 2, // Ctrl-left belongs to local links; right-click still reaches the TUI.
        clientX: 0,
        clientY: 0,
        ctrlKey: true,
        bubbles: true,
      }),
    );
    // Legacy right press, button byte 2 + 32 = 34 (no ctrl bits); col/row -> 33,33.
    expect(data).toContain("\x1b[M" + String.fromCharCode(34, 33, 33));
    const pressCount = sgrReports(data).length;
    // Release must NOT be emitted under X10.
    document.dispatchEvent(
      new MouseEvent("mouseup", { button: 2, clientX: 0, clientY: 0, bubbles: true }),
    );
    expect(sgrReports(data)).toHaveLength(pressCount);
    term.dispose();
  });

  test("producer X10 reports preserve bytes above 0x7f", async () => {
    const term = await openTracking(X10, 0, 200);
    const reports: Uint8Array[] = [];
    const legacyData: string[] = [];
    term.onControlData((bytes) => reports.push(bytes));
    term.onData((data) => legacyData.push(data));
    const charWidth = (term as unknown as { renderer: { charWidth: number } }).renderer.charWidth;

    term.element!.dispatchEvent(
      new MouseEvent("mousedown", {
        button: 0,
        clientX: charWidth * 100,
        clientY: 0,
        bubbles: true,
      }),
    );

    expect(reports.map((bytes) => Array.from(bytes))).toContainEqual([
      0x1b, 0x5b, 0x4d, 0x20, 0x85, 0x21,
    ]);
    expect(legacyData).toEqual([]);
    term.dispose();
  });

  test("wheel emits button-64/65 reports when tracking is on", async () => {
    const term = await openTracking(VT200 | SGR);
    const data = collectControlStrings(term);
    term.element!.dispatchEvent(
      new WheelEvent("wheel", { deltaY: -120, clientX: 0, clientY: 0, bubbles: true }),
    );
    expect(data).toContain("\x1b[<64;1;1M"); // wheel up
    term.dispose();
  });

  const wheelAt = (timeStamp: number, deltaY: number): WheelEvent => {
    const event = new WheelEvent("wheel", {
      deltaY,
      deltaMode: WheelEvent.DOM_DELTA_PIXEL,
      clientX: 0,
      clientY: 0,
      bubbles: true,
    });
    Object.defineProperty(event, "timeStamp", { value: timeStamp });
    return event;
  };

  test("mouse-tracking wheel reports every isolated slow wheel click", async () => {
    // macOS WebKit delivers a slow mouse-wheel click as a lone 0.1-line x 40 = 4px delta.
    const term = await openTracking(VT200 | SGR);
    const data = collectControlStrings(term);

    for (const timeStamp of [1000, 1500, 2000]) {
      term.element!.dispatchEvent(wheelAt(timeStamp, -4));
    }

    expect(sgrReports(data)).toEqual(["\x1b[<64;1;1M", "\x1b[<64;1;1M", "\x1b[<64;1;1M"]);
    term.dispose();
  });

  test("mouse-tracking wheel does not promote every event of a touchpad stream to a report", async () => {
    const term = await openTracking(VT200 | SGR);
    const data = collectControlStrings(term);

    // 10 x 10px at 60Hz = 100px: about three 33px ticks, not ten reports.
    for (let i = 0; i < 10; i++) {
      term.element!.dispatchEvent(wheelAt(1000 + i * 16, -10));
    }

    expect(sgrReports(data)).toHaveLength(3);
    term.dispose();
  });

  test("mouse-tracking wheel accumulates small touchpad deltas before reporting", async () => {
    const term = await openTracking(VT200 | SGR);
    const data = collectControlStrings(term);

    for (let i = 0; i < 4; i++) {
      term.element!.dispatchEvent(
        new WheelEvent("wheel", {
          deltaY: -10,
          deltaMode: WheelEvent.DOM_DELTA_PIXEL,
          clientX: 0,
          clientY: 0,
          bubbles: true,
        }),
      );
    }

    expect(sgrReports(data)).toEqual(["\x1b[<64;1;1M"]);
    term.dispose();
  });

  test("wheel falls back to local scroll (no report) when tracking is off", async () => {
    const term = await openTracking(0);
    const data = collectControlStrings(term);
    term.element!.dispatchEvent(
      new WheelEvent("wheel", { deltaY: -120, clientX: 0, clientY: 0, bubbles: true }),
    );
    expect(sgrReports(data)).toHaveLength(0);
    term.dispose();
  });

  test("producer alternate-scroll emits arrow taps by default (no 1007 bit shipped)", async () => {
    // A pager (less/git) never sends 1007h, and a stale producer may not ship the bit at all.
    // Absent bit MUST mean alt-scroll ON.
    const term = await openTracking(ALT_SCREEN | CURSOR_KEY_APP);
    const data = collectControlStrings(term);
    const keys: TerminalKeyInput[] = [];
    term.onTerminalKeyInput((ev) => keys.push(ev));

    term.element!.dispatchEvent(
      new WheelEvent("wheel", { deltaY: -100, clientX: 0, clientY: 0, bubbles: true }),
    );

    expect(data).toEqual([]);
    expect(keys).toEqual([
      { action: KeyAction.PRESS, key: Key.UP, mods: Mods.NONE },
      { action: KeyAction.PRESS, key: Key.UP, mods: Mods.NONE },
      { action: KeyAction.PRESS, key: Key.UP, mods: Mods.NONE },
    ]);
    term.dispose();
  });

  test("alt-screen with alt-scroll disabled (1007 off) swallows the wheel", async () => {
    // The DISABLED bit present = program sent `1007l`.
    const term = await openTracking(ALT_SCREEN | ALT_SCROLL_DISABLED | CURSOR_KEY_APP);
    const data = collectControlStrings(term);
    const keys: TerminalKeyInput[] = [];
    term.onTerminalKeyInput((ev) => keys.push(ev));

    term.element!.dispatchEvent(
      new WheelEvent("wheel", { deltaY: -100, clientX: 0, clientY: 0, bubbles: true }),
    );

    expect(data).toEqual([]);
    expect(keys).toEqual([]); // no synthetic arrows when alt-scroll is off
    term.dispose();
  });

  test("horizontal swipe reports wheel left/right (buttons 66/67) under tracking", async () => {
    const term = await openTracking(VT200 | SGR);
    const data = collectControlStrings(term);
    term.element!.dispatchEvent(
      new WheelEvent("wheel", { deltaY: 0, deltaX: 120, clientX: 0, clientY: 0, bubbles: true }),
    );
    expect(sgrReports(data).every((r) => r === "\x1b[<67;1;1M")).toBe(true); // right
    expect(sgrReports(data).length).toBeGreaterThan(0);

    const left = collectControlStrings(term);
    term.element!.dispatchEvent(
      new WheelEvent("wheel", { deltaY: 0, deltaX: -120, clientX: 0, clientY: 0, bubbles: true }),
    );
    expect(sgrReports(left).every((r) => r === "\x1b[<66;1;1M")).toBe(true); // left
    expect(sgrReports(left).length).toBeGreaterThan(0);
    term.dispose();
  });

  test("mousedown on the scrollbar gutter is NOT reported and scrolls locally", async () => {
    // scrollback>0 so a scrollbar exists; stub a real rect so the rightmost-8px
    // gutter (x >= 92 of a 100px-wide canvas) is geometrically distinct.
    const term = await openTracking(VT200 | SGR, 100);
    const canvas = (term as unknown as { canvas: HTMLCanvasElement }).canvas;
    canvas.getBoundingClientRect = () =>
      ({
        left: 0,
        top: 0,
        width: 100,
        height: 100,
        right: 100,
        bottom: 100,
        x: 0,
        y: 0,
      }) as DOMRect;
    const data = collectControlStrings(term);
    const scrollSpy = vi.spyOn(term as any, "scrollToOffset");

    // Click in the gutter (x = 96 -> >= 92). Must NOT report; must scroll locally.
    term.element!.dispatchEvent(
      new MouseEvent("mousedown", { button: 0, clientX: 96, clientY: 50, bubbles: true }),
    );
    expect(sgrReports(data)).toHaveLength(0);
    expect(scrollSpy).toHaveBeenCalled();

    // Click in the text area (x = 10 -> < 92) MUST report a press.
    term.element!.dispatchEvent(
      new MouseEvent("mousedown", { button: 0, clientX: 10, clientY: 50, bubbles: true }),
    );
    expect(sgrReports(data).length).toBeGreaterThan(0);

    scrollSpy.mockRestore();
    term.dispose();
  });
});

describe("Alternate Screen Rendering", () => {
  function getLineContent(term: Terminal, y: number): string {
    const line = term.wasmTerm?.getLine(y);
    if (!line) return "";
    return line
      .map((c) => String.fromCodePoint(c.codepoint || 32))
      .join("")
      .trimEnd();
  }

  /**
   * Helper to check if a line is empty (all spaces/null codepoints)
   */
  function isLineEmpty(term: Terminal, y: number): boolean {
    const line = term.wasmTerm?.getLine(y);
    if (!line) return true;
    return line.every((c) => c.codepoint === 0 || c.codepoint === 32);
  }

  function getViewportLineContent(term: Terminal, y: number): string {
    const viewport = term.wasmTerm?.getViewport();
    if (!viewport) return "";
    const cols = term.cols;
    const start = y * cols;
    return viewport
      .slice(start, start + cols)
      .map((c) => String.fromCodePoint(c.codepoint || 32))
      .join("")
      .trimEnd();
  }

  test("getLine and getViewport should return same data after partial updates", async () => {
    const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
    const container = document.createElement("div");
    term.open(container);

    term.write("\x1b[?1049h");

    term.write("\x1b[12;30HWelcome to Vim!");
    term.write("\x1b[13;30HPress i to insert");

    term.wasmTerm?.update();
    term.wasmTerm?.clearDirty();

    const line11_initial_getLine = getLineContent(term, 11);
    const line11_initial_viewport = getViewportLineContent(term, 11);
    expect(line11_initial_getLine).toContain("Welcome to Vim!");
    expect(line11_initial_viewport).toContain("Welcome to Vim!");
    expect(line11_initial_getLine).toBe(line11_initial_viewport);

    // Simulates typing at the top (vim insert mode). Writes row 0 without clearing the middle.
    term.write("\x1b[1;1H");
    term.write("typing here");

    term.wasmTerm?.update();
    term.wasmTerm?.clearDirty();

    const line0_getLine = getLineContent(term, 0);
    const line0_viewport = getViewportLineContent(term, 0);
    expect(line0_getLine).toBe("typing here");
    expect(line0_viewport).toBe("typing here");
    expect(line0_getLine).toBe(line0_viewport);

    // Both methods must return the same data.
    const line11_getLine = getLineContent(term, 11);
    const line11_viewport = getViewportLineContent(term, 11);

    console.log("After typing at top:");
    console.log("  line11 via getLine:", JSON.stringify(line11_getLine));
    console.log("  line11 via viewport:", JSON.stringify(line11_viewport));

    expect(line11_getLine).toContain("Welcome to Vim!");
    expect(line11_viewport).toContain("Welcome to Vim!");
    expect(line11_getLine).toBe(line11_viewport);

    term.dispose();
  });

  test("cells should have correct codepoints after clearing", async () => {
    const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
    const container = document.createElement("div");
    term.open(container);

    term.write("\x1b[?1049h");

    term.write("\x1b[12;30HWelcome!");

    const line11 = term.wasmTerm?.getLine(11);
    const welcomeCell = line11?.[29]; // 0-indexed, so col 30 is index 29
    console.log("Welcome cell:", welcomeCell);
    expect(welcomeCell?.codepoint).toBe("W".charCodeAt(0));

    term.wasmTerm?.clearDirty();

    term.write("\x1b[12;1H\x1b[K");

    // An empty cell has codepoint 0 or 32.
    const line11After = term.wasmTerm?.getLine(11);
    const clearedCell = line11After?.[29];
    console.log("Cleared cell:", clearedCell);
    expect(clearedCell?.codepoint === 0 || clearedCell?.codepoint === 32).toBe(true);

    term.dispose();
  });

  test("multiple render cycles should not lose data", async () => {
    const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
    const container = document.createElement("div");
    term.open(container);

    term.write("\x1b[?1049h");

    term.write("\x1b[1;1HROW_0");
    term.write("\x1b[6;1HROW_5");
    term.write("\x1b[11;1HROW_10");
    term.write("\x1b[16;1HROW_15");
    term.write("\x1b[21;1HROW_20");

    for (let i = 0; i < 10; i++) {
      term.wasmTerm?.update();
      term.wasmTerm?.clearDirty();

      term.write(`\x1b[1;1H\x1b[KIteration ${i}`);
    }

    term.wasmTerm?.update();

    const results: Record<number, { getLine: string; viewport: string }> = {};
    for (const row of [0, 5, 10, 15, 20]) {
      results[row] = {
        getLine: getLineContent(term, row),
        viewport: getViewportLineContent(term, row),
      };
      console.log(`Row ${row}:`, results[row]);
    }

    expect(results[0].getLine).toBe("Iteration 9");
    expect(results[0].viewport).toBe("Iteration 9");

    expect(results[5].getLine).toBe("ROW_5");
    expect(results[5].viewport).toBe("ROW_5");
    expect(results[10].getLine).toBe("ROW_10");
    expect(results[10].viewport).toBe("ROW_10");
    expect(results[15].getLine).toBe("ROW_15");
    expect(results[15].viewport).toBe("ROW_15");
    expect(results[20].getLine).toBe("ROW_20");
    expect(results[20].viewport).toBe("ROW_20");

    term.dispose();
  });

  test("can enter alternate screen and write content", async () => {
    const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
    const container = document.createElement("div");
    term.open(container);

    term.write("\x1b[?1049h");
    expect(term.wasmTerm?.isAlternateScreen()).toBe(true);

    term.write("Hello World");
    expect(getLineContent(term, 0)).toBe("Hello World");

    term.dispose();
  });

  test("writing to line 0 should not affect content on line 10", async () => {
    const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
    const container = document.createElement("div");
    term.open(container);

    term.write("\x1b[?1049h");
    term.write("\x1b[11;1HMIDDLE_CONTENT");
    expect(getLineContent(term, 10)).toBe("MIDDLE_CONTENT");
    expect(isLineEmpty(term, 0)).toBe(true);

    term.wasmTerm?.clearDirty();

    term.write("\x1b[1;1HTOP_CONTENT");
    expect(getLineContent(term, 0)).toBe("TOP_CONTENT");
    expect(getLineContent(term, 10)).toBe("MIDDLE_CONTENT");

    term.dispose();
  });

  test("erasing display should clear all content including middle", async () => {
    const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
    const container = document.createElement("div");
    term.open(container);

    term.write("\x1b[?1049h");
    term.write("\x1b[11;1HMIDDLE_CONTENT");
    expect(getLineContent(term, 10)).toBe("MIDDLE_CONTENT");

    term.wasmTerm?.clearDirty();
    term.write("\x1b[2J");
    expect(isLineEmpty(term, 10)).toBe(true);

    term.dispose();
  });

  test("simulating vim-like behavior: welcome screen then typing", async () => {
    const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
    const container = document.createElement("div");
    term.open(container);

    term.write("\x1b[?1049h");
    term.write("\x1b[2J");
    term.write("\x1b[12;30HWelcome to Vim!");
    term.write("\x1b[13;30HPress i to insert");

    expect(getLineContent(term, 11)).toContain("Welcome to Vim!");
    expect(getLineContent(term, 12)).toContain("Press i to insert");

    term.wasmTerm?.clearDirty();
    term.write("\x1b[1;1H\x1b[J");

    expect(isLineEmpty(term, 0)).toBe(true);
    expect(isLineEmpty(term, 11)).toBe(true);
    expect(isLineEmpty(term, 12)).toBe(true);

    term.dispose();
  });

  test("a partial update leaves the rows between two changed ones alone", async () => {
    const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
    const container = document.createElement("div");
    term.open(container);

    term.write("\x1b[?1049h");
    term.write("\x1b[11;1HMIDDLE_LINE");

    term.wasmTerm?.update();
    expect(getLineContent(term, 10)).toBe("MIDDLE_LINE");
    term.wasmTerm?.clearDirty();

    for (let i = 0; i < 5; i++) {
      term.write("\x1b[1;1H\x1b[K");
      term.write(`Typing iteration ${i}`);
      term.wasmTerm?.update();
      term.wasmTerm?.clearDirty();
    }

    expect(getLineContent(term, 0)).toBe("Typing iteration 4");
    expect(getLineContent(term, 10)).toBe("MIDDLE_LINE");

    term.dispose();
  });

  test("getLine returns fresh data after each update", async () => {
    const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
    const container = document.createElement("div");
    term.open(container);

    term.write("\x1b[?1049h");
    term.write("INITIAL");
    expect(getLineContent(term, 0)).toBe("INITIAL");

    term.write("\x1b[1;1HCHANGED");
    expect(getLineContent(term, 0)).toBe("CHANGED");

    term.dispose();
  });

  test("full viewport retrieval reflects actual terminal state", async () => {
    const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
    const container = document.createElement("div");
    term.open(container);

    term.write("\x1b[?1049h");
    term.write("\x1b[2J");
    term.write("\x1b[1;1HLINE_0");
    term.write("\x1b[6;1HLINE_5");
    term.write("\x1b[11;1HLINE_10");
    term.write("\x1b[16;1HLINE_15");
    term.write("\x1b[21;1HLINE_20");

    expect(getLineContent(term, 0)).toBe("LINE_0");
    expect(getLineContent(term, 5)).toBe("LINE_5");
    expect(getLineContent(term, 10)).toBe("LINE_10");
    expect(getLineContent(term, 15)).toBe("LINE_15");
    expect(getLineContent(term, 20)).toBe("LINE_20");

    expect(isLineEmpty(term, 1)).toBe(true);
    expect(isLineEmpty(term, 7)).toBe(true);
    expect(isLineEmpty(term, 12)).toBe(true);

    term.dispose();
  });

  test("ED (Erase Display) sequences work correctly in alternate screen", async () => {
    const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
    const container = document.createElement("div");
    term.open(container);

    term.write("\x1b[?1049h");
    for (let i = 0; i < 24; i++) {
      term.write(`\x1b[${i + 1};1HRow ${i.toString().padStart(2, "0")}`);
    }

    expect(getLineContent(term, 0)).toBe("Row 00");
    expect(getLineContent(term, 10)).toBe("Row 10");
    expect(getLineContent(term, 23)).toBe("Row 23");

    term.wasmTerm?.clearDirty();
    term.write("\x1b[2J");

    for (let i = 0; i < 24; i++) {
      expect(isLineEmpty(term, i)).toBe(true);
    }

    term.dispose();
  });

  test("ED 0 (erase from cursor to end) works correctly", async () => {
    const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
    const container = document.createElement("div");
    term.open(container);

    term.write("\x1b[?1049h");
    for (let i = 0; i < 24; i++) {
      term.write(`\x1b[${i + 1};1HRow ${i.toString().padStart(2, "0")}`);
    }

    term.wasmTerm?.clearDirty();
    term.write("\x1b[11;1H\x1b[J");

    expect(getLineContent(term, 0)).toBe("Row 00");
    expect(getLineContent(term, 9)).toBe("Row 09");

    for (let i = 10; i < 24; i++) {
      expect(isLineEmpty(term, i)).toBe(true);
    }

    term.dispose();
  });

  test("multiple update/clearDirty cycles maintain correct state", async () => {
    const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
    const container = document.createElement("div");
    term.open(container);

    term.write("\x1b[?1049h");

    term.write("\x1b[11;1HMIDDLE");
    term.wasmTerm?.update();
    expect(getLineContent(term, 10)).toBe("MIDDLE");
    term.wasmTerm?.clearDirty();

    term.write("\x1b[1;1HTOP");
    term.wasmTerm?.update();
    expect(getLineContent(term, 0)).toBe("TOP");
    expect(getLineContent(term, 10)).toBe("MIDDLE");
    term.wasmTerm?.clearDirty();

    term.write("\x1b[11;1H\x1b[K");
    term.wasmTerm?.update();
    expect(getLineContent(term, 0)).toBe("TOP");
    expect(isLineEmpty(term, 10)).toBe(true);
    term.wasmTerm?.clearDirty();

    term.wasmTerm?.update();
    expect(getLineContent(term, 0)).toBe("TOP");
    expect(isLineEmpty(term, 10)).toBe(true);

    term.dispose();
  });

  test("clearing a line marks it dirty", async () => {
    const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
    const container = document.createElement("div");
    term.open(container);

    term.write("\x1b[?1049h");
    term.write("\x1b[11;1HMIDDLE");
    term.wasmTerm?.update();
    term.wasmTerm?.clearDirty();

    term.wasmTerm?.update();
    expect(term.wasmTerm?.isRowDirty(10)).toBeFalsy();

    term.write("\x1b[11;1H\x1b[K");
    term.wasmTerm?.update();
    expect(term.wasmTerm?.isRowDirty(10)).toBeTruthy();

    term.dispose();
  });

  test("ED sequence marks all affected rows dirty", async () => {
    const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
    const container = document.createElement("div");
    term.open(container);

    term.write("\x1b[?1049h");
    for (let i = 0; i < 24; i++) {
      term.write(`\x1b[${i + 1};1HRow${i}`);
    }
    term.wasmTerm?.update();
    term.wasmTerm?.clearDirty();

    term.write("\x1b[6;1H\x1b[J");
    term.wasmTerm?.update();

    for (let i = 0; i < 5; i++) {
      expect(term.wasmTerm?.isRowDirty(i)).toBeFalsy();
    }
    for (let i = 5; i < 24; i++) {
      expect(term.wasmTerm?.isRowDirty(i)).toBeTruthy();
    }

    term.dispose();
  });

  test("getViewport and getLine return consistent data", async () => {
    const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
    const container = document.createElement("div");
    term.open(container);

    term.write("\x1b[?1049h");
    term.write("\x1b[5;1HVIEWPORT_TEST");

    const lineContent = getLineContent(term, 4);
    const viewport = term.wasmTerm?.getViewport();
    const viewportLineContent = viewport
      ?.slice(4 * 80, 5 * 80)
      .map((c) => String.fromCodePoint(c.codepoint || 32))
      .join("")
      .trimEnd();

    expect(lineContent).toBe("VIEWPORT_TEST");
    expect(viewportLineContent).toBe("VIEWPORT_TEST");

    term.dispose();
  });
});

describe("Selection with Scrollback", () => {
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

  test("should select correct text from scrollback buffer", async () => {
    if (!container) return;

    const term = await createIsolatedTerminal({ cols: 80, rows: 24, scrollback: 1000 });
    term.open(container!);

    for (let i = 0; i < 100; i++) {
      const lineNum = i.toString().padStart(3, "0");
      term.write(`Line ${lineNum}: This is line number ${i}\r\n`);
    }

    // At this point, the screen buffer shows lines 77-99 (last 23 lines)
    // The scrollback buffer contains lines 0-76 (77 lines total)

    term.scrollLines(-50);
    expect(term.getViewportY()).toBe(50);

    // Scrollback length is 77 and viewportY is 50, so viewport row r shows scrollback offset 27 + r.
    // Rows 5 to 7 select lines 032 to 034.

    setSelectionViewportRelative(term, 0, 5, 20, 7);

    const selMgr = (term as any).selectionManager;
    if (selMgr) {
      const selectedText = selMgr.getSelection();

      expect(selectedText).toContain("Line 032");
      expect(selectedText).toContain("Line 033");
      expect(selectedText).toContain("Line 034");

      expect(selectedText).not.toContain("Line 076");
      expect(selectedText).not.toContain("Line 077");
      expect(selectedText).not.toContain("Line 078");
    }

    term.dispose();
  });

  test("should select correct text when selection spans scrollback and screen", async () => {
    if (!container) return;

    const term = await createIsolatedTerminal({ cols: 80, rows: 24, scrollback: 1000 });
    term.open(container!);

    for (let i = 0; i < 100; i++) {
      term.write(`Line ${i.toString().padStart(3, "0")}\r\n`);
    }

    term.scrollLines(-10);
    expect(term.getViewportY()).toBe(10);

    // Now viewport shows:
    // - Top 10 rows: scrollback content (lines 67-76)
    // - Bottom 14 rows: screen buffer content (lines 77-90)

    setSelectionViewportRelative(term, 0, 8, 10, 12);

    const selMgr = (term as any).selectionManager;
    if (selMgr) {
      const selectedText = selMgr.getSelection();

      // Row 8 is in scrollback (scrollback offset: 77-10+8 = 75)
      // Row 9 is in scrollback (offset 76)
      // Rows 10-12 are in screen (screen rows 0-2, which are lines 77-79)
      expect(selectedText).toContain("Line 075");
      expect(selectedText).toContain("Line 076");
      expect(selectedText).toContain("Line 077");
      expect(selectedText).toContain("Line 078");
      expect(selectedText).toContain("Line 079");
    }

    term.dispose();
  });

  test("should select correct text when not scrolled (viewportY = 0)", async () => {
    if (!container) return;

    const term = await createIsolatedTerminal({ cols: 80, rows: 24, scrollback: 1000 });
    term.open(container!);

    for (let i = 0; i < 100; i++) {
      term.write(`Line ${i.toString().padStart(3, "0")}\r\n`);
    }

    expect(term.getViewportY()).toBe(0);

    setSelectionViewportRelative(term, 0, 0, 10, 2);

    const selMgr = (term as any).selectionManager;
    if (selMgr) {
      const selectedText = selMgr.getSelection();

      expect(selectedText).toContain("Line 077");
      expect(selectedText).toContain("Line 078");
      expect(selectedText).toContain("Line 079");
    }

    term.dispose();
  });

  test("should select correct text with fractional viewportY (smooth scroll)", async () => {
    if (!container) return;

    const term = await createIsolatedTerminal({ cols: 80, rows: 24, scrollback: 1000 });
    term.open(container!);

    for (let i = 0; i < 100; i++) {
      term.write(`Line ${i.toString().padStart(3, "0")}\r\n`);
    }

    // Simulate a fractional viewportY as produced by smooth scrolling.
    // We set it directly to avoid needing to call private smooth scroll APIs.
    (term as any).viewportY = 10.7;

    expect(term.getViewportY()).toBeCloseTo(10.7);

    // floor(viewportY) = 10 selects scrollback offset 77 - 10 + row, so viewport row 0 is "Line 067".

    setSelectionViewportRelative(term, 0, 0, 10, 1);

    const selMgr = (term as any).selectionManager;
    if (selMgr) {
      const selectedText = selMgr.getSelection();

      expect(selectedText).toContain("Line 067");
      expect(selectedText).toContain("Line 068");
      expect(selectedText).not.toContain("Line 077");
      expect(selectedText).not.toContain("Line 078");
    }

    term.dispose();
  });
  test("should handle selection in pure scrollback content", async () => {
    if (!container) return;

    const term = await createIsolatedTerminal({ cols: 80, rows: 24, scrollback: 1000 });
    term.open(container!);

    for (let i = 0; i < 100; i++) {
      term.write(`Scrollback line ${i.toString().padStart(3, "0")}\r\n`);
    }

    term.scrollToTop();
    const viewportY = term.getViewportY();

    expect(viewportY).toBeGreaterThan(0);

    setSelectionViewportRelative(term, 0, 0, 20, 2);

    const selMgr = (term as any).selectionManager;
    if (selMgr) {
      const selectedText = selMgr.getSelection();

      expect(selectedText).toContain("Scrollback line 000");
      expect(selectedText).toContain("Scrollback line 001");
      expect(selectedText).toContain("Scrollback line 002");

      expect(selectedText).not.toContain("line 099");
      expect(selectedText).not.toContain("line 098");
    }

    term.dispose();
  });
});

describe("Public Mutable Options", () => {
  test("options are publicly accessible and reflect initial values", async () => {
    const term = await createIsolatedTerminal({ cols: 100, rows: 30, scrollback: 5000 });
    expect(term.options).toBeDefined();
    expect(term.options.cols).toBe(100);
    expect(term.options.rows).toBe(30);
    expect(term.options.scrollback).toBe(5000);
  });

  test("options can be mutated at runtime", async () => {
    const term = await createIsolatedTerminal();
    expect(term.options.disableStdin).toBe(false);
    term.options.disableStdin = true;
    expect(term.options.disableStdin).toBe(true);
    term.options.disableStdin = false;
    expect(term.options.disableStdin).toBe(false);
  });
});

describe("Options Proxy handleOptionChange", () => {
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

  test("changing cursorStyle updates renderer", async () => {
    if (!container) return;

    const term = await createIsolatedTerminal({ cursorStyle: "block" });
    term.open(container);

    expect(term.options.cursorStyle).toBe("block");

    term.options.cursorStyle = "underline";

    expect(term.options.cursorStyle).toBe("underline");

    // @ts-ignore - accessing private for test
    const renderer = term.renderer;
    expect(renderer).toBeDefined();
    // @ts-ignore - accessing private for test
    expect(renderer.cursorStyle).toBe("underline");

    term.dispose();
  });

  test("changing cursorBlink starts/stops blink timer", async () => {
    if (!container) return;

    const term = await createIsolatedTerminal({ cursorBlink: false });
    term.open(container);

    expect(term.options.cursorBlink).toBe(false);

    term.options.cursorBlink = true;
    expect(term.options.cursorBlink).toBe(true);

    // @ts-ignore - accessing private for test
    const renderer = term.renderer;
    // @ts-ignore - accessing private for test
    expect(renderer.cursorBlink).toBe(true);
    // @ts-ignore - accessing private for test
    expect(renderer.cursorBlinkInterval).toBeDefined();

    term.options.cursorBlink = false;
    expect(term.options.cursorBlink).toBe(false);
    // @ts-ignore - accessing private for test
    expect(renderer.cursorBlink).toBe(false);

    term.dispose();
  });

  test("changing cols/rows triggers resize", async () => {
    if (!container) return;

    const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
    term.open(container);

    let resizeEventFired = false;
    let resizedCols = 0;
    let resizedRows = 0;

    term.onResize(({ cols, rows }) => {
      resizeEventFired = true;
      resizedCols = cols;
      resizedRows = rows;
    });

    term.options.cols = 100;

    expect(resizeEventFired).toBe(true);
    expect(resizedCols).toBe(100);
    expect(term.cols).toBe(100);

    resizeEventFired = false;
    term.options.rows = 40;

    expect(resizeEventFired).toBe(true);
    expect(resizedRows).toBe(40);
    expect(term.rows).toBe(40);

    term.dispose();
  });

  test("handleOptionChange not called before terminal is open", async () => {
    const term = await createIsolatedTerminal({ cursorStyle: "block" });

    // Changing options before open() should not throw. handleOptionChange checks isOpen
    // internally.
    expect(() => {
      term.options.cursorStyle = "underline";
    }).not.toThrow();

    expect(term.options.cursorStyle).toBe("underline");
  });

  test("changing fontSize updates renderer and resizes canvas", async () => {
    if (!container) return;

    const term = await createIsolatedTerminal({ fontSize: 15, cols: 80, rows: 24 });
    term.open(container);

    // @ts-ignore - accessing private for test
    const renderer = term.renderer;

    // @ts-ignore - accessing private for test
    expect(renderer.fontSize).toBe(15);

    term.options.fontSize = 20;

    expect(term.options.fontSize).toBe(20);

    // @ts-ignore - accessing private for test
    expect(renderer.fontSize).toBe(20);

    // getMetrics returns a copy.
    const metrics = renderer.getMetrics();
    expect(metrics).toBeDefined();
    expect(metrics.width).toBeGreaterThan(0);
    expect(metrics.height).toBeGreaterThan(0);

    term.dispose();
  });

  test("changing fontFamily updates renderer", async () => {
    if (!container) return;

    const term = await createIsolatedTerminal({ fontFamily: "monospace", cols: 80, rows: 24 });
    term.open(container);

    // @ts-ignore - accessing private for test
    const renderer = term.renderer;

    term.options.fontFamily = "Courier New, monospace";

    expect(term.options.fontFamily).toBe("Courier New, monospace");

    // @ts-ignore - accessing private for test
    expect(renderer.fontFamily).toBe("Courier New, monospace");

    term.dispose();
  });

  test("font change clears active selection", async () => {
    if (!container) return;

    const term = await createIsolatedTerminal({ fontSize: 15, cols: 80, rows: 24 });
    term.open(container);

    term.write("Hello World");
    term.select(0, 0, 5);
    expect(term.hasSelection()).toBe(true);

    term.options.fontSize = 20;

    // Selection is cleared because pixel positions changed.
    expect(term.hasSelection()).toBe(false);

    term.dispose();
  });

  test("font change maintains terminal dimensions (cols/rows)", async () => {
    if (!container) return;

    const term = await createIsolatedTerminal({ fontSize: 15, cols: 80, rows: 24 });
    term.open(container);

    const initialCols = term.cols;
    const initialRows = term.rows;

    term.options.fontSize = 20;

    // Cols and rows stay the same; the canvas grows instead.
    expect(term.cols).toBe(initialCols);
    expect(term.rows).toBe(initialRows);

    term.dispose();
  });
});

describe("disableStdin", () => {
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

  test("blocks keyboard input from firing onData when enabled", async () => {
    if (!container) return;

    const term = await createIsolatedTerminal();
    term.open(container);

    const receivedData: string[] = [];
    term.onData((data) => receivedData.push(data));

    term.options.disableStdin = true;

    // Since we can't easily simulate keyboard events, we test via paste() and input().
    term.paste("should-not-appear");
    term.input("also-should-not-appear", true);

    expect(receivedData).toHaveLength(0);

    term.dispose();
  });

  test("allows input when disableStdin is false", async () => {
    if (!container) return;

    const term = await createIsolatedTerminal();
    term.open(container);

    const receivedData: string[] = [];
    term.onData((data) => receivedData.push(data));

    expect(term.options.disableStdin).toBe(false);

    term.paste("hello");
    expect(receivedData.length).toBeGreaterThan(0);
    expect(receivedData.join("")).toContain("hello");

    term.dispose();
  });

  test("can toggle disableStdin at runtime", async () => {
    if (!container) return;

    const term = await createIsolatedTerminal();
    term.open(container);

    const receivedData: string[] = [];
    term.onData((data) => receivedData.push(data));

    term.paste("first");
    expect(receivedData.join("")).toContain("first");

    term.options.disableStdin = true;
    const countBefore = receivedData.length;
    term.paste("blocked");
    expect(receivedData.length).toBe(countBefore);

    term.options.disableStdin = false;
    term.paste("second");
    expect(receivedData.join("")).toContain("second");

    term.dispose();
  });

  test("blocks real keyboard events when disableStdin is true", async () => {
    if (!container) return;

    const term = await createIsolatedTerminal();
    term.open(container);

    const receivedData: string[] = [];
    term.onData((data) => receivedData.push(data));

    term.options.disableStdin = true;

    const keyEvent = new KeyboardEvent("keydown", {
      key: "a",
      code: "KeyA",
      keyCode: 65,
      bubbles: true,
      cancelable: true,
    });
    term.textarea?.dispatchEvent(keyEvent);

    expect(receivedData).toHaveLength(0);

    term.dispose();
  });

  test("sends a key the way the program asked for", async () => {
    if (!container) return;

    const term = await createIsolatedTerminal();
    term.open(container);
    const sent: string[] = [];
    term.onData((data) => sent.push(data));
    const press = (key: string, shiftKey = false) =>
      term.textarea?.dispatchEvent(
        new KeyboardEvent("keydown", { code: key, key, shiftKey, bubbles: true }),
      );

    press("Home");
    press("Enter", true);
    term.write("\x1b[?1h\x1b[>4;2m");
    press("Home");
    press("Enter", true);
    expect(sent).toEqual(["\x1b[H", "\r", "\x1bOH", "\x1b[27;2;13~"]);

    term.dispose();
  });

  test("allows real keyboard events when disableStdin is false", async () => {
    if (!container) return;

    const term = await createIsolatedTerminal();
    term.open(container);

    const receivedData: string[] = [];
    term.onData((data) => receivedData.push(data));

    expect(term.options.disableStdin).toBe(false);

    const keyEvent = new KeyboardEvent("keydown", {
      key: "a",
      code: "KeyA",
      keyCode: 65,
      bubbles: true,
      cancelable: true,
    });
    term.textarea?.dispatchEvent(keyEvent);

    expect(receivedData.length).toBeGreaterThan(0);

    term.dispose();
  });

  test("keyboard events blocked after toggling disableStdin on", async () => {
    if (!container) return;

    const term = await createIsolatedTerminal();
    term.open(container);

    const receivedData: string[] = [];
    term.onData((data) => receivedData.push(data));

    const keyEvent1 = new KeyboardEvent("keydown", {
      key: "a",
      code: "KeyA",
      keyCode: 65,
      bubbles: true,
      cancelable: true,
    });
    term.textarea?.dispatchEvent(keyEvent1);
    expect(receivedData.length).toBeGreaterThan(0);

    const countBefore = receivedData.length;

    term.options.disableStdin = true;

    const keyEvent2 = new KeyboardEvent("keydown", {
      key: "b",
      code: "KeyB",
      keyCode: 66,
      bubbles: true,
      cancelable: true,
    });
    term.textarea?.dispatchEvent(keyEvent2);

    expect(receivedData.length).toBe(countBefore);

    term.dispose();
  });
});

describe("unicode API", () => {
  test("activeVersion returns the active engine Unicode version (18.0.0)", async () => {
    const term = await createIsolatedTerminal();
    expect(term.unicode.activeVersion).toBe("18.0.0");
  });

  test("unicode object is readonly", async () => {
    const term = await createIsolatedTerminal();
    expect(term.unicode).toBeDefined();
    expect(typeof term.unicode.activeVersion).toBe("string");
  });

  test("OSC 2 title with BEL terminator updates title without firing bell", async () => {
    const term = await createIsolatedTerminal();
    term.open(document.createElement("div"));
    const titles: string[] = [];
    let bells = 0;
    term.onTitleChange((title) => titles.push(title));
    term.onBell(() => bells++);

    term.write("\x1b]2;hello\x07");
    expect(titles).toEqual(["hello"]);
    expect(bells).toBe(0);

    // Uint8Array and chunk-split titles also work.
    term.write(new TextEncoder().encode("\x1b]2;byte-title\x1b\\"));
    term.write("\x1b]2;chunk-");
    term.write("split\x07");
    expect(titles).toEqual(["hello", "byte-title", "chunk-split"]);
    expect(bells).toBe(0);

    // Consecutive BEL bytes each emit a bell event.
    term.write("\x07\x07");
    expect(bells).toBe(2);
    term.dispose();
  });

  test("wrapped scrollback rows preserve wrap continuation when copied", async () => {
    const term = await createIsolatedTerminal({ cols: 4, rows: 2 });
    term.open(document.createElement("div"));
    term.write("ABCDEFGHIJKLMNOPQRST");
    expect(term.buffer.active.length).toBeGreaterThanOrEqual(4);
    expect(term.buffer.active.getLine(0)?.isWrapped).toBe(false);
    expect(term.buffer.active.getLine(1)?.isWrapped).toBe(true);
    term.scrollToTop();
    term.selectLines(0, 1);
    expect(term.getSelection()).toBe("ABCDEFGH");
    term.dispose();
  });
});

describe("Grapheme Cluster Support", () => {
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

  test("cell grapheme_len is 0 for simple ASCII characters", async () => {
    const term = await createIsolatedTerminal();
    term.open(container!);
    term.write("Hello");

    const viewport = term.wasmTerm!.getViewport();
    expect(viewport[0].codepoint).toBe(0x48);
    expect(viewport[0].grapheme_len).toBe(0);

    term.dispose();
  });

  test("getGraphemeString returns simple characters correctly", async () => {
    const term = await createIsolatedTerminal();
    term.open(container!);
    term.write("Test");

    const grapheme = term.wasmTerm!.getGraphemeString(0, 0);
    expect(grapheme).toBe("T");

    term.dispose();
  });

  test("getGrapheme returns null for invalid coordinates", async () => {
    const term = await createIsolatedTerminal();
    term.open(container!);
    term.write("Test");

    const result = term.wasmTerm!.getGrapheme(100, 100);
    expect(result).toBeNull();

    term.dispose();
  });

  test("getGrapheme returns array of codepoints", async () => {
    const term = await createIsolatedTerminal();
    term.open(container!);
    term.write("A");

    const codepoints = term.wasmTerm!.getGrapheme(0, 0);
    expect(codepoints).not.toBeNull();
    expect(codepoints!.length).toBeGreaterThanOrEqual(1);
    expect(codepoints![0]).toBe(0x41);

    term.dispose();
  });

  test("grapheme cluster mode 2027 is disabled by default", async () => {
    const term = await createIsolatedTerminal();
    term.open(container!);

    // Off by default, as in libghostty-vt and the frame producer: legacy
    // per-codepoint widths. Programs opt in with DECSET 2027 (DEC private).
    const graphemeClusterEnabled = term.wasmTerm!.getMode(2027, false);
    expect(graphemeClusterEnabled).toBe(false);

    term.dispose();
  });
});

describe("Write Behavior", () => {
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

  test("writes are processed immediately after open", async () => {
    if (!container) return;

    const term = await createIsolatedTerminal();
    term.open(container);

    term.write("Line1\r\n");
    term.write("Line2\r\n");
    term.write("Line3\r\n");

    const line0 = term.buffer.active.getLine(0)?.translateToString().trim();
    const line1 = term.buffer.active.getLine(1)?.translateToString().trim();
    const line2 = term.buffer.active.getLine(2)?.translateToString().trim();

    expect(line0).toBe("Line1");
    expect(line1).toBe("Line2");
    expect(line2).toBe("Line3");

    term.dispose();
  });

  test("write callbacks are called after processing", async () => {
    if (!container) return;

    const term = await createIsolatedTerminal();
    term.open(container);

    const callbackOrder: number[] = [];

    term.write("First", () => callbackOrder.push(1));
    term.write("Second", () => callbackOrder.push(2));
    term.write("Third", () => callbackOrder.push(3));

    // Give callbacks time to fire (they use requestAnimationFrame)
    await new Promise((r) => setTimeout(r, 50));

    expect(callbackOrder).toEqual([1, 2, 3]);

    term.dispose();
  });
});

describe("Synchronous open()", () => {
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

  test("open() returns void (synchronous)", async () => {
    if (!container) return;

    const term = await createIsolatedTerminal();
    const result = term.open(container);

    expect(result).toBeUndefined();

    term.dispose();
  });

  test("element is set after open", async () => {
    if (!container) return;

    const term = await createIsolatedTerminal();
    term.open(container);

    expect(term.element?.parentElement).toBe(container);
    expect(term.element?.dataset.termsplitTerminalRoot).toBe("");

    term.dispose();
  });

  test("cols and rows are available after open", async () => {
    if (!container) return;

    const term = await createIsolatedTerminal({ cols: 100, rows: 50 });
    term.open(container);

    expect(term.cols).toBe(100);
    expect(term.rows).toBe(50);

    term.dispose();
  });

  test("wasmTerm is available after open", async () => {
    if (!container) return;

    const term = await createIsolatedTerminal();
    term.open(container);

    expect(term.wasmTerm).toBeDefined();

    term.dispose();
  });

  test("resize works after open", async () => {
    if (!container) return;

    const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
    term.open(container);

    term.resize(120, 40);

    expect(term.cols).toBe(120);
    expect(term.rows).toBe(40);

    term.dispose();
  });
});

// invalidateLinkRowsForFrame is a thin delegation onto LinkAddon; the frame-to-dirty-row
// mapping logic itself is unit-tested in link-addon.test.ts.
describe("invalidateLinkRowsForFrame", () => {
  async function harness() {
    const invalidateFromDirty = vi.fn();
    const term = (await createIsolatedTerminal({ cols: 80, rows: 24 })) as any;
    term.linkAddon = { invalidateFromDirty };
    return { term, invalidateFromDirty };
  }

  test("full_redraw delegates a full invalidation", async () => {
    const { term, invalidateFromDirty } = await harness();
    term.invalidateLinkRowsForFrame({ payload: { Full: [] } });
    expect(invalidateFromDirty).toHaveBeenCalledWith(true, []);
  });

  test("partial frame delegates the dirty viewport rows", async () => {
    const { term, invalidateFromDirty } = await harness();
    term.invalidateLinkRowsForFrame({
      payload: { Incremental: [{ y: 0 }, { y: 2 }] },
    });
    expect(invalidateFromDirty).toHaveBeenCalledWith(false, [0, 2]);
  });

  test("no-op when the link addon is not loaded", async () => {
    const { term } = await harness();
    term.linkAddon = undefined;
    expect(() =>
      term.invalidateLinkRowsForFrame({ payload: { Incremental: [{ y: 0 }] } }),
    ).not.toThrow();
  });
});

describe("reattach moves only the owned terminal root", () => {
  const frame = (): FrameUpdate => ({
    sequence: 1,
    payload: { Full: [{ cells: [], wrapped: false }] },
    cursor: { x: 0, y: 0, visible: true, blinking: false, shape: "Block" },
    modes: 0,
    hyperlinks: [],
  });

  function pressEnter(el: HTMLElement) {
    el.dispatchEvent(new KeyboardEvent("keydown", { code: "Enter", key: "Enter", bubbles: true }));
  }

  test("preserves both hosts' children and keeps the textarea input target live", async () => {
    const state = new FrameStateSource();
    state.onFrame(frame());
    const term = await createIsolatedTerminal({ cols: 80, rows: 24, state });

    const oldContainer = document.createElement("div");
    const newContainer = document.createElement("div");
    const oldChild = document.createElement("span");
    const newChild = document.createElement("button");
    oldContainer.appendChild(oldChild);
    newContainer.appendChild(newChild);
    oldContainer.style.outline = "1px solid red";
    newContainer.setAttribute("role", "region");
    document.body.appendChild(oldContainer);
    document.body.appendChild(newContainer);

    term.open(oldContainer);
    const root = term.element!;
    expect(term.hostElement).toBe(oldContainer);
    expect(root.parentElement).toBe(oldContainer);

    term.reattach(newContainer);
    expect(term.element).toBe(root);
    expect(term.hostElement).toBe(newContainer);
    expect(root.parentElement).toBe(newContainer);
    expect(oldContainer.children).toHaveLength(1);
    expect(oldContainer.firstElementChild).toBe(oldChild);
    expect(newContainer.contains(newChild)).toBe(true);
    expect(newContainer.contains(root)).toBe(true);
    expect(oldContainer.style.outline).toBe("red solid 1px");
    expect(newContainer.getAttribute("role")).toBe("region");

    const keys: TerminalKeyInput[] = [];
    term.onTerminalKeyInput((key) => keys.push(key));

    pressEnter(term.textarea!);
    expect(keys).toHaveLength(1);
    expect(keys[0]?.key).toBe(Key.ENTER);

    const after = keys.length;
    pressEnter(oldContainer);
    pressEnter(newContainer);
    expect(keys).toHaveLength(after);

    term.dispose();
    oldContainer.remove();
    newContainer.remove();
  });
});

describe("WASM config colors, Kitty keyboard flags, and re-entrant write disposal", () => {
  let container: HTMLElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    container.remove();
  });

  test("preserves default colors for scrollback-only and partial themes, and honors explicit black", async () => {
    const baseline = await createIsolatedTerminal({ cols: 20, rows: 4 });
    baseline.open(container);
    baseline.write("\x1b[32mG");
    baseline.wasmTerm!.update();
    const baselineColors = baseline.wasmTerm!.getColors();
    const baselineGreen = baseline.wasmTerm!.getLine(0)![0];
    baseline.dispose();

    const scrollbackOnly = await createIsolatedTerminal({ cols: 20, rows: 4, scrollback: 500 });
    scrollbackOnly.open(container);
    scrollbackOnly.write("\x1b[32mG");
    scrollbackOnly.wasmTerm!.update();
    expect(scrollbackOnly.wasmTerm!.getColors()).toEqual(baselineColors);
    const scrollbackGreen = scrollbackOnly.wasmTerm!.getLine(0)![0];
    expect([scrollbackGreen.fg_r, scrollbackGreen.fg_g, scrollbackGreen.fg_b]).toEqual([
      baselineGreen.fg_r,
      baselineGreen.fg_g,
      baselineGreen.fg_b,
    ]);
    scrollbackOnly.dispose();

    const partial = await createIsolatedTerminal({
      cols: 20,
      rows: 4,
      theme: { red: "#ff0000" },
    });
    partial.open(container);
    partial.write("\x1b[31mR\x1b[32mG");
    partial.wasmTerm!.update();
    const line = partial.wasmTerm!.getLine(0)!;
    expect([line[0].fg_r, line[0].fg_g, line[0].fg_b]).toEqual([0xff, 0x00, 0x00]);
    expect([line[1].fg_r, line[1].fg_g, line[1].fg_b]).toEqual([
      baselineGreen.fg_r,
      baselineGreen.fg_g,
      baselineGreen.fg_b,
    ]);
    expect(partial.wasmTerm!.getColors()).toEqual(baselineColors);
    partial.dispose();

    const explicitBlack = await createIsolatedTerminal({
      cols: 20,
      rows: 4,
      theme: { background: "#ffffff", foreground: "#000000" },
    });
    explicitBlack.open(container);
    expect(explicitBlack.wasmTerm!.getColors().background).toEqual({ r: 0xff, g: 0xff, b: 0xff });
    expect(explicitBlack.wasmTerm!.getColors().foreground).toEqual({ r: 0x00, g: 0x00, b: 0x00 });
    explicitBlack.dispose();
  });

  test("encodes Kitty keyboard flags on the WASM backend and resets on pop", async () => {
    const term = await createIsolatedTerminal({ cols: 40, rows: 10 });
    term.open(container);
    const sent: string[] = [];
    term.onData((data) => sent.push(data));

    // Push Kitty disambiguate (1): Escape must emit CSI 27 u instead of raw ESC.
    term.write("\x1b[>1u");
    term.textarea!.dispatchEvent(
      new KeyboardEvent("keydown", { code: "Escape", key: "Escape", bubbles: true }),
    );
    expect(sent.at(-1)).toBe("\x1b[27u");

    // Push report-all + report-associated (8 | 16 = 24): IME composition commits as key-0 CSI-u.
    term.write("\x1b[>24u");
    term.textarea!.dispatchEvent(new Event("compositionstart", { bubbles: true }));
    const compositionEnd = new Event("compositionend", { bubbles: true });
    Object.defineProperty(compositionEnd, "data", { value: "日" });
    term.textarea!.dispatchEvent(compositionEnd);
    expect(sent.at(-1)).toBe("\x1b[0;;26085u");

    // Pop twice to return to legacy mode (0): Escape must revert to raw ESC.
    term.write("\x1b[<2u");
    term.textarea!.dispatchEvent(
      new KeyboardEvent("keydown", { code: "Escape", key: "Escape", bubbles: true }),
    );
    expect(sent.at(-1)).toBe("\x1b");
    term.dispose();
  });

  test("handles dispose() and reset() inside onData, onBell, and onTitleChange without throwing", async () => {
    for (const action of ["dispose", "reset"] as const) {
      const termData = await createIsolatedTerminal({ cols: 20, rows: 4 });
      termData.open(container);
      termData.onData(() => {
        if (action === "dispose") termData.dispose();
        else termData.reset();
      });
      expect(() => termData.write("\x1b[6n\x07\x1b]2;after\x07")).not.toThrow();
      if (action === "reset") termData.dispose();

      const termBell = await createIsolatedTerminal({ cols: 20, rows: 4 });
      termBell.open(container);
      termBell.onBell(() => {
        if (action === "dispose") termBell.dispose();
        else termBell.reset();
      });
      expect(() => termBell.write("\x07\x07\x1b]2;after\x07")).not.toThrow();
      if (action === "reset") termBell.dispose();

      const termTitle = await createIsolatedTerminal({ cols: 20, rows: 4 });
      termTitle.open(container);
      termTitle.onTitleChange(() => {
        if (action === "dispose") termTitle.dispose();
        else termTitle.reset();
      });
      expect(() => termTitle.write("\x1b]2;one\x07\x1b]2;two\x07")).not.toThrow();
      if (action === "reset") termTitle.dispose();
    }
  });
});

describe("what programs learn about the display (WASM backend)", () => {
  async function openTerminal(options: Parameters<typeof createIsolatedTerminal>[0] = {}) {
    const term = await createIsolatedTerminal({ cols: 10, rows: 3, ...options });
    term.open(document.createElement("div"));
    const sent: string[] = [];
    term.onData((data) => sent.push(data));
    const take = () => sent.splice(0).join("");
    return { term, sent, take };
  }

  test("a theme set after open() reaches the renderer, the cells and the program", async () => {
    const { term, take } = await openTerminal({
      theme: { background: "#101010", foreground: "#eeeeee", red: "#aa0000", cursor: "#00ff00" },
    });
    term.write("\x1b[?2031h\x1b[31mred");
    const setTheme = vi.spyOn(term.renderer!, "setTheme");
    const theme = { background: "#f0f0f0", red: "#bb1122" };
    term.options.theme = theme;

    expect(setTheme).toHaveBeenCalledWith(theme);
    const cell = term.wasmTerm!.getLine(0)![0];
    expect([cell.fg_r, cell.fg_g, cell.fg_b]).toEqual([0xbb, 0x11, 0x22]);
    expect(term.wasmTerm!.getColors().background).toEqual({ r: 0xf0, g: 0xf0, b: 0xf0 });
    // A color that the new theme leaves out takes the default, not the old one.
    expect(term.wasmTerm!.getColors().cursor).toEqual({ r: 0xff, g: 0xff, b: 0xff });
    expect(take()).toBe("\x1b[?997;2n");
    term.write("\x1b]11;?\x07");
    expect(take()).toBe("\x1b]11;rgb:f0f0/f0f0/f0f0\x07");
    term.dispose();
  });

  test("a color that the program set outlives a new theme", async () => {
    const { term } = await openTerminal({ theme: { background: "#101010" } });
    term.write("\x1b]11;#334455\x07");
    term.options.theme = { background: "#202020" };
    expect(term.wasmTerm!.getColors().background).toEqual({ r: 0x33, g: 0x44, b: 0x55 });
    term.write("\x1b]111\x07");
    expect(term.wasmTerm!.getColors().background).toEqual({ r: 0x20, g: 0x20, b: 0x20 });
    term.dispose();
  });

  test("without a theme programs learn the default colors and cells carry them", async () => {
    const { term, take } = await openTerminal();
    term.write("\x1b]10;?\x07\x1b]11;?\x07\x1b]12;?\x07x");
    expect(take()).toBe(
      "\x1b]10;rgb:d4d4/d4d4/d4d4\x07\x1b]11;rgb:1e1e/1e1e/1e1e\x07\x1b]12;rgb:ffff/ffff/ffff\x07",
    );
    const colors = term.wasmTerm!.getColors();
    expect(colors.foreground).toEqual({ r: 0xd4, g: 0xd4, b: 0xd4 });
    expect(colors.background).toEqual({ r: 0x1e, g: 0x1e, b: 0x1e });
    const cell = term.wasmTerm!.getLine(0)![0];
    expect([cell.fg_r, cell.fg_g, cell.fg_b]).toEqual([0xd4, 0xd4, 0xd4]);
    expect([cell.bg_r, cell.bg_g, cell.bg_b]).toEqual([0x1e, 0x1e, 0x1e]);
    term.dispose();
  });

  test("questions for sizes in pixels are answered with the cells on the page", async () => {
    const { term, take } = await openTerminal();
    const { width, height } = term.renderer!.getMetrics();
    term.write("\x1b[16t\x1b[14t");
    expect(take()).toBe(`\x1b[6;${height};${width}t\x1b[4;${3 * height};${10 * width}t`);
    term.dispose();
  });

  test("a program with mode 2048 hears of a new grid after the host, and of a new cell size", async () => {
    const { term, sent, take } = await openTerminal();
    const report = (cols: number, rows: number) => {
      const { width, height } = term.renderer!.getMetrics();
      return `\x1b[48;${rows};${cols};${rows * height};${cols * width}t`;
    };
    term.write("\x1b[?2048h");
    expect(take()).toBe(report(10, 3));

    term.onResize(({ cols, rows }) => sent.push(`host ${cols}x${rows} `));
    term.resize(12, 4);
    expect(take()).toBe(`host 12x4 ${report(12, 4)}`);

    const before = report(12, 4);
    term.options.lineHeight = 2;
    expect(report(12, 4)).not.toBe(before);
    expect(take()).toBe(report(12, 4));

    // The new engine state of a reset knows the cells, too.
    term.reset();
    term.write("\x1b[?2048h");
    expect(take()).toBe(report(12, 4));
    term.dispose();
  });
});

describe("write size", () => {
  test("accepts more input than one engine call takes and processes all of it", async () => {
    const term = await createIsolatedTerminal({ cols: 20, rows: 3, scrollback: 10 });
    term.open(document.createElement("div"));
    const big = new Uint8Array(9 * 1024 * 1024);
    big.fill("x".charCodeAt(0));
    expect(() => term.write(big)).not.toThrow();
    term.write("\r\nEND");

    const lines = Array.from({ length: term.buffer.active.length }, (_, row) =>
      term.buffer.active.getLine(row)?.translateToString().trim(),
    );
    expect(lines).toContain("END");
    term.dispose();
  });
});

describe("synchronized output (mode 2026)", () => {
  const begin = "\x1b[?2026h\x1b[H";
  const end = "\x1b[?2026l";
  let raf: ReturnType<typeof installManualAnimationFrames>;
  let term: Terminal;
  /** The first row at each paint. */
  let painted: string[];

  beforeEach(async () => {
    vi.useFakeTimers();
    raf = installManualAnimationFrames();
    painted = [];
    vi.spyOn(CanvasRenderer.prototype, "render").mockImplementation((buffer) => {
      const cells = buffer.getLine(0)!;
      painted.push(String.fromCodePoint(...cells.map((cell) => cell.codepoint || 32)).trim());
      buffer.clearDirty();
    });
    term = await createIsolatedTerminal({ cols: 10, rows: 3, autoFocus: false });
    term.open(document.createElement("div"));
    raf.flush();
    painted.length = 0;
  });

  afterEach(() => {
    term.dispose();
    vi.restoreAllMocks();
    raf.restore();
    vi.useRealTimers();
  });

  test("shows a picture when it is complete", () => {
    term.write(begin + "a");
    raf.flush();
    term.write("b");
    raf.flush();
    expect(painted).toEqual([]);

    term.write("c" + end);
    expect(painted).toEqual(["abc"]);
    raf.flush();
    expect(painted).toEqual(["abc"]);

    term.write("\x1b[Hd");
    raf.flush();
    expect(painted).toEqual(["abc", "dbc"]);
  });

  test("shows a complete picture even if the next one begins in the same output", () => {
    const rendered: string[] = [];
    term.onRender(() => rendered.push(painted.at(-1)!));
    term.write(begin + "a");
    for (const [next, after] of ["bc", "cd", "de"]) {
      raf.flush();
      term.write(new TextEncoder().encode(next + next + end + begin + after));
    }
    raf.flush();
    expect(painted).toEqual(["abb", "ccc", "ddd"]);
    expect(rendered).toEqual(painted);
  });

  test("shows a complete picture whose end arrived in pieces", () => {
    term.write(begin + "a");
    raf.flush();
    for (const piece of end.slice(0, -1)) term.write(piece);
    term.write(end.slice(-1) + begin + "b");
    raf.flush();
    expect(painted).toEqual(["a"]);
  });

  test("waits for at most a second, until the program resets the mode", () => {
    term.write(begin + "half");
    raf.flush();
    vi.advanceTimersByTime(999);
    raf.flush();
    expect(painted).toEqual([]);
    vi.advanceTimersByTime(1);
    raf.flush();
    expect(painted).toEqual(["half"]);
    // A program that ended in the middle of its picture must not slow down the shell after it.
    term.write("\x1b[Hshell");
    raf.flush();
    expect(painted).toEqual(["half", "shell"]);

    term.write(end);
    raf.flush();
    term.write(begin + "next");
    raf.flush();
    expect(painted).toEqual(["half", "shell", "shell"]);
  });

  test("waits again after a picture that took too long", () => {
    term.write(begin + "late");
    raf.flush();
    vi.advanceTimersByTime(1000);
    raf.flush();
    expect(painted).toEqual(["late"]);

    term.write("r" + end + begin + "half");
    raf.flush();
    expect(painted).toEqual(["late", "later"]);
    term.write("s" + end);
    raf.flush();
    expect(painted).toEqual(["late", "later", "halfs"]);
  });

  test("paints at once after a new size", () => {
    term.write(begin + "half");
    raf.flush();
    term.resize(12, 3);
    raf.flush();
    expect(painted).toEqual(["half"]);
  });

  test("leaves no timer behind", () => {
    term.write(begin + "half");
    raf.flush();
    expect(vi.getTimerCount()).toBe(1);
    term.reset();
    expect(vi.getTimerCount()).toBe(0);
    term.write(begin + "half");
    raf.flush();
    raf.flush();
    term.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("reset() (WASM backend)", () => {
  test("clears everything the program set and keeps the terminal the page holds", async () => {
    const term = await createIsolatedTerminal({ cols: 20, rows: 4, scrollback: 100 });
    term.open(document.createElement("div"));
    const titles: string[] = [];
    term.onTitleChange((title) => titles.push(title));
    const initialColors = term.wasmTerm!.getColors();
    term.write("\x1b]10;#abcdef\x07\x1b]11;#334455\x07\x1b]12;#778899\x07");
    term.write(Array.from({ length: 30 }, (_, i) => `row ${i}\r\n`).join(""));
    term.selectAll();
    expect(term.getSelection()).not.toBe("");
    term.scrollLines(-5);
    expect(term.getViewportY()).toBeGreaterThan(0);
    const engine = term.wasmTerm;
    term.write("\x1b[?1049h\x1b[?2004hALT\x1b]2;unfinished");

    term.reset();

    expect(term.wasmTerm).toBe(engine);
    expect(term.getSelection()).toBe("");
    expect(term.getScrollbackLength()).toBe(0);
    expect(term.getViewportY()).toBe(0);
    expect(term.wasmTerm!.isAlternateScreen()).toBe(false);
    expect(term.wasmTerm!.hasBracketedPaste()).toBe(false);
    expect(term.wasmTerm!.getColors()).toEqual(initialColors);
    expect(titles).toEqual([]);

    term.write("after");
    expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe("after");
    term.select(0, 0, 5);
    expect(term.getSelection()).toBe("after");
    term.dispose();
  });
});

describe("selection API counts buffer rows", () => {
  async function openWithHistory() {
    const term = await createIsolatedTerminal({ cols: 8, rows: 2, scrollback: 10 });
    term.open(document.createElement("div"));
    term.write("HIST0\r\nHIST1\r\nLIVE0\r\nLIVE1");
    expect(term.getScrollbackLength()).toBe(2);
    return term;
  }

  test("select() and selectLines() take rows of the scrollback and the screen", async () => {
    const term = await openWithHistory();

    term.select(0, 1, 5);
    expect(term.getSelection()).toBe("HIST1");
    expect(term.getSelectionPosition()).toEqual({ start: { x: 0, y: 1 }, end: { x: 4, y: 1 } });

    term.select(0, 99, 5);
    expect(term.getSelection()).toBe("LIVE1");

    term.selectLines(0, 2);
    expect(
      term
        .getSelection()
        .split("\n")
        .map((line) => line.trimEnd()),
    ).toEqual(["HIST0", "HIST1", "LIVE0"]);
    term.dispose();
  });

  test("selectAll() selects the scrollback and the screen", async () => {
    const term = await openWithHistory();

    term.selectAll();

    expect(
      term
        .getSelection()
        .split("\n")
        .map((line) => line.trimEnd()),
    ).toEqual(["HIST0", "HIST1", "LIVE0", "LIVE1"]);
    term.dispose();
  });

  test("getSelectionPosition() is not clipped to the view", async () => {
    const term = await openWithHistory();
    term.select(0, 0, 5);

    term.scrollToBottom();

    expect(term.getSelectionPosition()).toEqual({ start: { x: 0, y: 0 }, end: { x: 4, y: 0 } });
    expect(term.getSelection()).toBe("HIST0");
    term.dispose();
  });
});
