import { beforeEach, describe, expect, test, vi } from "vitest";
import { createIsolatedTerminal } from "./test-helpers";
import { VtEngine } from "./vt-engine";
import { InputHandler } from "./input-handler";
import { Key, KeyAction, KeyEncoderOption, Mods, type TerminalKeyInput } from "./types";

interface MockKeyboardEvent {
  code: string;
  key: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
  repeat: boolean;
  isComposing?: boolean;
  keyCode?: number;
  getModifierState: (key: string) => boolean;
  preventDefault: () => void;
  stopPropagation: () => void;
}

interface MockClipboardEvent {
  type: string;
  clipboardData: {
    getData: (format: string) => string;
    setData: (format: string, data: string) => void;
  } | null;
  preventDefault: () => void;
  stopPropagation: () => void;
}

interface MockHTMLElement {
  addEventListener: (event: string, handler: (e: any) => void) => void;
  removeEventListener: (event: string, handler: (e: any) => void) => void;
  childNodes: Node[];
  removeChild: (node: Node) => Node;
  appendChild: (node: Node) => Node;
}

function createKeyEvent(
  code: string,
  key: string,
  modifiers: {
    ctrl?: boolean;
    alt?: boolean;
    shift?: boolean;
    meta?: boolean;
    altGraph?: boolean;
    repeat?: boolean;
    keyCode?: number;
  } = {},
): MockKeyboardEvent {
  // Browsers report the layout's character code for letters and digits.
  const derivedKeyCode = /^[a-z0-9]$/i.test(key) ? key.toUpperCase().charCodeAt(0) : undefined;
  return {
    code,
    key,
    keyCode: modifiers.keyCode ?? derivedKeyCode,
    ctrlKey: modifiers.ctrl ?? false,
    altKey: modifiers.alt ?? false,
    shiftKey: modifiers.shift ?? false,
    metaKey: modifiers.meta ?? false,
    repeat: modifiers.repeat ?? false,
    getModifierState: (state) => state === "AltGraph" && (modifiers.altGraph ?? false),
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  };
}

function createClipboardEvent(text: string | null): MockClipboardEvent {
  const data = new Map<string, string>();
  if (text !== null) {
    data.set("text/plain", text);
  }

  return {
    type: "paste",
    clipboardData:
      text !== null
        ? {
            getData: (format: string) => data.get(format) || "",
            setData: (format: string, value: string) => {
              data.set(format, value);
            },
          }
        : null,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  };
}
interface MockCompositionEvent {
  type: string;
  data: string | null;
  preventDefault: () => void;
  stopPropagation: () => void;
}

interface MockInputEvent {
  type: "beforeinput" | "input";
  inputType: string;
  data: string | null;
  isComposing: boolean;
  defaultPrevented: boolean;
  target: { value: string };
  preventDefault: ReturnType<typeof vi.fn>;
}

function createInputEvent(
  type: MockInputEvent["type"],
  inputType: string,
  data: string | null,
  value = data ?? "",
): MockInputEvent {
  const event = {
    type,
    inputType,
    data,
    isComposing: false,
    defaultPrevented: false,
    target: { value },
    preventDefault: vi.fn(),
  } as MockInputEvent;
  event.preventDefault.mockImplementation(() => {
    event.defaultPrevented = true;
  });
  return event;
}

function createCompositionEvent(
  type: "compositionstart" | "compositionupdate" | "compositionend",
  data: string | null,
): MockCompositionEvent {
  return {
    type,
    data,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  };
}
/** What Safari, Chrome and Firefox on macOS have in common. */
const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15)";
const LINUX = "Mozilla/5.0 (X11; Linux x86_64)";

function createMockContainer(userAgent = LINUX): MockHTMLElement & {
  _listeners: Map<string, ((e: any) => void)[]>;
  dispatchEvent: (event: any) => void;
  ownerDocument: { defaultView: { navigator: { userAgent: string } } };
} {
  const listeners = new Map<string, ((e: any) => void)[]>();

  return {
    _listeners: listeners,
    ownerDocument: { defaultView: { navigator: { userAgent } } },
    addEventListener(event: string, handler: (e: any) => void) {
      if (!listeners.has(event)) {
        listeners.set(event, []);
      }
      listeners.get(event)!.push(handler);
    },
    removeEventListener(event: string, handler: (e: any) => void) {
      const handlers = listeners.get(event);
      if (handlers) {
        const index = handlers.indexOf(handler);
        if (index >= 0) {
          handlers.splice(index, 1);
        }
      }
    },
    dispatchEvent(event: any) {
      const handlers = listeners.get(event.type) || [];
      for (const handler of handlers) {
        handler(event);
      }
    },
    childNodes: [] as Node[],
    removeChild(node: Node) {
      const index = this.childNodes.indexOf(node);
      if (index >= 0) {
        this.childNodes.splice(index, 1);
      }
      return node;
    },
    appendChild(node: Node) {
      this.childNodes.push(node);
      return node;
    },
  };
}

function simulateKey(
  container: ReturnType<typeof createMockContainer>,
  event: MockKeyboardEvent,
): void {
  const handlers = container._listeners.get("keydown") || [];
  for (const handler of handlers) {
    handler(event);
  }
}

function simulateKeyUp(
  container: ReturnType<typeof createMockContainer>,
  event: MockKeyboardEvent,
): void {
  const handlers = container._listeners.get("keyup") || [];
  for (const handler of handlers) {
    handler(event);
  }
}

