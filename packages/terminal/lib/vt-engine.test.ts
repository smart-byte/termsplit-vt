import { deflateSync } from "node:zlib";
import { beforeAll, describe, expect, test } from "vitest";
import initWasm from "./generated/termsplit_vt_wasm";
import { WasmTerminal, facadeStatus, unicodeVersion } from "./generated/termsplit_vt_wasm";
import { VtEngine, type WasmStateSource } from "./vt-engine";
import { Key, KeyAction, KeyEncoderOption, Mods } from "./types";
import { createIsolatedTerminal } from "./test-helpers";

describe("VT WASM facade", () => {
  let engine: VtEngine;

  beforeAll(async () => {
    engine = await VtEngine.load();
  });

  test("constructs the generated terminal and exposes its dimensions", () => {
    const terminal = engine.createTerminal(40, 12);
    expect(terminal.getDimensions()).toEqual({ cols: 40, rows: 12 });
    terminal.free();
  });

  test("preserves default versus explicit cursor appearance through WASM", () => {
    const terminal = engine.createTerminal(4, 2);
    try {
      expect(terminal.getCursor()).toMatchObject({ followsDefaults: true, blinking: false });
      terminal.write("\x1b[2 q");
      expect(terminal.getCursor()).toMatchObject({
        followsDefaults: false,
        blinking: false,
        style: "block",
      });
      terminal.write("\x1b[5 q");
      expect(terminal.getCursor()).toMatchObject({
        followsDefaults: false,
        blinking: true,
        style: "bar",
      });
      terminal.write("\x1b[0 q");
      expect(terminal.getCursor()).toMatchObject({ followsDefaults: true, blinking: false });
    } finally {
      terminal.free();
    }
  });

  test("rejects invalid dimensions before the module allocates", () => {
    expect(() => engine.createTerminal(0, 1)).toThrow(/dimensions\.cols/);
    expect(() => engine.createTerminal(4096, 2048)).toThrow(/at most 1048576 cells/);
  });

  test("streams bytes through the engine core and reads packed cells", () => {
    const terminal = engine.createTerminal(4, 2);
    terminal.write("hi");
    terminal.update();
    const line = terminal.getLine(0);
    expect(line?.[0].codepoint).toBe("h".codePointAt(0));
    expect(line?.[1].codepoint).toBe("i".codePointAt(0));
    terminal.free();
  });

  test("shares repeated read-only cells without losing styling or links", () => {
    const term = engine.createTerminal(18, 2);
    try {
      term.write(
        "\x1b[38;2;1;2;3mXX\x1b[48;2;7;8;9mXX\x1b[4mXX" +
          "\x1b[58;2;4;5;6mXX\x1b[58;2;4;5;7mXX\x1b]8;;https://example.org\x1b\\XX",
      );
      const row = term.getLine(0)!;
      for (let x = 0; x < 12; x += 2) {
        expect(row[x + 1]).toBe(row[x]);
        if (x > 0) expect(row[x]).not.toBe(row[x - 1]);
      }
      expect(row[0]).toMatchObject({ fg_r: 1, fg_g: 2, fg_b: 3, bg_is_default: true });
      expect(row[2]).toMatchObject({ bg_r: 7, bg_g: 8, bg_b: 9, bg_is_default: false });
      expect(row[6]).toMatchObject({ ul_r: 4, ul_g: 5, ul_b: 6, ul_colored: true });
      expect(row[8].ul_b).toBe(7);
      expect(term.getHyperlinkUri(row[10].hyperlink_id)).toBe("https://example.org");
      expect(row[12]).toBe(row[17]);
      term.write("\rY");
      expect(term.getLine(0)![0].codepoint).toBe(89);
      expect(term.getLine(0)![1].codepoint).toBe(88);
      expect(row[0].codepoint).toBe(88);
    } finally {
      term.free();
    }
  });

  test("rereads cells after every write, snapshot restore and resize", () => {
    const terminal = engine.createTerminal(4, 2);
    try {
      terminal.write("ab");
      expect(terminal.getLine(0)?.[0].codepoint).toBe("a".codePointAt(0));
      terminal.write("\rc");
      expect(terminal.getLine(0)?.[0].codepoint).toBe("c".codePointAt(0));
      const snapshot = terminal.snapshot();
      terminal.write("\rd");
      expect(terminal.getLine(0)?.[0].codepoint).toBe("d".codePointAt(0));
      terminal.restoreSnapshot(snapshot);
      expect(terminal.getLine(0)?.[0].codepoint).toBe("c".codePointAt(0));
      terminal.write("\r\nxy");
      expect(terminal.getLine(1)?.[0].codepoint).toBe("x".codePointAt(0));
      // Cells cached at the old width would put row 1's "x" into row 0.
      terminal.resize(6, 3);
      const row = terminal.getLine(0);
      expect(row).toHaveLength(6);
      expect(row?.[4].codepoint).toBe(0);
      expect(terminal.getLine(1)?.[0].codepoint).toBe("x".codePointAt(0));
    } finally {
      terminal.free();
    }
  });

  test("reused rows and history stay current across scrolls, cleans and erases", () => {
    const terminal = engine.createTerminal(4, 2);
    const text = (cells: { codepoint: number }[] | null) => cells?.[0]?.codepoint;
    try {
      terminal.write("a\r\nb");
      const before = terminal.getLine(0);
      // A clean before anyone read the new row must not hide it.
      terminal.write("\rB");
      terminal.markClean();
      terminal.write("\r\nc");
      expect(text(before)).toBe("a".codePointAt(0));
      expect(text(terminal.getLine(0))).toBe("B".codePointAt(0));
      expect(text(terminal.getLine(1))).toBe("c".codePointAt(0));
      expect(text(terminal.getScrollbackLine(0))).toBe("a".codePointAt(0));
      terminal.write("\x1b[3J");
      expect(terminal.getScrollbackLine(0)).toBeNull();
    } finally {
      terminal.free();
    }
  });

  test("retains unchanged row snapshots across edits and an acknowledged scroll", () => {
    const terminal = engine.createTerminal(8, 5);
    try {
      terminal.write("a\r\nb\r\nc\r\nd\r\ne");
      const second = terminal.getLine(1);
      const third = terminal.getLine(2);
      const last = terminal.getLine(4);
      terminal.markClean();
      terminal.write("\rE");
      expect(terminal.getLine(1)).toBe(second);
      expect(terminal.getLine(4)).not.toBe(last);
      expect(last?.[0].codepoint).toBe("e".codePointAt(0));
      terminal.write("\r\nf");
      terminal.update();
      terminal.markClean();
      terminal.write("\rF");
      expect(terminal.getLine(0)).toBe(second);
      expect(terminal.getLine(1)).toBe(third);
      expect(terminal.getLine(4)?.[0].codepoint).toBe("F".codePointAt(0));
    } finally {
      terminal.free();
    }
  });

  test("reads rows after another terminal grows the WASM memory", async () => {
    const { memory } = await initWasm();
    const terminal = engine.createTerminal(4, 2);
    let large: ReturnType<VtEngine["createTerminal"]> | undefined;
    try {
      terminal.write("ab");
      expect(terminal.getLine(0)?.[1].codepoint).toBe("b".codePointAt(0));
      const before = memory.buffer.byteLength;
      large = engine.createTerminal(1024, 1024);
      large.write("x".repeat(2 * 1024 * 1024));
      large.update();
      expect(memory.buffer.byteLength).toBeGreaterThan(before);
      terminal.write("\rc");
      const line = terminal.getLine(0);
      expect(line?.[0].codepoint).toBe("c".codePointAt(0));
      expect(line?.[1].codepoint).toBe("b".codePointAt(0));
      expect(line?.[0].width).toBe(1);
    } finally {
      large?.free();
      terminal.free();
    }
  });

  test("queues ordered terminal query responses without exposing allocator pointers", () => {
    const terminal = engine.createTerminal(4, 2);
    terminal.write("\x1b[5n\x1b[6n");
    expect(terminal.hasResponse()).toBe(true);
    expect(terminal.readResponse()).toBe("\x1b[0n\x1b[1;1R");
    expect(terminal.hasResponse()).toBe(false);
    terminal.free();
  });

  test("a snapshot has images when asked for, and none that do not fit", () => {
    const config = { imageStorageLimit: 160_000_000 };
    const terminal = engine.createTerminal(4, 2, config);
    const other = engine.createTerminal(4, 2, config);
    const image = (side: number) => {
      const pixels = deflateSync(Buffer.alloc(side * side * 4, 1)).toString("base64");
      return `\x1b_Ga=T,i=7,f=32,o=z,s=${side},v=${side},c=1,r=1;${pixels}\x1b\\`;
    };
    try {
      terminal.write(image(1));
      other.restoreSnapshot(terminal.snapshot());
      expect(other.getGraphicsPlacements()).toHaveLength(0);
      other.restoreSnapshot(terminal.snapshot({ images: true }));
      expect(other.getGraphicsPlacements()).toHaveLength(1);
      expect([...other.getImagePixels(7)!.data]).toEqual([1, 1, 1, 1]);
      terminal.write(image(5_900));
      expect(() => terminal.snapshot({ images: true })).toThrow("exceeds");
      expect(terminal.snapshot().length).toBeLessThan(1_000);
    } finally {
      terminal.free();
      other.free();
    }
  }, 30_000);

  test("round-trips terminal state and unfinished parser input through snapshots", () => {
    const terminal = engine.createTerminal(4, 2);
    terminal.write("A\x1b[3");
    const snapshot = terminal.snapshot();
    terminal.write("2mX");
    terminal.restoreSnapshot(snapshot);
    terminal.write("1mB");
    terminal.update();

    const line = terminal.getLine(0);
    expect(line?.[0].codepoint).toBe("A".codePointAt(0));
    expect(line?.[1].codepoint).toBe("B".codePointAt(0));
    expect([line?.[1].fg_r, line?.[1].fg_g, line?.[1].fg_b]).toEqual([204, 102, 102]);
    terminal.free();
  });

  test("terminal release is idempotent and makes every operation terminal", () => {
    const terminal = engine.createTerminal(2, 1);
    terminal.free();
    expect(() => terminal.free()).not.toThrow();
    expect(() => terminal.write("x")).toThrow(/after free/);
    expect(() => terminal.getDimensions()).toThrow(/after free/);
  });

  test("getColors reflects initial defaults and OSC color updates without manual update()", () => {
    const terminal = engine.createTerminal(4, 2, {
      fgColor: 0x112233,
      bgColor: 0x445566,
      cursorColor: 0x778899,
    });
    expect(terminal.getColors()).toEqual({
      foreground: { r: 0x11, g: 0x22, b: 0x33 },
      background: { r: 0x44, g: 0x55, b: 0x66 },
      cursor: { r: 0x77, g: 0x88, b: 0x99 },
    });
    terminal.write("\x1b]10;#abcdef\x07");
    expect(terminal.getColors().foreground).toEqual({ r: 0xab, g: 0xcd, b: 0xef });
    terminal.free();
  });

  test("key encoding uses the encoder options and has idempotent terminal disposal", () => {
    const encoder = engine.createKeyEncoder();
    expect(
      encoder.encode({ action: KeyAction.PRESS, key: Key.A, mods: Mods.CTRL, utf8: "a" }),
    ).toEqual(Uint8Array.of(1));
    encoder.setOption(KeyEncoderOption.CURSOR_KEY_APPLICATION, true);
    expect(encoder.encode({ action: KeyAction.PRESS, key: Key.UP, mods: Mods.NONE })).toEqual(
      new TextEncoder().encode("\x1bOA"),
    );
    expect(() => encoder.setOption(KeyEncoderOption.CURSOR_KEY_APPLICATION, 2)).toThrow(
      /option value/,
    );
    encoder.dispose();
    expect(() => encoder.dispose()).not.toThrow();
    expect(() => encoder.encode({ action: KeyAction.PRESS, key: Key.A, mods: Mods.NONE })).toThrow(
      /after dispose/,
    );
  });
});

