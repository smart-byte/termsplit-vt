/**
 * Test isolation pattern: createIsolatedTerminal() gives each test its own WASM instance.
 */

import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { FrameStateSource } from "./sources/frame-source";
import type { Terminal } from "./terminal";
import { createIsolatedTerminal } from "./test-helpers";

describe("Buffer API", () => {
  let term: Terminal | null = null;
  let container: HTMLElement | null = null;

  beforeEach(async () => {
    if (typeof document !== "undefined") {
      container = document.createElement("div");
      document.body.appendChild(container);
      term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container);
    }
  });

  afterEach(() => {
    if (term) {
      term.dispose();
      term = null;
    }
    if (container && container.parentNode) {
      container.parentNode.removeChild(container);
      container = null;
    }
  });

  describe("BufferNamespace", () => {
    test("should have buffer property", () => {
      expect(term.buffer).toBeDefined();
    });

    test("should have active, normal, and alternate buffers", () => {
      expect(term.buffer.active).toBeDefined();
      expect(term.buffer.normal).toBeDefined();
      expect(term.buffer.alternate).toBeDefined();
    });

    test("active buffer should be normal by default", () => {
      expect(term.buffer.active.type).toBe("normal");
    });

    test("should switch to alternate buffer", () => {
      // Enter alternate screen (smcup)
      term.write("\x1b[?1049h");

      expect(term.buffer.active.type).toBe("alternate");
    });

    test("should switch back to normal buffer", () => {
      term.write("\x1b[?1049h");
      expect(term.buffer.active.type).toBe("alternate");

      // Exit alternate screen (rmcup)
      term.write("\x1b[?1049l");
      expect(term.buffer.active.type).toBe("normal");
    });
  });

  describe("Buffer", () => {
    test("should have correct type", () => {
      expect(term.buffer.normal.type).toBe("normal");
      expect(term.buffer.alternate.type).toBe("alternate");
    });

    test("should track cursor position", () => {
      term.write("Hello");
      const buffer = term.buffer.active;

      expect(buffer.cursorX).toBe(5);
      expect(buffer.cursorY).toBe(0);
    });

    test("should track cursor position after newline", () => {
      term.write("Hello\r\nWorld");
      const buffer = term.buffer.active;

      expect(buffer.cursorX).toBe(5);
      expect(buffer.cursorY).toBe(1);
    });

    test("should have correct length", () => {
      const buffer = term.buffer.normal;
      expect(buffer.length).toBeGreaterThanOrEqual(24);
    });

    test("baseY and viewportY use xterm.js coordinates", () => {
      term.write(Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\r\n"));
      const buffer = term.buffer.active;
      expect(buffer.baseY).toBe(buffer.length - term.rows);
      expect(buffer.viewportY).toBe(buffer.baseY);
      expect(buffer.getLine(buffer.viewportY)!.translateToString(true)).toBe("line 6");

      term.scrollLines(-2);
      expect(buffer.getLine(buffer.viewportY)!.translateToString(true)).toBe("line 4");

      term.write("\x1b[?1049h");
      expect(term.buffer.active.baseY).toBe(0);
      expect(term.buffer.active.viewportY).toBe(0);
    });

    test("should return null cell", () => {
      const buffer = term.buffer.active;
      const nullCell = buffer.getNullCell();

      expect(nullCell.getCode()).toBe(0);
      expect(nullCell.getChars()).toBe("");
      expect(nullCell.getWidth()).toBe(1);
    });
  });

  describe("BufferLine", () => {
    test("should get line from buffer", () => {
      term.write("Hello, World!");
      const buffer = term.buffer.active;
      const line = buffer.getLine(0);

      expect(line).toBeDefined();
      expect(line!.length).toBe(80);
    });

    test("should return undefined for out of bounds line", () => {
      const buffer = term.buffer.active;
      const line = buffer.getLine(10000);

      expect(line).toBeUndefined();
    });

    test("should have correct isWrapped flag", () => {
      term.write("Short line");
      const buffer = term.buffer.active;
      const line = buffer.getLine(0);

      expect(line).toBeDefined();
      expect(line!.isWrapped).toBe(false);
    });

    test("translateToString should return line content", () => {
      term.write("Hello, World!");
      const buffer = term.buffer.active;
      const line = buffer.getLine(0);
      const text = line!.translateToString();

      expect(text).toContain("Hello, World!");
    });

    test("translateToString should trim right when requested", () => {
      term.write("Hello");
      const buffer = term.buffer.active;
      const line = buffer.getLine(0);
      const text = line!.translateToString(true);

      expect(text).toBe("Hello");
      expect(text.length).toBe(5);
    });

    test("translateToString keeps skipped cells as spaces", () => {
      term.write("a\x1b[2Cb 日本");
      expect(term.buffer.active.getLine(0)!.translateToString(true)).toBe("a  b 日本");
    });

    test("translateToString should respect startColumn and endColumn", () => {
      term.write("Hello, World!");
      const buffer = term.buffer.active;
      const line = buffer.getLine(0);
      const text = line!.translateToString(false, 7, 12);

      expect(text).toBe("World");
    });
  });

  describe("BufferCell", () => {
    test("should get cell from line", () => {
      term.write("Hello");
      const buffer = term.buffer.active;
      const line = buffer.getLine(0);
      const cell = line!.getCell(0);

      expect(cell).toBeDefined();
    });

    test("should return undefined for out of bounds cell", () => {
      term.write("Hello");
      const buffer = term.buffer.active;
      const line = buffer.getLine(0);
      const cell = line!.getCell(200);

      expect(cell).toBeUndefined();
    });

    test("getChars should return character", () => {
      term.write("H");
      const buffer = term.buffer.active;
      const line = buffer.getLine(0);
      const cell = line!.getCell(0);

      expect(cell!.getChars()).toBe("H");
    });

    test("getCode should return codepoint", () => {
      term.write("A");
      const buffer = term.buffer.active;
      const line = buffer.getLine(0);
      const cell = line!.getCell(0);

      expect(cell!.getCode()).toBe(65); // 'A' = 65
    });

    test("getWidth should return 1 for normal characters", () => {
      term.write("A");
      const buffer = term.buffer.active;
      const line = buffer.getLine(0);
      const cell = line!.getCell(0);

      expect(cell!.getWidth()).toBe(1);
    });

    test("should detect bold text", () => {
      term.write("\x1b[1mBold\x1b[0m");
      const buffer = term.buffer.active;
      const line = buffer.getLine(0);
      const cell = line!.getCell(0);

      expect(cell!.isBold()).toBe(1);
    });

    test("should detect italic text", () => {
      term.write("\x1b[3mItalic\x1b[0m");
      const buffer = term.buffer.active;
      const line = buffer.getLine(0);
      const cell = line!.getCell(0);

      expect(cell!.isItalic()).toBe(1);
    });

    test("should detect underline text", () => {
      term.write("\x1b[4mUnderline\x1b[0m");
      const buffer = term.buffer.active;
      const line = buffer.getLine(0);
      const cell = line!.getCell(0);

      expect(cell!.isUnderline()).toBe(1);
    });

    test("should detect strikethrough text", () => {
      term.write("\x1b[9mStrike\x1b[0m");
      const buffer = term.buffer.active;
      const line = buffer.getLine(0);
      const cell = line!.getCell(0);

      expect(cell!.isStrikethrough()).toBe(1);
    });

    test("should detect blink text", () => {
      term.write("\x1b[5mBlink\x1b[0m");
      const buffer = term.buffer.active;
      const line = buffer.getLine(0);
      const cell = line!.getCell(0);

      expect(cell!.isBlink()).toBe(1);
    });

    test("should detect inverse text", () => {
      term.write("\x1b[7mInverse\x1b[0m");
      const buffer = term.buffer.active;
      const line = buffer.getLine(0);
      const cell = line!.getCell(0);

      expect(cell!.isInverse()).toBe(1);
    });

    test("should detect invisible text", () => {
      term.write("\x1b[8mInvisible\x1b[0m");
      const buffer = term.buffer.active;
      const line = buffer.getLine(0);
      const cell = line!.getCell(0);

      expect(cell!.isInvisible()).toBe(1);
    });

    test("should detect faint text", () => {
      term.write("\x1b[2mFaint\x1b[0m");
      const buffer = term.buffer.active;
      const line = buffer.getLine(0);
      const cell = line!.getCell(0);

      expect(cell!.isFaint()).toBe(1);
    });

    test("should return RGB foreground color", () => {
      term.write("\x1b[31mRed\x1b[0m"); // ANSI red
      const buffer = term.buffer.active;
      const line = buffer.getLine(0);
      const cell = line!.getCell(0);

      const color = cell!.getFgColor();
      expect(color).toBeGreaterThan(0);
    });

    test("should return RGB background color", () => {
      term.write("\x1b[41mRed BG\x1b[0m"); // ANSI red background
      const buffer = term.buffer.active;
      const line = buffer.getLine(0);
      const cell = line!.getCell(0);

      const color = cell!.getBgColor();
      expect(color).toBeGreaterThan(0);
    });

    test("empty cell should return empty string", () => {
      const buffer = term.buffer.active;
      const line = buffer.getLine(0);
      const cell = line!.getCell(50); // Far from any written text

      expect(cell!.getChars()).toBe("");
      expect(cell!.getCode()).toBe(0);
    });
  });

  describe("Multi-line content", () => {
    test("should handle multiple lines correctly", () => {
      term.write("Line 1\r\n");
      term.write("Line 2\r\n");
      term.write("Line 3");

      const buffer = term.buffer.active;

      const line0 = buffer.getLine(0);
      const line1 = buffer.getLine(1);
      const line2 = buffer.getLine(2);

      expect(line0!.translateToString(true)).toBe("Line 1");
      expect(line1!.translateToString(true)).toBe("Line 2");
      expect(line2!.translateToString(true)).toBe("Line 3");
    });

    test("should handle colored multi-line content", () => {
      term.write("\x1b[31mRed line\x1b[0m\r\n");
      term.write("\x1b[32mGreen line\x1b[0m\r\n");
      term.write("\x1b[34mBlue line\x1b[0m");

      const buffer = term.buffer.active;

      const line0 = buffer.getLine(0);
      const line1 = buffer.getLine(1);
      const line2 = buffer.getLine(2);

      expect(line0!.translateToString(true)).toBe("Red line");
      expect(line1!.translateToString(true)).toBe("Green line");
      expect(line2!.translateToString(true)).toBe("Blue line");

      expect(line0!.getCell(0)!.getFgColor()).toBeGreaterThan(0);
      expect(line1!.getCell(0)!.getFgColor()).toBeGreaterThan(0);
      expect(line2!.getCell(0)!.getFgColor()).toBeGreaterThan(0);
    });
  });

  describe("Unicode support", () => {
    test("should handle emoji correctly", () => {
      term.write("😀");
      const buffer = term.buffer.active;
      const line = buffer.getLine(0);
      const cell = line!.getCell(0);

      expect(cell!.getChars()).toBe("😀");
      expect(cell!.getCode()).toBe(0x1f600); // Emoji codepoint
    });

    test("should handle accented characters", () => {
      term.write("Héllo");
      const buffer = term.buffer.active;
      const line = buffer.getLine(0);

      expect(line!.translateToString(true)).toBe("Héllo");
    });

    test("a character of several code points is read whole, on screen and in the scrollback", () => {
      const text = "e\u0301 \u{1f469}\u200d\u{1f680}!";
      term.write(`\x1b[?2027h${text}`);
      const line = term.buffer.active.getLine(0)!;
      expect(line.getCell(0)!.getChars()).toBe("e\u0301");
      expect(line.getCell(2)!.getChars()).toBe("\u{1f469}\u200d\u{1f680}");
      expect(line.translateToString(true)).toBe(text);

      term.write("\r\n".repeat(term.rows));
      expect(term.buffer.active.baseY).toBeGreaterThan(0);
      expect(term.buffer.active.getLine(0)!.translateToString(true)).toBe(text);
    });

    test("should handle various Unicode characters", () => {
      term.write("日本語");
      const buffer = term.buffer.active;
      const line = buffer.getLine(0);

      expect(line!.translateToString(true)).toBe("日本語");
    });
  });

  describe("Edge cases", () => {
    test("should handle empty buffer", () => {
      const buffer = term.buffer.active;
      const line = buffer.getLine(0);

      expect(line).toBeDefined();
      expect(line!.translateToString(true)).toBe("");
    });

    test("should handle full line of text", () => {
      const fullLine = "A".repeat(80);
      term.write(fullLine);

      const buffer = term.buffer.active;
      const line = buffer.getLine(0);

      expect(line!.translateToString(true)).toBe(fullLine);
    });

    test("should handle cursor at end of line", () => {
      term.write("X".repeat(80));
      const buffer = term.buffer.active;

      // Cursor stays at last column (79) until next character causes wrap
      // This is standard terminal behavior
      expect(buffer.cursorX).toBe(79);
    });

    test("should handle multiple style attributes", () => {
      term.write("\x1b[1;3;4mBold+Italic+Underline\x1b[0m");
      const buffer = term.buffer.active;
      const line = buffer.getLine(0);
      const cell = line!.getCell(0);

      expect(cell!.isBold()).toBe(1);
      expect(cell!.isItalic()).toBe(1);
      expect(cell!.isUnderline()).toBe(1);
    });
  });
});