describe("InputHandler", () => {
  let engine: VtEngine;
  let container: ReturnType<typeof createMockContainer>;
  let dataReceived: string[];
  let bellCalled: boolean;

  beforeEach(async () => {
    // Create a fresh VtEngine WASM instance for complete test isolation
    engine = await VtEngine.load();

    container = createMockContainer();

    dataReceived = [];
    bellCalled = false;
  });

  describe("Constructor and Lifecycle", () => {
    test("creates handler and attaches listeners", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      expect(handler.isActive()).toBe(true);
      expect(container._listeners.has("keydown")).toBe(true);
      expect(container._listeners.get("keydown")!.length).toBe(1);
    });

    test("dispose removes listeners and marks inactive", () => {
      const encoderDispose = vi.fn();
      vi.spyOn(engine, "createWasmKeyEncoder").mockReturnValue({
        encode: vi.fn(),
        dispose: encoderDispose,
      } as never);
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      handler.dispose();

      expect(handler.isActive()).toBe(false);
      expect(container._listeners.get("keydown")!.length).toBe(0);
      expect(encoderDispose).toHaveBeenCalledOnce();
    });

    test("dispose is idempotent", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      handler.dispose();
      handler.dispose();

      expect(handler.isActive()).toBe(false);
    });
  });

  describe("Printable Characters", () => {
    test("encodes lowercase letters", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      simulateKey(container, createKeyEvent("KeyA", "a"));
      expect(dataReceived).toEqual(["a"]);

      simulateKey(container, createKeyEvent("KeyZ", "z"));
      expect(dataReceived).toEqual(["a", "z"]);
    });

    test("encodes uppercase letters (with shift)", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      simulateKey(container, createKeyEvent("KeyA", "A", { shift: true }));
      expect(dataReceived).toEqual(["A"]);
    });

    test("encodes digits", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      simulateKey(container, createKeyEvent("Digit0", "0"));
      simulateKey(container, createKeyEvent("Digit5", "5"));
      simulateKey(container, createKeyEvent("Digit9", "9"));

      expect(dataReceived).toEqual(["0", "5", "9"]);
    });

    test("encodes punctuation", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      simulateKey(container, createKeyEvent("Comma", ","));
      simulateKey(container, createKeyEvent("Period", "."));
      simulateKey(container, createKeyEvent("Slash", "/"));

      expect(dataReceived).toEqual([",", ".", "/"]);
    });

    test("encodes space", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      simulateKey(container, createKeyEvent("Space", " "));
      expect(dataReceived).toEqual([" "]);
    });
  });

  describe("IME Composition", () => {
    test("handles composition sequence", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      const startEvent = createCompositionEvent("compositionstart", "");
      container.dispatchEvent(startEvent);

      const updateEvent1 = createCompositionEvent("compositionupdate", "n");
      container.dispatchEvent(updateEvent1);

      // Keydown events during composition should be ignored
      const keyEvent1 = createKeyEvent("KeyN", "n");
      Object.defineProperty(keyEvent1, "isComposing", { value: true });
      simulateKey(container, keyEvent1);

      const updateEvent2 = createCompositionEvent("compositionupdate", "ni");
      container.dispatchEvent(updateEvent2);

      const endEvent = createCompositionEvent("compositionend", "你好");
      container.dispatchEvent(endEvent);

      // Should only receive the final committed text
      expect(dataReceived).toEqual(["你好"]);
    });

    test("ignores keydown during composition", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      container.dispatchEvent(createCompositionEvent("compositionstart", ""));

      const keyEvent = createKeyEvent("KeyA", "a");
      Object.defineProperty(keyEvent, "isComposing", { value: true });
      simulateKey(container, keyEvent);

      const keyEvent229 = createKeyEvent("KeyB", "b");
      Object.defineProperty(keyEvent229, "keyCode", { value: 229 });
      simulateKey(container, keyEvent229);

      expect(dataReceived.length).toBe(0);

      container.dispatchEvent(createCompositionEvent("compositionend", "a"));
      expect(dataReceived).toEqual(["a"]);
    });

    test("never removes host-owned text nodes after composition", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      // Simulate browser inserting text node during composition
      const textNode = { nodeType: 3, textContent: "你好" } as Node;
      container.appendChild(textNode);

      // Also add a non-text node (e.g. canvas) to ensure it's not removed
      const elementNode = { nodeType: 1, nodeName: "CANVAS" } as Node;
      container.appendChild(elementNode);

      expect(container.childNodes.length).toBe(2);

      const endEvent = createCompositionEvent("compositionend", "你好");
      container.dispatchEvent(endEvent);

      expect(container.childNodes).toEqual([textNode, elementNode]);
      expect(dataReceived).toEqual(["你好"]);
    });
  });

  describe("Control Characters", () => {
    test("encodes Ctrl+A", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      simulateKey(container, createKeyEvent("KeyA", "a", { ctrl: true }));

      expect(dataReceived.length).toBe(1);
      expect(dataReceived[0].charCodeAt(0)).toBe(0x01);
    });

    test("encodes Ctrl+C", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      simulateKey(container, createKeyEvent("KeyC", "c", { ctrl: true }));

      expect(dataReceived.length).toBe(1);
      expect(dataReceived[0].charCodeAt(0)).toBe(0x03);
    });

    test("encodes Ctrl+D", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      simulateKey(container, createKeyEvent("KeyD", "d", { ctrl: true }));

      expect(dataReceived.length).toBe(1);
      expect(dataReceived[0].charCodeAt(0)).toBe(0x04);
    });

    test("encodes Ctrl+Z", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      simulateKey(container, createKeyEvent("KeyZ", "z", { ctrl: true }));

      expect(dataReceived.length).toBe(1);
      expect(dataReceived[0].charCodeAt(0)).toBe(0x1a);
    });

    test("Cmd+C allows copy (no data sent)", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      simulateKey(container, createKeyEvent("KeyC", "c", { meta: true }));

      // Cmd+C should NOT send data - it should allow copy operation
      // SelectionManager handles the actual copying
      expect(dataReceived.length).toBe(0);
    });

    test("Ctrl+Shift+C requests a copy with a selection but reaches the PTY without one", () => {
      let selected = true;
      const copySelection = vi.fn();
      new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {},
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        () => selected,
        undefined,
        copySelection,
      );

      // With a selection the chord requests a copy and sends no data.
      const copyEvent = createKeyEvent("KeyC", "C", { ctrl: true, shift: true });
      simulateKey(container, copyEvent);
      expect(copyEvent.preventDefault).toHaveBeenCalled();
      expect(copySelection).toHaveBeenCalledOnce();
      expect(dataReceived).toEqual([]);

      // Without one the chord is encoded and delivered to the application.
      selected = false;
      simulateKey(container, createKeyEvent("KeyC", "C", { ctrl: true, shift: true }));
      expect(dataReceived).toEqual(["\x1b[99;6u"]);

      simulateKey(container, createKeyEvent("KeyC", "c", { ctrl: true }));
      expect(dataReceived).toEqual(["\x1b[99;6u", "\x03"]);
    });
  });

  describe("Special Keys", () => {
    test("encodes Enter", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      simulateKey(container, createKeyEvent("Enter", "Enter"));

      expect(dataReceived.length).toBe(1);
      expect(dataReceived[0]).toBe("\r");
    });

    test("encodes Tab", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      simulateKey(container, createKeyEvent("Tab", "Tab"));

      expect(dataReceived.length).toBe(1);
      expect(dataReceived[0]).toBe("\t");
    });

    test("encodes Escape", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      simulateKey(container, createKeyEvent("Escape", "Escape"));

      expect(dataReceived.length).toBe(1);
      expect(dataReceived[0].charCodeAt(0)).toBe(0x1b);
    });

    test("encodes Backspace", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      simulateKey(container, createKeyEvent("Backspace", "Backspace"));

      expect(dataReceived.length).toBe(1);
      const code = dataReceived[0].charCodeAt(0);
      expect(code === 0x7f || code === 0x08).toBe(true);
    });
  });

  describe("Modified special keys (Shift)", () => {
    const newHandler = () =>
      new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

    // Shift+Tab must emit CSI Z (back-tab). Apps like Claude Code read it to cycle modes.
    // The simple-key fast path must not treat Shift as "no modifier" and emit a plain \t.
    test("Shift+Tab emits CSI Z back-tab (\\x1b[Z)", () => {
      newHandler();
      simulateKey(container, createKeyEvent("Tab", "Tab", { shift: true }));
      expect(dataReceived).toEqual(["\x1b[Z"]);
    });

    // The broader class: every navigation / function key must carry the Shift
    // modifier through to its CSI sequence, not flatten to the unmodified form.
    test.each([
      ["Home", "Home", "\x1b[1;2H"],
      ["End", "End", "\x1b[1;2F"],
      ["PageUp", "PageUp", "\x1b[5;2~"],
      ["PageDown", "PageDown", "\x1b[6;2~"],
      ["Delete", "Delete", "\x1b[3;2~"],
      ["F1", "F1", "\x1b[1;2P"],
    ])("Shift+%s carries the modifier", (code, key, expected) => {
      newHandler();
      simulateKey(container, createKeyEvent(code, key, { shift: true }));
      expect(dataReceived).toEqual([expected]);
    });

    test("Shift+Insert is left to the browser, which pastes", () => {
      newHandler();
      const event = createKeyEvent("Insert", "Insert", { shift: true });
      simulateKey(container, event);
      expect(event.preventDefault).not.toHaveBeenCalled();
      expect(dataReceived).toEqual([]);
    });

    // Guard rails: Enter / Backspace / Escape stay flattened under Shift to match
    // xterm.js and the shiftEnterMode="disabled" contract (bare \r).
    test("Shift+Enter stays a bare CR", () => {
      newHandler();
      simulateKey(container, createKeyEvent("Enter", "Enter", { shift: true }));
      expect(dataReceived).toEqual(["\r"]);
    });

    test("Shift+Backspace stays DEL (\\x7f)", () => {
      newHandler();
      simulateKey(container, createKeyEvent("Backspace", "Backspace", { shift: true }));
      expect(dataReceived).toEqual(["\x7f"]);
    });

    test("Shift+Escape stays a bare ESC", () => {
      newHandler();
      simulateKey(container, createKeyEvent("Escape", "Escape", { shift: true }));
      expect(dataReceived).toEqual(["\x1b"]);
    });

    test("plain Tab is unaffected (still \\t)", () => {
      newHandler();
      simulateKey(container, createKeyEvent("Tab", "Tab"));
      expect(dataReceived).toEqual(["\t"]);
    });
  });

  describe("Arrow Keys", () => {
    test("encodes Up arrow", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      simulateKey(container, createKeyEvent("ArrowUp", "ArrowUp"));

      expect(dataReceived.length).toBe(1);
      // Arrow keys produce ESC[A, ESC[B, ESC[C, ESC[D or ESCOA, ESCOB, ESCOC, ESCOD
      expect(dataReceived[0]).toMatch(/\x1b(\[A|OA)/);
    });

    test("encodes Down arrow", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      simulateKey(container, createKeyEvent("ArrowDown", "ArrowDown"));

      expect(dataReceived.length).toBe(1);
      expect(dataReceived[0]).toMatch(/\x1b(\[B|OB)/);
    });

    test("encodes Left arrow", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      simulateKey(container, createKeyEvent("ArrowLeft", "ArrowLeft"));

      expect(dataReceived.length).toBe(1);
      expect(dataReceived[0]).toMatch(/\x1b(\[D|OD)/);
    });

    test("encodes Right arrow", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      simulateKey(container, createKeyEvent("ArrowRight", "ArrowRight"));

      expect(dataReceived.length).toBe(1);
      expect(dataReceived[0]).toMatch(/\x1b(\[C|OC)/);
    });

    test("sends CSI sequences in normal cursor mode (mode 1 off)", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
        undefined,
        undefined,
        () => 0,
      );

      simulateKey(container, createKeyEvent("ArrowUp", "ArrowUp"));
      simulateKey(container, createKeyEvent("ArrowDown", "ArrowDown"));
      simulateKey(container, createKeyEvent("ArrowLeft", "ArrowLeft"));
      simulateKey(container, createKeyEvent("ArrowRight", "ArrowRight"));

      expect(dataReceived.length).toBe(4);
      expect(dataReceived[0]).toBe("\x1b[A");
      expect(dataReceived[1]).toBe("\x1b[B");
      expect(dataReceived[2]).toBe("\x1b[D");
      expect(dataReceived[3]).toBe("\x1b[C");
    });

    test("sends SS3 sequences in application cursor mode (mode 1 on)", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
        undefined,
        undefined,
        () => 1 << KeyEncoderOption.CURSOR_KEY_APPLICATION,
      );

      simulateKey(container, createKeyEvent("ArrowUp", "ArrowUp"));
      simulateKey(container, createKeyEvent("ArrowDown", "ArrowDown"));
      simulateKey(container, createKeyEvent("ArrowLeft", "ArrowLeft"));
      simulateKey(container, createKeyEvent("ArrowRight", "ArrowRight"));

      expect(dataReceived.length).toBe(4);
      // Application mode: SS3 sequences (ESCOA, ESCOB, ESCOD, ESCOC)
      expect(dataReceived[0]).toBe("\x1bOA");
      expect(dataReceived[1]).toBe("\x1bOB");
      expect(dataReceived[2]).toBe("\x1bOD");
      expect(dataReceived[3]).toBe("\x1bOC");
    });
  });

  describe("Function Keys", () => {
    test("encodes F1", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      simulateKey(container, createKeyEvent("F1", "F1"));

      expect(dataReceived.length).toBe(1);
      // F1 produces ESC[11~ or ESCOP
      expect(dataReceived[0]).toMatch(/\x1b(\[11~|OP)/);
    });

    test("encodes F12", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      simulateKey(container, createKeyEvent("F12", "F12"));

      expect(dataReceived.length).toBe(1);
      // F12 produces ESC[24~
      expect(dataReceived[0].includes("\x1b")).toBe(true);
    });
  });

  describe("Navigation Keys", () => {
    test("encodes Home", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      simulateKey(container, createKeyEvent("Home", "Home"));

      expect(dataReceived.length).toBe(1);
      expect(dataReceived[0].includes("\x1b")).toBe(true);
    });

    test("encodes End", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      simulateKey(container, createKeyEvent("End", "End"));

      expect(dataReceived.length).toBe(1);
      expect(dataReceived[0].includes("\x1b")).toBe(true);
    });

    test("encodes PageUp", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      simulateKey(container, createKeyEvent("PageUp", "PageUp"));

      expect(dataReceived.length).toBe(1);
      expect(dataReceived[0].includes("\x1b")).toBe(true);
    });

    test("encodes PageDown", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      simulateKey(container, createKeyEvent("PageDown", "PageDown"));

      expect(dataReceived.length).toBe(1);
      expect(dataReceived[0].includes("\x1b")).toBe(true);
    });

    test("encodes Delete", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      simulateKey(container, createKeyEvent("Delete", "Delete"));

      expect(dataReceived.length).toBe(1);
      expect(dataReceived[0].includes("\x1b")).toBe(true);
    });

    test("encodes Insert", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      simulateKey(container, createKeyEvent("Insert", "Insert"));

      expect(dataReceived.length).toBe(1);
      expect(dataReceived[0].includes("\x1b")).toBe(true);
    });
  });

  describe("Event Prevention", () => {
    test("prevents default on printable characters", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      const event = createKeyEvent("KeyA", "a");
      simulateKey(container, event);

      expect(event.preventDefault).toHaveBeenCalled();
    });

    test("prevents default on special keys", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      const event = createKeyEvent("Enter", "Enter");
      simulateKey(container, event);

      expect(event.preventDefault).toHaveBeenCalled();
    });

    test("prevents default on Ctrl+keys", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      const event = createKeyEvent("KeyC", "c", { ctrl: true });
      simulateKey(container, event);

      expect(event.preventDefault).toHaveBeenCalled();
    });
  });

  describe("Unknown Keys", () => {
    test("ignores unmapped keys", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      simulateKey(container, createKeyEvent("Unknown", "Unknown"));

      expect(dataReceived.length).toBe(0);
    });
  });

  describe("Modifier Combinations", () => {
    test("handles Ctrl+Shift combinations", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      simulateKey(container, createKeyEvent("KeyA", "A", { ctrl: true, shift: true }));

      expect(dataReceived.length).toBe(1);
      expect(dataReceived[0].length).toBeGreaterThan(0);
    });

    test("handles Alt combinations", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      simulateKey(container, createKeyEvent("KeyA", "a", { alt: true }));

      expect(dataReceived.length).toBe(1);
      expect(dataReceived[0].length).toBeGreaterThan(0);
    });
  });

  describe("Clipboard Operations", () => {
    test("handles paste event", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      const pasteText = "Hello, World!";
      const pasteEvent = createClipboardEvent(pasteText);

      container.dispatchEvent(pasteEvent);

      expect(dataReceived.length).toBe(1);
      expect(dataReceived[0]).toBe(pasteText);
    });

    test("multi-line paste is wrapped by the onPaste sink when supplied", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
        undefined,
        undefined,
        undefined,
        // Simulate Terminal.paste() with bracketed paste enabled.
        (text) => dataReceived.push("\x1b[200~" + text + "\x1b[201~"),
      );

      const pasteText = "Line 1\nLine 2\nLine 3";
      container.dispatchEvent(createClipboardEvent(pasteText));

      expect(dataReceived.length).toBe(1);
      expect(dataReceived[0]).toBe("\x1b[200~" + pasteText + "\x1b[201~");
    });

    test("multi-line paste falls back to raw onData when no onPaste sink", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      const pasteText = "Line 1\nLine 2\nLine 3";
      container.dispatchEvent(createClipboardEvent(pasteText));

      expect(dataReceived.length).toBe(1);
      expect(dataReceived[0]).toBe(pasteText);
    });

    test("ignores paste with no clipboard data without a console message", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      const pasteEvent = createClipboardEvent(null);

      container.dispatchEvent(pasteEvent);

      expect(dataReceived.length).toBe(0);
    });

    test("ignores paste with empty text without a console message", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      const pasteEvent = createClipboardEvent("");

      container.dispatchEvent(pasteEvent);

      expect(dataReceived.length).toBe(0);
    });

    test("allows Ctrl+V to trigger paste", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      // Ctrl+V should NOT call onData callback (lets paste event handle it)
      simulateKey(container, createKeyEvent("KeyV", "v", { ctrl: true }));

      expect(dataReceived.length).toBe(0);
    });

    test("allows Cmd+V to trigger paste", () => {
      const handler = new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {
          bellCalled = true;
        },
      );

      // Cmd+V should NOT call onData callback (lets paste event handle it)
      simulateKey(container, createKeyEvent("KeyV", "v", { meta: true }));

      expect(dataReceived.length).toBe(0);
    });
  });

  describe("Mobile editing gestures", () => {
    test("word/line delete gestures on an empty textarea send chord bytes", () => {
      const term = engine.createTerminal(20, 4);
      new InputHandler(
        engine,
        container as any,
        (data) => dataReceived.push(data),
        () => {},
        undefined,
        undefined,
        () => term.getKeyOptions(),
      );

      container.dispatchEvent(createInputEvent("beforeinput", "deleteWordBackward", null));
      container.dispatchEvent(createInputEvent("beforeinput", "deleteSoftLineBackward", null));
      container.dispatchEvent(createInputEvent("beforeinput", "deleteWordForward", null));
      container.dispatchEvent(createInputEvent("beforeinput", "deleteSoftLineForward", null));

      // Ctrl+W, Ctrl+U, Alt+D, Ctrl+K
      expect(dataReceived).toEqual(["\x17", "\x15", "\x1bd", "\x0b"]);
      term.free();
    });
  });
});