describe("VT WASM facade v4", () => {
  const DEFAULT = 0xffffffff;
  const encoder = new TextEncoder();
  let engine: VtEngine;

  beforeAll(async () => {
    engine = await VtEngine.load();
  });

  test("reports its status and the Unicode version of its width tables", () => {
    expect(facadeStatus()).toBe("tsvt-wasm-facade-v12");
    expect(unicodeVersion()).toBe("18.0.0");
  });

  test("compacting keeps the scrollback, and needs a terminal", () => {
    const terminal = engine.createTerminal(20, 2, { scrollbackLimit: 2_000 });
    terminal.write("\u6f22\u5b57\r\n".repeat(2_000));
    while (terminal.compactScrollback());
    expect(terminal.getScrollbackLength()).toBeGreaterThan(1_900);
    expect(terminal.getScrollbackLine(5)?.[2].codepoint).toBe(0x5b57);
    terminal.free();
    expect(() => terminal.compactScrollback()).toThrow();
  });

  test("a color of zero is black, and the default keeps the default", () => {
    const black = engine.createTerminal(4, 2, { fgColor: 0, bgColor: 0, palette: [undefined, 0] });
    try {
      expect(black.getColors()).toMatchObject({
        foreground: { r: 0, g: 0, b: 0 },
        background: { r: 0, g: 0, b: 0 },
      });
      black.write("\x1b[31mx");
      expect(black.getLine(0)![0]).toMatchObject({ fg_r: 0, fg_g: 0, fg_b: 0 });
    } finally {
      black.free();
    }
    const plain = engine.createTerminal(4, 2);
    try {
      expect(plain.getColors().foreground).toEqual({ r: 0xff, g: 0xff, b: 0xff });
    } finally {
      plain.free();
    }
  });

  test("a group without colors shows the colors of a single terminal", () => {
    const single = engine.createTerminal(4, 2);
    const group = engine.createTerminalGroup(2, 4, 2);
    try {
      single.write("x");
      group.write(encoder.encode("xx"), Uint32Array.of(0, 1, 2));
      const { cells } = group.read();
      expect(cells[0]).toEqual(single.getLine(0)![0]);
      expect(cells[0]).toMatchObject({ fg_r: 0xff, fg_g: 0xff, fg_b: 0xff });
    } finally {
      group.free();
      single.free();
    }
  });

  test("a group with black writes black", () => {
    const group = engine.createTerminalGroup(1, 4, 2, { fgColor: 0 });
    try {
      group.write(encoder.encode("x"), Uint32Array.of(0, 1));
      expect(group.read().cells[0]).toMatchObject({ fg_r: 0, fg_g: 0, fg_b: 0 });
    } finally {
      group.free();
    }
  });

  test("markClean covers the output before it that no update has seen", () => {
    const terminal = engine.createTerminal(4, 2);
    try {
      terminal.update();
      terminal.markClean();
      terminal.write("X");
      terminal.markClean();
      expect(terminal.isDirty()).toBe(false);
      expect(terminal.isRowDirty(0)).toBe(false);
    } finally {
      terminal.free();
    }
  });

  test("a state source reports a cursor that moves within its row", () => {
    const terminal = engine.createTerminal(4, 2);
    try {
      const source = engine.wrapStateSource(terminal) as WasmStateSource;
      source.sync();
      source.clearDirty();
      let calls = 0;
      source.onRenderInvalidated(() => calls++);
      terminal.write("\x1b[C");
      source.sync();
      expect(calls).toBe(1);
      expect(source.isRowDirty(0)).toBe(true);
      expect(source.isRowDirty(1)).toBe(false);
    } finally {
      terminal.free();
    }
  });

  test("a row keeps its absolute number while older rows leave the history", () => {
    const terminal = engine.createTerminal(4, 2, { scrollbackLimit: 1 });
    try {
      terminal.write("a\r\nb\r\nc");
      expect(terminal.getFirstRow()).toBe(0);
      const old = terminal.getScrollbackLength();
      terminal.write("\r\nd".repeat(40));
      expect(terminal.getFirstRow() + terminal.getScrollbackLength()).toBe(old + 40);
    } finally {
      terminal.free();
    }
  });

  test("the module refuses what the limits refuse", () => {
    const none = new Uint32Array(0);
    expect(() => new WasmTerminal(4097, 1, 0, DEFAULT, DEFAULT, DEFAULT, none)).toThrow(
      "terminal dimensions are invalid",
    );
    expect(() => new WasmTerminal(1, 2049, 0, DEFAULT, DEFAULT, DEFAULT, none)).toThrow(
      "terminal dimensions are invalid",
    );
    expect(() => new WasmTerminal(4096, 2048, 0, DEFAULT, DEFAULT, DEFAULT, none)).toThrow(
      "terminal dimensions are invalid",
    );
    expect(() => new WasmTerminal(2, 2, 10_000_001, DEFAULT, DEFAULT, DEFAULT, none)).toThrow(
      "terminal dimensions are invalid",
    );
    expect(() => new WasmTerminal(2, 2, 0, 0x1000000, DEFAULT, DEFAULT, none)).toThrow(
      "color must be an integer from 0 to 0xFFFFFF",
    );
    expect(() => new WasmTerminal(2, 2, 0, DEFAULT, DEFAULT, DEFAULT, new Uint32Array(17))).toThrow(
      "palette holds at most 16 colors",
    );
    const widest = new WasmTerminal(4096, 256, 262_144, DEFAULT, DEFAULT, DEFAULT, none);
    widest.free();
    const terminal = new WasmTerminal(2, 2, 0, DEFAULT, DEFAULT, DEFAULT, none);
    try {
      expect(() => terminal.write(new Uint8Array(8 * 1024 * 1024 + 1))).toThrow(
        "input exceeds the WASM facade limit",
      );
    } finally {
      terminal.free();
    }
  });

  test("titles, bells, Kitty flags and cursor overrides reach the page", () => {
    const term = engine.createTerminal(8, 2);
    try {
      term.write("\x07\x07\x1b]0;one\x07\x1b]2;two\x07\x1b]12;#102030\x07\x1b[>1u");
      expect(term.takeBellCount()).toBe(2);
      expect(term.takeBellCount()).toBe(0);
      expect(term.takeTitle()).toBe("one");
      expect(term.takeTitle()).toBe("two");
      expect(term.takeTitle()).toBeNull();
      expect(term.getCursorColorOverride()).toEqual({ r: 0x10, g: 0x20, b: 0x30 });
      expect(term.getKittyKeyboardFlags()).toBe(1);
      term.write("\x1b]112\x07\x1b[<u");
      expect(term.getCursorColorOverride()).toBeNull();
      expect(term.getKittyKeyboardFlags()).toBe(0);
    } finally {
      term.free();
    }
  });

  test("history rows say whether they continue the line above", () => {
    const term = engine.createTerminal(4, 2);
    try {
      term.write("abcdefgh\r\n\r\n");
      expect(term.getScrollbackLength()).toBe(2);
      expect(term.isScrollbackRowWrapped(0)).toBe(false);
      expect(term.isScrollbackRowWrapped(1)).toBe(true);
    } finally {
      term.free();
    }
  });

  test("prompt marks on screen and in scrollback reach jumpToPrompt", async () => {
    const term = await createIsolatedTerminal({ cols: 20, rows: 3, scrollback: 100 });
    term.open(document.body.appendChild(document.createElement("div")));
    try {
      term.write("\x1b]133;A\x07$ one\r\nx\r\n\x1b]133;A\x07$ two\r\ny\r\nz\r\nw\r\n");
      expect(term.jumpToPrompt(-1)).toBe(true);
      expect(term.viewportY).toBe(2);
    } finally {
      term.dispose();
    }
  });

  test("a combining mark written alone marks its row changed", () => {
    const terminal = new WasmTerminal(4, 2, 0, DEFAULT, DEFAULT, DEFAULT, new Uint32Array(0));
    try {
      terminal.write(encoder.encode("m"));
      terminal.update();
      terminal.markClean();
      terminal.write(encoder.encode("\u0301"));
      expect(terminal.update()).not.toBe(0);
      expect(terminal.rowDirty(0)).toBe(true);
      expect(Array.from(terminal.grapheme(0, 0))).toEqual([0x6d, 0x301]);
    } finally {
      terminal.free();
    }
  });

  test("replies come out in chunks of at most 259 bytes", () => {
    const term = engine.createTerminal(4, 2);
    try {
      term.write("\x1b[6n".repeat(100));
      const chunks: string[] = [];
      for (let reply = term.readResponse(); reply !== null; reply = term.readResponse()) {
        chunks.push(reply);
      }
      expect(chunks.map((chunk) => chunk.length)).toEqual([256, 256, 88]);
      expect(chunks.join("")).toBe("\x1b[1;1R".repeat(100));
    } finally {
      term.free();
    }
  });

  test("key text of up to 4096 bytes is encoded", () => {
    const keys = engine.createKeyEncoder();
    try {
      const text = "a".repeat(4096);
      expect(
        keys.encode({ action: KeyAction.PRESS, key: Key.A, mods: Mods.NONE, utf8: text }),
      ).toEqual(encoder.encode(text));
    } finally {
      keys.dispose();
    }
  });
});