describe("the buffer that isn't active", () => {
  test("is empty and hands out nothing of the other screen", async () => {
    const term = await createIsolatedTerminal({ cols: 10, rows: 2, scrollback: 10 });
    term.open(document.createElement("div"));
    const { normal, alternate } = term.buffer;
    const expectEmpty = (buffer: typeof normal) => {
      expect(buffer.length).toBe(0);
      expect(buffer.baseY).toBe(0);
      expect(buffer.viewportY).toBe(0);
      expect([buffer.cursorX, buffer.cursorY]).toEqual([0, 0]);
      expect(buffer.getLine(0)).toBeUndefined();
    };

    term.write("a\r\nb\r\nc");
    expect(normal.length).toBe(3);
    expect(normal.getLine(0)!.translateToString(true)).toBe("a");
    expectEmpty(alternate);

    term.write("\x1b[?1049h\x1b[Halt");
    expect(alternate.length).toBe(2);
    expect(alternate.getLine(0)!.translateToString(true)).toBe("alt");
    expectEmpty(normal);
    term.dispose();
  });
});

const frame = (sequence: number, char: string, modes = 0) => ({
  sequence,
  payload: {
    Full: [
      {
        cells: Array.from({ length: 4 }, () => ({
          codepoint: char.codePointAt(0)!,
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
  cursor: { x: 0, y: 0, visible: true, blinking: false, shape: "Block" as const },
  modes,
  hyperlinks: [],
});

describe("onBufferChange", () => {
  test("fires with the buffer that became active", async () => {
    const term = await createIsolatedTerminal({ cols: 10, rows: 2 });
    term.open(document.createElement("div"));
    const seen: string[] = [];
    term.buffer.onBufferChange((buffer) => {
      expect(buffer).toBe(term.buffer.active);
      seen.push(buffer.type);
    });

    term.write("a");
    term.write("\x1b[?1049h");
    term.write("b");
    term.write("\x1b[?1049l");
    expect(seen).toEqual(["alternate", "normal"]);
    term.dispose();
  });

  test("starts from the buffer that a frame source already shows", async () => {
    const state = new FrameStateSource();
    state.onFrame(frame(1, "a", 1));
    const term = await createIsolatedTerminal({ cols: 4, rows: 1, state });
    const seen: string[] = [];
    term.buffer.onBufferChange((buffer) => seen.push(buffer.type));
    term.open(document.createElement("div"));
    expect(seen).toEqual(["alternate"]);
    state.onFrame(frame(2, "b", 1));
    state.onFrame(frame(3, "c"));
    expect(seen).toEqual(["alternate", "normal"]);
    term.dispose();
  });

  test("a listener may dispose the terminal", async () => {
    const term = await createIsolatedTerminal({ cols: 10, rows: 2 });
    term.open(document.createElement("div"));
    term.buffer.onBufferChange(() => term.dispose());
    expect(() => term.write("\x1b[?1049h")).not.toThrow();
  });
});

describe("a line that was handed out", () => {
  const text = "\u{1f469}\u200d\u{1f680}e\u0301";

  test("keeps its text through later output and after disposal", async () => {
    const term = await createIsolatedTerminal({ cols: 10, rows: 2 });
    term.open(document.createElement("div"));
    term.write(`\x1b[?2027h${text}`);
    const line = term.buffer.active.getLine(0)!;
    const cell = line.getCell(0)!;

    term.write("\x1b[Hother");
    expect(line.translateToString(true)).toBe(text);
    term.dispose();
    expect(line.translateToString(true)).toBe(text);
    expect(line.getCell(0)!.getChars()).toBe(cell.getChars());
  });

  test("keeps its text with frames, too", async () => {
    const state = new FrameStateSource();
    state.onFrame(frame(1, "a"));
    const term = await createIsolatedTerminal({ cols: 4, rows: 1, state });
    term.open(document.createElement("div"));
    const line = term.buffer.active.getLine(0)!;

    const seen: string[] = [];
    term.buffer.onBufferChange((buffer) => seen.push(buffer.type));
    state.onFrame(frame(2, "b"));
    expect(line.translateToString(true)).toBe("aaaa");
    expect(term.buffer.active.getLine(0)!.translateToString(true)).toBe("bbbb");
    expect(seen).toEqual([]);
    state.onFrame(frame(3, "c", 1));
    expect(seen).toEqual(["alternate"]);
    term.dispose();
  });
});