describe("InputHandler — keys the way the program wants them (WASM backend)", () => {
  async function send(output: string, ...events: MockKeyboardEvent[]): Promise<string[]> {
    const engine = await VtEngine.load();
    const term = engine.createTerminal(20, 4);
    term.write(output);
    const container = createMockContainer();
    const sent: string[] = [];
    const handler = new InputHandler(
      engine,
      container as any,
      (data) => sent.push(data),
      () => {},
      undefined,
      undefined,
      () => term.getKeyOptions(),
    );
    for (const event of events) {
      simulateKey(container, event);
      simulateKeyUp(container, event);
    }
    handler.dispose();
    term.free();
    return sent;
  }

  test("Alt+Shift with a letter sends ESC and the capital letter", async () => {
    expect(await send("", createKeyEvent("KeyB", "B", { alt: true, shift: true }))).toEqual([
      "\x1bB",
    ]);
  });

  test("the keypad sends its own sequences once the program asked for them", async () => {
    const keys = [
      createKeyEvent("Numpad5", "5"),
      createKeyEvent("NumpadAdd", "+"),
      createKeyEvent("NumpadEnter", "Enter"),
    ];
    expect(await send("", ...keys)).toEqual(["5", "+", "\r"]);
    expect(await send("\x1b[?1035l\x1b=", ...keys)).toEqual(["\x1bOu", "\x1bOk", "\x1bOM"]);
  });

  test("the keypad moves the cursor while Num Lock is off", async () => {
    const keys = [
      createKeyEvent("Numpad7", "Home"),
      createKeyEvent("Numpad8", "ArrowUp"),
      createKeyEvent("Numpad9", "PageUp"),
      createKeyEvent("Numpad4", "ArrowLeft"),
      createKeyEvent("Numpad5", "Clear"),
      createKeyEvent("Numpad6", "ArrowRight"),
      createKeyEvent("Numpad1", "End"),
      createKeyEvent("Numpad2", "ArrowDown"),
      createKeyEvent("Numpad3", "PageDown"),
      createKeyEvent("Numpad0", "Insert"),
      createKeyEvent("NumpadDecimal", "Delete"),
      createKeyEvent("Numpad7", "Home", { shift: true }),
    ];
    expect((await send("", ...keys)).join(" ").replaceAll("\x1b", "ESC")).toBe(
      "ESC[H ESC[A ESC[5~ ESC[D ESC[E ESC[C ESC[F ESC[B ESC[6~ ESC[2~ ESC[3~ ESC[1;2H",
    );
    expect(await send("", createKeyEvent("Numpad5", "Unidentified"))).toEqual(["\x1b[E"]);
    expect(await send("\x1b[?1h", keys[0])).toEqual(["\x1bOH"]);
    expect(await send("\x1b[=11u", keys[0])).toEqual(["\x1b[57423u", "\x1b[57423;1:3u"]);
  });

  test("the keypad types what the layout has on it", async () => {
    expect(await send("", createKeyEvent("NumpadDecimal", ","))).toEqual([","]);
  });

  test("Alt with a key sends ESC and its character on any layout", async () => {
    // Without a layout map, as in Firefox, the handler cannot know that this is a German keyboard.
    const sent = await send(
      "",
      createKeyEvent("KeyY", "z", { alt: true }),
      createKeyEvent("KeyY", "Z", { alt: true, shift: true }),
      createKeyEvent("Minus", "ß", { alt: true }),
      createKeyEvent("IntlBackslash", "<", { alt: true }),
      createKeyEvent("Space", " ", { alt: true }),
    );
    expect(sent).toEqual(["\x1bz", "\x1bZ", "\x1bß", "\x1b<", "\x1b "]);
  });

  test("Alt next to AltGr leaves the character of AltGr alone", async () => {
    expect(await send("", createKeyEvent("KeyE", "€", { alt: true, altGraph: true }))).toEqual([
      "€",
    ]);
  });

  test("Ctrl with a letter sends its control character on any layout and with Caps Lock", async () => {
    expect(
      await send(
        "",
        createKeyEvent("KeyC", "c", { ctrl: true }),
        createKeyEvent("KeyC", "C", { ctrl: true }),
        createKeyEvent("KeyC", "с", { ctrl: true }),
      ),
    ).toEqual(["\x03", "\x03", "\x03"]);
  });
});