describe("VT WASM limits", () => {
  let engine: VtEngine;

  beforeAll(async () => {
    engine = await VtEngine.load();
  });

  test("a write above the module's 8 MiB call limit is split", () => {
    const terminal = engine.createTerminal(80, 24);
    try {
      expect(() => terminal.write(new Uint8Array(8 * 1024 * 1024 + 1).fill(0x61))).not.toThrow();
    } finally {
      terminal.free();
    }
  });

  test("write names the argument when it is neither text nor bytes", () => {
    const terminal = engine.createTerminal(80, 24);
    try {
      expect(() => terminal.write(123 as never)).toThrow(TypeError);
      expect(() => terminal.write(123 as never)).toThrow(/string or a Uint8Array/);
      expect(() => terminal.write(undefined as never)).toThrow(/string or a Uint8Array/);
    } finally {
      terminal.free();
    }
  });

  test("cell sizes and default colors outside their range are refused, and nothing changes", () => {
    const terminal = engine.createTerminal(4, 2);
    try {
      terminal.setCellSize(8, 16);
      expect(() => terminal.setCellSize(-1, 16)).toThrow(RangeError);
      expect(() => terminal.setCellSize(8.5, 16)).toThrow(RangeError);
      expect(() => terminal.setCellSize(8, 65_536)).toThrow(RangeError);
      terminal.write("\x1b[16t");
      expect(terminal.readResponse()).toBe("\x1b[6;16;8t");

      terminal.setColors({ bgColor: 0x102030 });
      expect(() => terminal.setColors({ bgColor: 0x1000000 })).toThrow(RangeError);
      expect(() => terminal.setColors({ palette: new Array(17).fill(0) })).toThrow(RangeError);
      expect(terminal.getColors().background).toEqual({ r: 0x10, g: 0x20, b: 0x30 });
    } finally {
      terminal.free();
    }
    expect(() => terminal.setCellSize(8, 16)).toThrow(/after free/);
    expect(() => terminal.setColors({})).toThrow(/after free/);
  });

  test("cells that were drawn before get the new colors", () => {
    const terminal = engine.createTerminal(4, 2);
    // The letter in the default colors, the one in palette color 1 and an empty cell.
    const colors = () => {
      const row = terminal.getLine(0)!;
      const hex = (r: number, g: number, b: number) =>
        ((r << 16) | (g << 8) | b).toString(16).padStart(6, "0");
      return [row[0]!, row[1]!, terminal.getLine(1)![3]!].map(
        (cell) =>
          `${hex(cell.fg_r, cell.fg_g, cell.fg_b)} on ${hex(cell.bg_r, cell.bg_g, cell.bg_b)}`,
      );
    };
    try {
      terminal.setColors({ fgColor: 0xeeeeee, bgColor: 0x111111 });
      terminal.write("a\x1b[31mb");
      const red = colors()[1]!.slice(0, 6);
      expect(colors()).toEqual(["eeeeee on 111111", `${red} on 111111`, "eeeeee on 111111"]);

      terminal.setColors({ fgColor: 0x222222, bgColor: 0xfafafa });
      expect(colors()).toEqual(["222222 on fafafa", `${red} on fafafa`, "222222 on fafafa"]);

      terminal.write("\x1b]11;#0000ff\x07\x1b]4;1;#00ff00\x07");
      expect(colors()).toEqual(["222222 on 0000ff", "00ff00 on 0000ff", "222222 on 0000ff"]);

      terminal.write("\x1b[?5h");
      expect(colors()[0]).toBe("0000ff on 222222");
      terminal.write("\x1b[?5l");
      expect(colors()[0]).toBe("222222 on 0000ff");
    } finally {
      terminal.free();
    }
  });

  test("a click far back in a long input sends many keys, one too far back none", () => {
    const terminal = engine.createTerminal(100, 4, { scrollbackLimit: 200 });
    try {
      terminal.write("\x1b]133;A;cl=line\x07\x1b]133;B\x07a\x1b[16384b");
      expect(terminal.promptClick({ row: 0, column: 1 })).toBe("\x1b[D".repeat(16384));
      expect(terminal.promptClick({ row: 0, column: 0 })).toBe("");
    } finally {
      terminal.free();
    }
  });

  test("a key encoder option value outside its range is a RangeError", () => {
    const keys = engine.createKeyEncoder();
    try {
      expect(() => keys.setOption(KeyEncoderOption.KITTY_KEYBOARD_FLAGS, 32)).toThrow(RangeError);
      expect(() => keys.setOption(KeyEncoderOption.KITTY_KEYBOARD_FLAGS, 31)).not.toThrow();
    } finally {
      keys.dispose();
    }
  });
});