describe("InputHandler — dead keys", () => {
  /**
   * Presses `keys` and returns what goes out. A key with `text` stands for a browser that inserts
   * that text unless the keydown was prevented.
   */
  async function type(
    ...keys: (Parameters<typeof createKeyEvent>[2] & { code: string; key: string; text?: string })[]
  ): Promise<string[]> {
    const container = createMockContainer();
    const sent: string[] = [];
    const handler = new InputHandler(
      await VtEngine.load(),
      container as any,
      (data) => sent.push(data),
      () => {},
    );
    let value = "";
    for (const { code, key, text, ...modifiers } of keys) {
      const event = createKeyEvent(code, key, modifiers);
      simulateKey(container, event);
      if (text !== undefined && vi.mocked(event.preventDefault).mock.calls.length === 0) {
        value += text;
        container.dispatchEvent(createInputEvent("input", "insertText", text, value));
      }
      simulateKeyUp(container, event);
    }
    handler.dispose();
    return sent;
  }

  test("the browser combines a dead key with the next letter", async () => {
    // Chromium on Windows: the second keydown names the plain letter.
    expect(
      await type(
        { code: "Equal", key: "Dead" },
        { code: "KeyE", key: "e", text: "é" },
        { code: "KeyE", key: "e", text: "e" },
      ),
    ).toEqual(["é", "e"]);
  });

  test("Shift may come between a dead key and its letter, and Space gives the bare accent", async () => {
    expect(
      await type(
        { code: "Equal", key: "Dead" },
        { code: "ShiftLeft", key: "Shift", shift: true },
        { code: "KeyE", key: "E", shift: true, text: "É" },
        { code: "Backquote", key: "Dead" },
        { code: "Space", key: " ", text: "^" },
      ),
    ).toEqual(["É", "^"]);
  });

  test("two dead keys in a row give both accents", async () => {
    expect(
      await type(
        { code: "Backquote", key: "Dead" },
        { code: "Backquote", key: "Dead", text: "^^" },
      ),
    ).toEqual(["^^"]);
  });

  test("a dead key with AltGr or with Option is one, too", async () => {
    // AltGr counts as Ctrl and Alt on Windows; Firefox on macOS starts the composition only
    // after this keydown.
    expect(
      await type(
        { code: "Digit2", key: "Dead", ctrl: true, alt: true },
        { code: "KeyN", key: "n", text: "ñ" },
        { code: "KeyE", key: "Dead", alt: true },
      ),
    ).toEqual(["ñ"]);
  });

  test("a key without text after a dead key keeps its meaning", async () => {
    expect(
      await type(
        { code: "Equal", key: "Dead" },
        { code: "ArrowUp", key: "ArrowUp" },
        { code: "KeyA", key: "a", text: "a" },
      ),
    ).toEqual(["\x1b[A", "a"]);
  });
});

describe("InputHandler — text of the hidden textarea (WASM backend)", () => {
  /** A terminal with `output` written to it, its textarea, and what the program receives. */
  async function open(output = "") {
    const term = await createIsolatedTerminal({ cols: 20, rows: 4 });
    term.open(document.createElement("div"));
    term.write(output);
    const sent: string[] = [];
    term.onData((data) => sent.push(data));
    const textarea = term.textarea!;
    const input = (value: string, inputType = "insertText") => {
      textarea.value = value;
      textarea.dispatchEvent(new InputEvent("input", { inputType, bubbles: true }));
    };
    const compose = (value: string, data: string) => {
      textarea.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      textarea.value = value;
      const end = new Event("compositionend", { bubbles: true });
      Object.defineProperty(end, "data", { value: data });
      textarea.dispatchEvent(end);
      input(value, "insertCompositionText");
    };
    return { term, sent, textarea, input, compose };
  }

  test("Backspace of a soft keyboard is encoded as the key is", async () => {
    const backspace = async (output: string) => {
      const { term, sent, textarea, input } = await open(output);
      textarea.dispatchEvent(
        new InputEvent("beforeinput", {
          inputType: "deleteContentBackward",
          bubbles: true,
          cancelable: true,
        }),
      );
      input("ab");
      input("a", "deleteContentBackward");
      term.dispose();
      return sent;
    };
    expect(await backspace("")).toEqual(["\x7f", "ab", "\x7f"]);
    expect(await backspace("\x1b[?67h")).toEqual(["\x08", "ab", "\x08"]);
    // With the report of all keys (8) and of releases (2).
    const key = ["\x1b[127u", "\x1b[127;1:3u"];
    expect(await backspace("\x1b[>10u")).toEqual([...key, "ab", ...key]);
  });

  test("composed text that replaces typed text erases it first", async () => {
    const { term, sent, input, compose } = await open();
    input("ni");
    compose("你", "你");
    compose("你好", "好");
    // The same text again changes nothing.
    compose("你好", "你好");
    expect(sent).toEqual(["ni", "\x7f", "\x7f", "你", "好"]);
    term.dispose();
  });

  test("a composition that ends without text erases what it replaced", async () => {
    const { term, sent, input, compose } = await open();
    input("ni");
    compose("", "");
    expect(sent).toEqual(["ni", "\x7f", "\x7f"]);
    term.dispose();
  });

  test("a long commit arrives whole as associated text", async () => {
    const { term, sent, compose } = await open("\x1b[>24u");
    const text = "a".repeat(4097) + "\u{1f600}".repeat(1500);
    compose(text, text);
    const received = sent.map((report) => {
      const codepoints = /^\x1b\[0;;([\d:]+)u$/.exec(report)![1];
      return codepoints.split(":").map((value) => String.fromCodePoint(Number(value)));
    });
    expect(received.flat().join("")).toBe(text);
    term.dispose();
  });

  test("text that arrives without a composition is associated text, too", async () => {
    const { term, sent, textarea, input } = await open("\x1b[>24u");
    for (const init of [
      { code: "Equal", key: "Dead" },
      { code: "KeyE", key: "e" },
    ]) {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true }),
      );
    }
    input("é");
    expect(sent).toEqual(["\x1b[0;;233u"]);
    term.dispose();
  });

  test("disableStdin stops pasted images, too", async () => {
    const onPasteImage = vi.fn();
    const term = await createIsolatedTerminal({ cols: 20, rows: 4, onPasteImage });
    term.open(document.createElement("div"));
    const paste = () => {
      const event = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", {
        value: { getData: () => "", items: [], files: [] },
      });
      term.textarea!.dispatchEvent(event);
    };
    term.options.disableStdin = true;
    paste();
    expect(onPasteImage).not.toHaveBeenCalled();
    term.options.disableStdin = false;
    paste();
    expect(onPasteImage).toHaveBeenCalledExactlyOnceWith(null);
    term.dispose();
  });
});

describe("InputHandler — frame backend (no local encoder)", () => {
  let container: ReturnType<typeof createMockContainer>;
  let keyEvents: TerminalKeyInput[];
  let textReceived: string[];
  let dataReceived: string[];

  // `kittyFlags` is the live Kitty keyboard flags the InputHandler reads to gate
  // report-all capture (libghostty KittyKeyFlags space; 8 = REPORT_ALL). Defaults to 0,
  // so tests that do not enable report-all keep the default behavior.
  function frameHandler(
    kittyFlags = 0,
    hasSelection?: () => boolean,
    copySelection?: () => void,
  ): InputHandler {
    return new InputHandler(
      null, // no ghostty → no local encoder → emit structured events
      container as any,
      (d) => dataReceived.push(d),
      () => {},
      undefined,
      undefined,
      undefined,
      undefined,
      (ev) => keyEvents.push(ev),
      (t) => textReceived.push(t),
      () => kittyFlags,
      hasSelection,
      undefined,
      copySelection,
    );
  }

  beforeEach(() => {
    container = createMockContainer();
    keyEvents = [];
    textReceived = [];
    dataReceived = [];
  });

  test("printable char emits literal text (not a key event, not onData)", () => {
    frameHandler();
    simulateKey(container, createKeyEvent("KeyA", "a"));
    expect(textReceived).toEqual(["a"]);
    expect(keyEvents).toEqual([]);
    expect(dataReceived).toEqual([]);
  });

  test("mobile input event emits committed textarea text", () => {
    frameHandler();
    const event = createInputEvent("input", "insertText", null, "mobile");
    container.dispatchEvent(event);
    expect(textReceived).toEqual(["mobile"]);
    // The textarea keeps its content so the OS can replace already-typed text
    // (predictive bar, autocorrect); only the unsent diff is emitted later.
    expect(event.target.value).toBe("mobile");
    expect(keyEvents).toEqual([]);
    expect(dataReceived).toEqual([]);
  });

  test("input echo after a physical keydown is not emitted twice", () => {
    frameHandler();
    simulateKey(container, createKeyEvent("KeyA", "a"));
    container.dispatchEvent(createInputEvent("input", "insertText", "a"));
    expect(textReceived).toEqual(["a"]);
  });

  test("mobile beforeinput maps Backspace and Enter to structured keys", () => {
    frameHandler();
    const backspace = createInputEvent("beforeinput", "deleteContentBackward", null);
    const enter = createInputEvent("beforeinput", "insertLineBreak", null);
    container.dispatchEvent(backspace);
    container.dispatchEvent(enter);

    expect(backspace.defaultPrevented).toBe(true);
    expect(enter.defaultPrevented).toBe(true);
    expect(keyEvents).toEqual([
      { action: KeyAction.PRESS, key: Key.BACKSPACE, mods: Mods.NONE, utf8: undefined },
      { action: KeyAction.RELEASE, key: Key.BACKSPACE, mods: Mods.NONE, utf8: undefined },
      { action: KeyAction.PRESS, key: Key.ENTER, mods: Mods.NONE, utf8: undefined },
      { action: KeyAction.RELEASE, key: Key.ENTER, mods: Mods.NONE, utf8: undefined },
    ]);
    expect(textReceived).toEqual([]);
  });

  test("mobile input following compositionend is suppressed as an echo", () => {
    frameHandler();
    container.dispatchEvent(createCompositionEvent("compositionstart", ""));
    container.dispatchEvent(createCompositionEvent("compositionend", "你好"));
    container.dispatchEvent(createInputEvent("input", "insertFromComposition", "你好"));
    expect(textReceived).toEqual(["你好"]);
  });

  // Real WebKit dispatches the follow-up input event in a LATER macrotask than
  // the keydown/compositionend that already emitted the text — echo
  // suppression must survive across tasks, not just same-stack dispatch.
  test("input echo arriving in a later macrotask is still suppressed", async () => {
    frameHandler();
    simulateKey(container, createKeyEvent("KeyA", "a"));
    await new Promise((r) => setTimeout(r));
    container.dispatchEvent(createInputEvent("input", "insertText", "a"));
    expect(textReceived).toEqual(["a"]);
  });

  test("composition echo arriving in a later macrotask is still suppressed", async () => {
    frameHandler();
    container.dispatchEvent(createCompositionEvent("compositionstart", ""));
    container.dispatchEvent(createCompositionEvent("compositionend", "你好"));
    await new Promise((r) => setTimeout(r));
    container.dispatchEvent(createInputEvent("input", "insertFromComposition", "你好"));
    expect(textReceived).toEqual(["你好"]);
  });

  test("a stale echo marker times out instead of swallowing a later identical input", () => {
    vi.useFakeTimers();
    try {
      frameHandler();
      // Emitted at keydown; preventDefault held, so no input event ever fires.
      simulateKey(container, createKeyEvent("KeyA", "a"));
      vi.advanceTimersByTime(1000);
      // A later, unrelated insertion of the same text must still type.
      container.dispatchEvent(createInputEvent("input", "insertText", "a"));
      expect(textReceived).toEqual(["a", "a"]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("the next keydown invalidates a pending echo", () => {
    frameHandler();
    simulateKey(container, createKeyEvent("KeyA", "a")); // marker "a" armed
    simulateKey(container, createKeyEvent("ArrowUp", "ArrowUp"));
    container.dispatchEvent(createInputEvent("input", "insertText", "a"));
    expect(textReceived).toEqual(["a", "a"]);
  });

  test("predictive-bar word tap emits only the minimal diff", () => {
    frameHandler();
    container.dispatchEvent(createInputEvent("input", "insertText", "h", "h"));
    container.dispatchEvent(createInputEvent("input", "insertText", "e", "he"));
    container.dispatchEvent(createInputEvent("input", "insertText", "l", "hel"));
    expect(textReceived).toEqual(["h", "e", "l"]);
    // Tapping the "hello" suggestion replaces the typed prefix in the textarea;
    // only the unsent tail may go to the PTY — not the whole word again.
    container.dispatchEvent(createInputEvent("input", "insertText", "hello", "hello"));
    expect(textReceived).toEqual(["h", "e", "l", "lo"]);
    expect(keyEvents).toEqual([]);
  });

  test("autocorrect replacement erases the diverged tail and types the correction", () => {
    frameHandler();
    container.dispatchEvent(createInputEvent("input", "insertText", "teh", "teh"));
    expect(textReceived).toEqual(["teh"]);
    container.dispatchEvent(createInputEvent("input", "insertReplacementText", "the", "the"));
    // 'teh' -> 'the': common prefix 't', so erase 2 then type "he".
    expect(keyEvents).toEqual([
      { action: KeyAction.PRESS, key: Key.BACKSPACE, mods: Mods.NONE, utf8: undefined },
      { action: KeyAction.RELEASE, key: Key.BACKSPACE, mods: Mods.NONE, utf8: undefined },
      { action: KeyAction.PRESS, key: Key.BACKSPACE, mods: Mods.NONE, utf8: undefined },
      { action: KeyAction.RELEASE, key: Key.BACKSPACE, mods: Mods.NONE, utf8: undefined },
    ]);
    expect(textReceived).toEqual(["teh", "he"]);
  });

  test("delete gestures with buffered text defer to the browser edit and diff", () => {
    frameHandler();
    container.dispatchEvent(createInputEvent("input", "insertText", "hello world", "hello world"));
    const before = createInputEvent("beforeinput", "deleteWordBackward", null, "hello world");
    container.dispatchEvent(before);
    expect(before.defaultPrevented).toBe(false);
    // The browser applied the word delete to the textarea, then fired input.
    container.dispatchEvent(createInputEvent("input", "deleteWordBackward", null, "hello "));
    // Mirror "hello world" -> "hello ": exactly 5 backspaces, nothing typed.
    expect(keyEvents).toEqual(
      Array.from({ length: 5 }, () => [
        { action: KeyAction.PRESS, key: Key.BACKSPACE, mods: Mods.NONE, utf8: undefined },
        { action: KeyAction.RELEASE, key: Key.BACKSPACE, mods: Mods.NONE, utf8: undefined },
      ]).flat(),
    );
    expect(textReceived).toEqual(["hello world"]);
  });

  test("word and line delete gestures on an empty textarea map to terminal chords", () => {
    frameHandler();
    const gestures: Array<[string, Key, Mods, string]> = [
      ["deleteWordBackward", Key.W, Mods.CTRL, "w"],
      ["deleteSoftLineBackward", Key.U, Mods.CTRL, "u"],
      ["deleteHardLineBackward", Key.U, Mods.CTRL, "u"],
      ["deleteWordForward", Key.D, Mods.ALT, "d"],
      ["deleteSoftLineForward", Key.K, Mods.CTRL, "k"],
      ["deleteHardLineForward", Key.K, Mods.CTRL, "k"],
    ];
    for (const [inputType, key, mods, utf8] of gestures) {
      keyEvents.length = 0;
      const event = createInputEvent("beforeinput", inputType, null);
      container.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      expect(keyEvents).toEqual([
        { action: KeyAction.PRESS, key, mods, utf8, unshiftedCodepoint: utf8.codePointAt(0) },
        { action: KeyAction.RELEASE, key, mods, utf8, unshiftedCodepoint: utf8.codePointAt(0) },
      ]);
    }
    expect(textReceived).toEqual([]);
  });

  test("resetBufferedInput drops buffered text so the next commit types whole", () => {
    const handler = frameHandler();
    (container as any).value = "hello";
    container.dispatchEvent(createInputEvent("input", "insertText", "hello", "hello"));
    expect(textReceived).toEqual(["hello"]);

    // Out-of-band input (e.g. a native toolbar key) moved the PTY line state.
    handler.resetBufferedInput();
    expect((container as any).value).toBe("");

    container.dispatchEvent(createInputEvent("input", "insertText", "ls", "ls"));
    expect(textReceived).toEqual(["hello", "ls"]);
    expect(keyEvents).toEqual([]); // no spurious backspaces against the dead line
  });

  test("notifyExternalTextareaWrite resyncs the diff baseline to a programmatic write", () => {
    const handler = frameHandler();
    (container as any).value = "hello";
    container.dispatchEvent(createInputEvent("input", "insertText", "hello", "hello"));
    expect(textReceived).toEqual(["hello"]);

    // A `.value` assignment fires no input event (e.g. the context menu
    // staging the copied selection), so the mirror must be told explicitly.
    (container as any).value = "copied selection";
    handler.notifyExternalTextareaWrite();

    // The next OS-keyboard edit diffs against the real content: no spurious
    // backspaces from the stale baseline, no re-typed selection text.
    container.dispatchEvent(createInputEvent("input", "insertText", "!", "copied selection!"));
    expect(textReceived).toEqual(["hello", "!"]);
    expect(keyEvents).toEqual([]);
  });

  test("Ctrl+Shift+C with a selection requests a copy instead of a key event", () => {
    const copySelection = vi.fn();
    frameHandler(0, () => true, copySelection);
    const copyEvent = createKeyEvent("KeyC", "C", { ctrl: true, shift: true });
    simulateKey(container, copyEvent);
    expect(copyEvent.preventDefault).toHaveBeenCalled();
    expect(copySelection).toHaveBeenCalledOnce();
    expect(keyEvents).toEqual([]);
    expect(textReceived).toEqual([]);
    expect(dataReceived).toEqual([]);
  });

  test("Ctrl+Insert copies a selection and is a key without one", () => {
    const copySelection = vi.fn();
    let selected = true;
    frameHandler(0, () => selected, copySelection);
    simulateKey(container, createKeyEvent("Insert", "Insert", { ctrl: true }));
    expect(copySelection).toHaveBeenCalledOnce();
    expect(keyEvents).toHaveLength(0);
    selected = false;
    simulateKey(container, createKeyEvent("Insert", "Insert", { ctrl: true }));
    expect(copySelection).toHaveBeenCalledOnce();
    expect(keyEvents).toHaveLength(1);
  });

  test("Ctrl+Shift+C without a selection is delivered as a key event", () => {
    frameHandler(0, () => false);
    simulateKey(container, createKeyEvent("KeyC", "C", { ctrl: true, shift: true }));
    expect(keyEvents).toEqual([
      {
        action: KeyAction.PRESS,
        key: Key.C,
        mods: Mods.CTRL | Mods.SHIFT,
        utf8: "C",
        unshiftedCodepoint: 99,
        consumedMods: Mods.SHIFT,
      },
    ]);
    expect(textReceived).toEqual([]);
  });

  test("Option-composed printable char emits literal text, not an Alt key event", () => {
    container = createMockContainer(MAC);
    frameHandler();
    simulateKey(container, createKeyEvent("Digit5", "[", { alt: true }));
    expect(textReceived).toEqual(["["]);
    expect(keyEvents).toEqual([]);
    expect(dataReceived).toEqual([]);
  });

  test("Alt+letter that does not compose text remains a structured Meta-style key", () => {
    frameHandler();
    simulateKey(container, createKeyEvent("KeyA", "a", { alt: true }));
    expect(textReceived).toEqual([]);
    expect(keyEvents).toEqual([
      {
        action: KeyAction.PRESS,
        key: Key.A,
        mods: Mods.ALT,
        utf8: "a",
        unshiftedCodepoint: 97,
        consumedMods: undefined,
      },
    ]);
    expect(dataReceived).toEqual([]);
  });

  test("numpad printable keys emit structured key events for keypad mode", () => {
    frameHandler();
    simulateKey(container, createKeyEvent("Numpad1", "1"));
    expect(textReceived).toEqual([]);
    // Numpad codes have no CODE_TO_PC101_CODEPOINT entry -> unshiftedCodepoint
    // undefined; the producer derives the base from utf8="1".
    expect(keyEvents).toEqual([
      {
        action: KeyAction.PRESS,
        key: Key.KP_1,
        mods: Mods.NONE,
        utf8: "1",
        unshiftedCodepoint: undefined,
        consumedMods: undefined,
      },
    ]);
    expect(dataReceived).toEqual([]);
  });

  test("Ctrl+A emits a structured key event for the producer to encode", () => {
    frameHandler();
    simulateKey(container, createKeyEvent("KeyA", "a", { ctrl: true }));
    expect(textReceived).toEqual([]);
    // Ctrl (no shift) → utf8 is the real char "a", base 'a'=97, no consumedMods.
    expect(keyEvents).toEqual([
      {
        action: KeyAction.PRESS,
        key: Key.A,
        mods: Mods.CTRL,
        utf8: "a",
        unshiftedCodepoint: 97,
        consumedMods: undefined,
      },
    ]);
  });

  test("Enter is a Key event (not the WASM fixed-byte path)", () => {
    frameHandler();
    simulateKey(container, createKeyEvent("Enter", "Enter"));
    expect(keyEvents).toEqual([
      {
        action: KeyAction.PRESS,
        key: Key.ENTER,
        mods: Mods.NONE,
        utf8: undefined,
        unshiftedCodepoint: undefined,
        consumedMods: undefined,
      },
    ]);
  });

  test("Shift+Enter preserves Shift for negotiated producer-side encoding", () => {
    frameHandler(1); // Kitty DISAMBIGUATE
    simulateKey(container, createKeyEvent("Enter", "Enter", { shift: true }));
    expect(keyEvents).toEqual([
      {
        action: KeyAction.PRESS,
        key: Key.ENTER,
        mods: Mods.SHIFT,
        utf8: undefined,
        unshiftedCodepoint: undefined,
        consumedMods: undefined,
      },
    ]);
  });

  test.each<[string, string, Key]>([
    ["Enter", "Enter", Key.ENTER],
    ["Backspace", "Backspace", Key.BACKSPACE],
    ["Escape", "Escape", Key.ESCAPE],
  ])("legacy Shift+%s matches the unmodified compatibility sequence", (code, key, mappedKey) => {
    frameHandler();
    simulateKey(container, createKeyEvent(code, key, { shift: true }));
    expect(keyEvents).toEqual([
      {
        action: KeyAction.PRESS,
        key: mappedKey,
        mods: Mods.NONE,
        utf8: undefined,
        unshiftedCodepoint: undefined,
        consumedMods: undefined,
      },
    ]);
  });

  test("legacy modifier flattening stays symmetric through key release", () => {
    frameHandler(2); // Kitty REPORT_EVENTS without disambiguation
    simulateKey(container, createKeyEvent("Escape", "Escape", { shift: true }));
    simulateKeyUp(container, createKeyEvent("Escape", "Escape", { shift: true }));
    expect(keyEvents).toEqual([
      {
        action: KeyAction.PRESS,
        key: Key.ESCAPE,
        mods: Mods.NONE,
        utf8: undefined,
        unshiftedCodepoint: undefined,
        consumedMods: undefined,
      },
      {
        action: KeyAction.RELEASE,
        key: Key.ESCAPE,
        mods: Mods.NONE,
        utf8: undefined,
        unshiftedCodepoint: undefined,
        consumedMods: undefined,
      },
    ]);
  });

  test("ArrowUp is a Key event with no utf8", () => {
    frameHandler();
    simulateKey(container, createKeyEvent("ArrowUp", "ArrowUp"));
    expect(keyEvents).toEqual([
      {
        action: KeyAction.PRESS,
        key: Key.UP,
        mods: Mods.NONE,
        utf8: undefined,
        unshiftedCodepoint: undefined,
        consumedMods: undefined,
      },
    ]);
  });

  test("Shift+Tab carries the Shift modifier (no consumedMods: Tab has no text char)", () => {
    frameHandler();
    simulateKey(container, createKeyEvent("Tab", "Tab", { shift: true }));
    // Tab is a named key and Shift did not alter a produced char -> no
    // unshiftedCodepoint and no consumedMods.
    expect(keyEvents).toEqual([
      {
        action: KeyAction.PRESS,
        key: Key.TAB,
        mods: Mods.SHIFT,
        utf8: undefined,
        unshiftedCodepoint: undefined,
        consumedMods: undefined,
      },
    ]);
  });

  test("plain Shift+A takes the text path (printable), not a key event", () => {
    frameHandler();
    simulateKey(container, createKeyEvent("KeyA", "A", { shift: true }));
    // A bare Shift+letter is a printable: it emits literal text, never a key
    // event — so it carries no alternate fields. The alternate-key path only
    // matters for keys that take the "key" branch (Ctrl/Alt-modified, numpad).
    expect(textReceived).toEqual(["A"]);
    expect(keyEvents).toEqual([]);
  });

  test("Ctrl+Shift+A reports the produced char, current-layout unshifted char, and consumed Shift", () => {
    frameHandler();
    // Ctrl forces the key path; Shift still altered the produced char ('a'→'A').
    simulateKey(container, createKeyEvent("KeyA", "A", { ctrl: true, shift: true }));
    expect(textReceived).toEqual([]);
    expect(keyEvents).toEqual([
      {
        action: KeyAction.PRESS,
        key: Key.A,
        mods: Mods.CTRL | Mods.SHIFT,
        utf8: "A",
        unshiftedCodepoint: 97,
        consumedMods: Mods.SHIFT,
      },
    ]);
  });

  test("a pressed key emits PRESS then RELEASE on keyup", () => {
    frameHandler();
    simulateKey(container, createKeyEvent("ArrowUp", "ArrowUp"));
    simulateKeyUp(container, createKeyEvent("ArrowUp", "ArrowUp"));
    expect(keyEvents).toEqual([
      {
        action: KeyAction.PRESS,
        key: Key.UP,
        mods: Mods.NONE,
        utf8: undefined,
        unshiftedCodepoint: undefined,
        consumedMods: undefined,
      },
      {
        action: KeyAction.RELEASE,
        key: Key.UP,
        mods: Mods.NONE,
        utf8: undefined,
        unshiftedCodepoint: undefined,
        consumedMods: undefined,
      },
    ]);
    expect(textReceived).toEqual([]);
    expect(dataReceived).toEqual([]);
  });

  test("keyup with no prior keydown emits nothing (press/release symmetry)", () => {
    frameHandler();
    simulateKeyUp(container, createKeyEvent("ArrowUp", "ArrowUp"));
    expect(keyEvents).toEqual([]);
    expect(textReceived).toEqual([]);
    expect(dataReceived).toEqual([]);
  });

  test("keyup on a plain printable emits no RELEASE (printables aren't tracked)", () => {
    frameHandler();
    simulateKey(container, createKeyEvent("KeyA", "a")); // → text, not a tracked key
    simulateKeyUp(container, createKeyEvent("KeyA", "a"));
    expect(keyEvents).toEqual([]);
    expect(textReceived).toEqual(["a"]);
  });

  test("keyup during composition is ignored (no stray RELEASE)", () => {
    frameHandler();
    simulateKey(container, createKeyEvent("ArrowUp", "ArrowUp")); // PRESS tracked
    const up = createKeyEvent("ArrowUp", "ArrowUp");
    up.isComposing = true;
    simulateKeyUp(container, up);
    expect(keyEvents).toEqual([
      {
        action: KeyAction.PRESS,
        key: Key.UP,
        mods: Mods.NONE,
        utf8: undefined,
        unshiftedCodepoint: undefined,
        consumedMods: undefined,
      },
    ]);
  });

  test("Ctrl+A press/release carries the base char so the producer can derive the key code", () => {
    frameHandler();
    simulateKey(container, createKeyEvent("KeyA", "a", { ctrl: true }));
    simulateKeyUp(container, createKeyEvent("KeyA", "a", { ctrl: true }));
    expect(keyEvents).toEqual([
      {
        action: KeyAction.PRESS,
        key: Key.A,
        mods: Mods.CTRL,
        utf8: "a",
        unshiftedCodepoint: 97,
        consumedMods: undefined,
      },
      {
        action: KeyAction.RELEASE,
        key: Key.A,
        mods: Mods.CTRL,
        utf8: "a",
        unshiftedCodepoint: 97,
        consumedMods: undefined,
      },
    ]);
  });

  test("auto-repeat keydown emits REPEAT instead of PRESS", () => {
    frameHandler();
    simulateKey(container, createKeyEvent("ArrowUp", "ArrowUp", { repeat: true }));
    expect(keyEvents).toEqual([
      {
        action: KeyAction.REPEAT,
        key: Key.UP,
        mods: Mods.NONE,
        utf8: undefined,
        unshiftedCodepoint: undefined,
        consumedMods: undefined,
      },
    ]);
  });

  // Kitty REPORT_ALL (0b1000): capture keys the terminal would otherwise pass
  // through (plain printables, bare modifiers) as structured key events.
  const REPORT_ALL = 0b1000;
  // Report-associated (0b10000) adds produced text as a CSI-u field; IME text is
  // only sent as a key-0 event when BOTH it and report-all are active.
  const REPORT_ALL_ASSOC = 0b1000 | 0b10000;

  describe("Kitty report-all (0b1000)", () => {
    test("plain 'a' emits a key event (not text) when report-all is active", () => {
      frameHandler(REPORT_ALL);
      simulateKey(container, createKeyEvent("KeyA", "a"));
      expect(textReceived).toEqual([]);
      expect(keyEvents).toEqual([
        {
          action: KeyAction.PRESS,
          key: Key.A,
          mods: Mods.NONE,
          utf8: "a",
          unshiftedCodepoint: 97,
          consumedMods: undefined,
        },
      ]);
      expect(dataReceived).toEqual([]);
    });

    test("non-ASCII printable key keeps utf8 and uses the layout character as the key code", () => {
      frameHandler(REPORT_ALL_ASSOC);
      simulateKey(container, createKeyEvent("KeyE", "é"));
      expect(textReceived).toEqual([]);
      expect(keyEvents).toEqual([
        {
          action: KeyAction.PRESS,
          key: Key.E,
          mods: Mods.NONE,
          utf8: "é",
          unshiftedCodepoint: "é".codePointAt(0),
          consumedMods: undefined,
        },
      ]);
    });

    test("shifted non-US letters unshift via Unicode case instead of PC-101", () => {
      frameHandler(REPORT_ALL);
      simulateKey(container, createKeyEvent("KeyC", "С", { shift: true }));
      expect(keyEvents).toEqual([
        {
          action: KeyAction.PRESS,
          key: Key.C,
          mods: Mods.SHIFT,
          utf8: "С",
          unshiftedCodepoint: "с".codePointAt(0),
          consumedMods: Mods.SHIFT,
        },
      ]);
    });

    test("keyboard layout map supplies shifted punctuation's current-layout base", () => {
      const handler = frameHandler(REPORT_ALL);
      (handler as any).keyboardLayout = new Map([["Digit2", "é"]]);

      simulateKey(container, createKeyEvent("Digit2", "2", { shift: true }));
      expect(keyEvents).toEqual([
        {
          action: KeyAction.PRESS,
          key: Key.TWO,
          mods: Mods.SHIFT,
          utf8: "2",
          unshiftedCodepoint: "é".codePointAt(0),
          consumedMods: Mods.SHIFT,
        },
      ]);
    });

    test("plain 'a' still emits text (not a key event) when report-all is OFF", () => {
      frameHandler(0);
      simulateKey(container, createKeyEvent("KeyA", "a"));
      expect(textReceived).toEqual(["a"]);
      expect(keyEvents).toEqual([]);
    });

    test("Option-composed text stays literal even when report-all is active", () => {
      container = createMockContainer(MAC);
      frameHandler(REPORT_ALL_ASSOC);
      simulateKey(container, createKeyEvent("Digit5", "[", { alt: true }));
      expect(textReceived).toEqual(["["]);
      expect(keyEvents).toEqual([]);
      expect(dataReceived).toEqual([]);
    });

    test("AltGr-style composed text stays literal even when report-all is active", () => {
      frameHandler(REPORT_ALL_ASSOC);
      simulateKey(container, createKeyEvent("Digit5", "[", { ctrl: true, alt: true }));
      expect(textReceived).toEqual(["["]);
      expect(keyEvents).toEqual([]);
      expect(dataReceived).toEqual([]);
    });

    test("bare Shift (ShiftLeft) emits PRESS then RELEASE when report-all is active", () => {
      frameHandler(REPORT_ALL);
      // event.key for a bare modifier is "Shift"; shiftKey is true on its own press.
      simulateKey(container, createKeyEvent("ShiftLeft", "Shift", { shift: true }));
      simulateKeyUp(container, createKeyEvent("ShiftLeft", "Shift"));
      expect(textReceived).toEqual([]);
      expect(keyEvents).toEqual([
        {
          action: KeyAction.PRESS,
          key: Key.SHIFT_LEFT,
          mods: Mods.SHIFT,
          utf8: undefined,
          unshiftedCodepoint: undefined,
          consumedMods: undefined,
        },
        {
          action: KeyAction.RELEASE,
          key: Key.SHIFT_LEFT,
          mods: Mods.NONE,
          utf8: undefined,
          unshiftedCodepoint: undefined,
          consumedMods: undefined,
        },
      ]);
    });

    test("bare Shift emits nothing when report-all is OFF", () => {
      frameHandler(0);
      simulateKey(container, createKeyEvent("ShiftLeft", "Shift", { shift: true }));
      simulateKeyUp(container, createKeyEvent("ShiftLeft", "Shift"));
      expect(keyEvents).toEqual([]);
      expect(textReceived).toEqual([]);
      expect(dataReceived).toEqual([]);
    });

    test("Cmd+C stays passthrough under report-all (no key event, no text)", () => {
      frameHandler(REPORT_ALL);
      simulateKey(container, createKeyEvent("KeyC", "c", { meta: true }));
      expect(keyEvents).toEqual([]);
      expect(textReceived).toEqual([]);
      expect(dataReceived).toEqual([]);
    });

    test("Cmd+V and Ctrl+V stay passthrough under report-all (paste must keep working)", () => {
      frameHandler(REPORT_ALL);
      simulateKey(container, createKeyEvent("KeyV", "v", { meta: true }));
      simulateKey(container, createKeyEvent("KeyV", "v", { ctrl: true }));
      expect(keyEvents).toEqual([]);
      expect(textReceived).toEqual([]);
      expect(dataReceived).toEqual([]);
    });

    test("a printable captured under report-all releases even if report-all clears before keyup", () => {
      // Press while report-all is on; the handler reads flags live, so to model a
      // mid-keystroke disable we construct a handler whose flags flip via a
      // closure variable.
      let flags = REPORT_ALL;
      new InputHandler(
        null,
        container as any,
        (d) => dataReceived.push(d),
        () => {},
        undefined,
        undefined,
        undefined,
        undefined,
        (ev) => keyEvents.push(ev),
        (t) => textReceived.push(t),
        () => flags,
      );
      simulateKey(container, createKeyEvent("KeyA", "a"));
      flags = 0; // app disabled report-all between down and up
      simulateKeyUp(container, createKeyEvent("KeyA", "a"));
      expect(keyEvents).toEqual([
        {
          action: KeyAction.PRESS,
          key: Key.A,
          mods: Mods.NONE,
          utf8: "a",
          unshiftedCodepoint: 97,
          consumedMods: undefined,
        },
        {
          action: KeyAction.RELEASE,
          key: Key.A,
          mods: Mods.NONE,
          utf8: "a",
          unshiftedCodepoint: 97,
          consumedMods: undefined,
        },
      ]);
      expect(textReceived).toEqual([]);
    });

    test("a customKeyEventHandler veto still gates a chord under report-all", () => {
      // The OS-shortcut gate (EmbeddedTerminal's customKeyEventHandler) must win
      // even under report-all: a vetoed Cmd+K bubbles to the app, not the PTY.
      new InputHandler(
        null,
        container as any,
        (d) => dataReceived.push(d),
        () => {},
        undefined,
        (e) => e.code !== "KeyK",
        undefined,
        undefined,
        (ev) => keyEvents.push(ev),
        (t) => textReceived.push(t),
        () => REPORT_ALL,
      );
      simulateKey(container, createKeyEvent("KeyK", "k", { meta: true }));
      expect(keyEvents).toEqual([]);
      expect(textReceived).toEqual([]);
      expect(dataReceived).toEqual([]);
    });

    test("starting IME composition flushes a RELEASE for any held key", () => {
      frameHandler(REPORT_ALL);
      simulateKey(container, createKeyEvent("ArrowUp", "ArrowUp")); // PRESS tracked
      container.dispatchEvent(createCompositionEvent("compositionstart", ""));
      expect(keyEvents).toEqual([
        {
          action: KeyAction.PRESS,
          key: Key.UP,
          mods: Mods.NONE,
          utf8: undefined,
          unshiftedCodepoint: undefined,
          consumedMods: undefined,
        },
        { action: KeyAction.RELEASE, key: Key.UP, mods: Mods.NONE, utf8: undefined },
      ]);
    });

    test("blur flushes RELEASE for any held key and keyup does not duplicate it", () => {
      frameHandler(REPORT_ALL);
      simulateKey(container, createKeyEvent("ArrowUp", "ArrowUp"));
      container.dispatchEvent({ type: "blur" });
      simulateKeyUp(container, createKeyEvent("ArrowUp", "ArrowUp"));
      expect(keyEvents).toEqual([
        {
          action: KeyAction.PRESS,
          key: Key.UP,
          mods: Mods.NONE,
          utf8: undefined,
          unshiftedCodepoint: undefined,
          consumedMods: undefined,
        },
        { action: KeyAction.RELEASE, key: Key.UP, mods: Mods.NONE, utf8: undefined },
      ]);
    });

    test("dispose flushes RELEASE before clearing held keys", () => {
      const handler = frameHandler(REPORT_ALL);
      simulateKey(container, createKeyEvent("ArrowUp", "ArrowUp"));
      handler.dispose();
      expect(keyEvents).toEqual([
        {
          action: KeyAction.PRESS,
          key: Key.UP,
          mods: Mods.NONE,
          utf8: undefined,
          unshiftedCodepoint: undefined,
          consumedMods: undefined,
        },
        { action: KeyAction.RELEASE, key: Key.UP, mods: Mods.NONE, utf8: undefined },
      ]);
    });

    test("IME commit emits a key=0 (Unidentified) PRESS under report-all + report-associated", () => {
      frameHandler(REPORT_ALL_ASSOC);
      // Composed text has "no known key": under report-all+associated the Kitty
      // protocol reports it as a single PRESS with key code 0 carrying the whole
      // committed string in utf8 — not plain text, and with no RELEASE.
      container.dispatchEvent(createCompositionEvent("compositionstart", ""));
      container.dispatchEvent(createCompositionEvent("compositionend", "你好"));
      expect(keyEvents).toEqual([
        {
          action: KeyAction.PRESS,
          key: Key.UNIDENTIFIED,
          mods: Mods.NONE,
          utf8: "你好",
        },
      ]);
      expect(textReceived).toEqual([]);
      expect(dataReceived).toEqual([]);
    });

    test("IME commit stays plain text under report-all WITHOUT report-associated", () => {
      // report-all alone can't carry composed text (no key, no associated-text
      // field), so a key-0 event would be lossy — fall back to plain text.
      frameHandler(REPORT_ALL);
      container.dispatchEvent(createCompositionEvent("compositionstart", ""));
      container.dispatchEvent(createCompositionEvent("compositionend", "你好"));
      expect(textReceived).toEqual(["你好"]);
      expect(keyEvents).toEqual([]);
    });

    test("IME commit still emits plain text (not a key event) when report-all is OFF", () => {
      frameHandler(0);
      container.dispatchEvent(createCompositionEvent("compositionstart", ""));
      container.dispatchEvent(createCompositionEvent("compositionend", "你好"));
      expect(textReceived).toEqual(["你好"]);
      expect(keyEvents).toEqual([]);
    });

    test("keyup lets the event bubble when report-all is off", () => {
      frameHandler(0);
      simulateKey(container, createKeyEvent("ArrowUp", "ArrowUp"));
      const up = createKeyEvent("ArrowUp", "ArrowUp");
      simulateKeyUp(container, up);
      expect(keyEvents.at(-1)!.action).toBe(KeyAction.RELEASE); // release still sent
      expect(up.stopPropagation).not.toHaveBeenCalled(); // but not consumed
    });

    test("keyup is consumed (stopPropagation) when report-all is on", () => {
      frameHandler(REPORT_ALL);
      simulateKey(container, createKeyEvent("ArrowUp", "ArrowUp"));
      const up = createKeyEvent("ArrowUp", "ArrowUp");
      simulateKeyUp(container, up);
      expect(up.stopPropagation).toHaveBeenCalled();
    });

    test("paste invokes onPasteImage with image File when text/plain is empty", () => {
      const received: Array<File | null> = [];
      const fakeFile = { name: "screenshot.png", type: "image/png" } as File;
      const handler = new InputHandler(
        null,
        container,
        () => {},
        () => {},
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        () => 0,
        () => false,
        (file) => received.push(file),
      );
      container.dispatchEvent({
        type: "paste",
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
        clipboardData: {
          getData: () => "",
          items: [{ type: "image/png", getAsFile: () => fakeFile }],
        },
      });
      expect(received).toEqual([fakeFile]);

      container.dispatchEvent({
        type: "paste",
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
        clipboardData: {
          getData: () => "",
          items: [],
        },
      });
      expect(received).toEqual([fakeFile, null]);
      handler.dispose();
    });
  });
});

describe("InputHandler — macOS shortcuts, keyboard layouts and refused keys", () => {
  const REPORT_ALL = 0b1000;
  const refuse =
    (...keys: string[]) =>
    (event: KeyboardEvent) =>
      !keys.includes(event.key);
  const nextTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  // Longer than the input echo window.
  const afterEchoWindow = () => new Promise<void>((resolve) => setTimeout(resolve, 250));

  async function wasmHandler(
    userAgent: string,
    customKeyEventHandler?: (event: KeyboardEvent) => boolean,
  ) {
    const engine = await VtEngine.load();
    const container = createMockContainer(userAgent);
    const sent: string[] = [];
    new InputHandler(
      engine,
      container as any,
      (data) => sent.push(data),
      () => {},
      undefined,
      customKeyEventHandler,
    );
    return { container, sent };
  }

  function frameHandler(
    userAgent: string,
    kittyFlags = 0,
    customKeyEventHandler?: (event: KeyboardEvent) => boolean,
  ) {
    const container = createMockContainer(userAgent);
    const keyEvents: TerminalKeyInput[] = [];
    const textReceived: string[] = [];
    new InputHandler(
      null,
      container as any,
      () => {},
      () => {},
      undefined,
      customKeyEventHandler,
      undefined,
      undefined,
      (ev) => keyEvents.push(ev),
      (t) => textReceived.push(t),
      () => kittyFlags,
    );
    return { container, keyEvents, textReceived };
  }

  test("Ctrl+V belongs to the program on macOS and stays with the browser elsewhere", async () => {
    const mac = await wasmHandler(MAC);
    simulateKey(mac.container, createKeyEvent("KeyV", "v", { ctrl: true }));
    expect(mac.sent).toEqual(["\x16"]);

    const linux = await wasmHandler(LINUX);
    simulateKey(linux.container, createKeyEvent("KeyV", "v", { ctrl: true }));
    expect(linux.sent).toEqual([]);
  });

  test("on macOS Cmd with a character is left to the browser unless Kitty flags are on", () => {
    const plain = frameHandler(MAC);
    const reload = createKeyEvent("KeyR", "r", { meta: true });
    simulateKey(plain.container, reload);
    expect(reload.preventDefault).not.toHaveBeenCalled();
    expect(plain.keyEvents).toEqual([]);
    expect(plain.textReceived).toEqual([]);

    const kitty = frameHandler(MAC, REPORT_ALL);
    simulateKey(kitty.container, createKeyEvent("KeyR", "r", { meta: true }));
    expect(kitty.keyEvents).toHaveLength(1);
  });

  test("Cmd keys without a character keep their meaning on macOS and Cmd+R still reaches the program elsewhere", () => {
    const mac = frameHandler(MAC);
    simulateKey(mac.container, createKeyEvent("ArrowUp", "ArrowUp", { meta: true }));
    expect(mac.keyEvents).toHaveLength(1);

    const linux = frameHandler(LINUX);
    simulateKey(linux.container, createKeyEvent("KeyR", "r", { meta: true }));
    expect(linux.keyEvents).toHaveLength(1);
  });

  test("shortcuts follow the key code, so a Dvorak layout keeps its letters", async () => {
    // Dvorak: the physical V key types "k", so Ctrl+K is not a paste.
    const dvorak = await wasmHandler(LINUX);
    simulateKey(dvorak.container, createKeyEvent("KeyV", "k", { ctrl: true, keyCode: 75 }));
    expect(dvorak.sent).toEqual(["\x0b"]);

    // Dvorak: the physical D key types "v", so Ctrl+V still pastes.
    simulateKey(dvorak.container, createKeyEvent("KeyD", "v", { ctrl: true, keyCode: 86 }));
    expect(dvorak.sent).toEqual(["\x0b"]);
  });

  for (const later of [false, true]) {
    test(`refused keys send nothing when their input events arrive ${later ? "in a later task" : "at once"}`, async () => {
      const { container, sent } = await wasmHandler(LINUX, refuse("x", "Enter", "Backspace", " "));
      const refusedKeys = [
        ["KeyX", "x", "insertText", "x"],
        ["Enter", "Enter", "insertParagraph", null],
        ["Backspace", "Backspace", "deleteContentBackward", null],
        ["Space", " ", "insertText", " "],
      ] as const;
      for (const [code, key, inputType, data] of refusedKeys) {
        simulateKey(container, createKeyEvent(code, key));
        const beforeInput = createInputEvent("beforeinput", inputType, data);
        container.dispatchEvent(beforeInput);
        expect(beforeInput.defaultPrevented).toBe(true);
        if (later) await nextTask();
        // Some browsers ignore preventDefault on beforeinput and still dispatch input.
        container.dispatchEvent(createInputEvent("input", inputType, data));
      }
      expect(sent).toEqual([]);
    });
  }

  test("the next accepted key works after a refused one", async () => {
    const { container, sent } = await wasmHandler(LINUX, refuse("x"));
    simulateKey(container, createKeyEvent("KeyX", "x"));
    container.dispatchEvent(createInputEvent("beforeinput", "insertText", "x"));
    simulateKey(container, createKeyEvent("KeyA", "a"));
    container.dispatchEvent(createInputEvent("input", "insertText", "a", "a"));
    expect(sent).toEqual(["a"]);
  });

  test("text inserted without a keydown after the echo window is sent", async () => {
    const { container, sent } = await wasmHandler(LINUX, refuse("x"));
    simulateKey(container, createKeyEvent("KeyX", "x"));
    container.dispatchEvent(createInputEvent("beforeinput", "insertText", "x"));
    await afterEchoWindow();
    container.dispatchEvent(createInputEvent("beforeinput", "insertText", "🙂"));
    container.dispatchEvent(createInputEvent("input", "insertText", "🙂"));
    expect(sent).toEqual(["🙂"]);
  });

  test("a paste right after a refused chord is sent", async () => {
    const { container, sent } = await wasmHandler(LINUX, refuse("x"));
    simulateKey(container, createKeyEvent("KeyX", "x"));
    container.dispatchEvent(createClipboardEvent("pasted"));
    expect(sent).toEqual(["pasted"]);
  });

  test("refused keys send nothing on the frame backend, and later text is still delivered", async () => {
    const { container, keyEvents, textReceived } = frameHandler(LINUX, 0, refuse("x"));
    simulateKey(container, createKeyEvent("KeyX", "x"));
    container.dispatchEvent(createInputEvent("beforeinput", "insertText", "x"));
    container.dispatchEvent(createInputEvent("input", "insertText", "x"));
    expect(keyEvents).toEqual([]);
    expect(textReceived).toEqual([]);

    await afterEchoWindow();
    container.dispatchEvent(createInputEvent("input", "insertText", "🙂"));
    expect(textReceived).toEqual(["🙂"]);
  });

  test("refused Enter, Backspace and Space send nothing on the frame backend", () => {
    const { container, keyEvents, textReceived } = frameHandler(
      LINUX,
      0,
      refuse("Enter", "Backspace", " "),
    );
    for (const [code, key, inputType, data] of [
      ["Enter", "Enter", "insertParagraph", null],
      ["Backspace", "Backspace", "deleteContentBackward", null],
      ["Space", " ", "insertText", " "],
    ] as const) {
      simulateKey(container, createKeyEvent(code, key));
      container.dispatchEvent(createInputEvent("beforeinput", inputType, data));
      container.dispatchEvent(createInputEvent("input", inputType, data));
    }
    expect(keyEvents).toEqual([]);
    expect(textReceived).toEqual([]);
  });

  test("a soft keyboard's text right after a refused key is sent", async () => {
    const { container, sent } = await wasmHandler(LINUX, refuse("x"));
    simulateKey(container, createKeyEvent("KeyX", "x"));
    simulateKey(container, createKeyEvent("", "Unidentified", { keyCode: 229 }));
    container.dispatchEvent(createInputEvent("input", "insertText", "a", "a"));
    expect(sent).toEqual(["a"]);
  });
});
