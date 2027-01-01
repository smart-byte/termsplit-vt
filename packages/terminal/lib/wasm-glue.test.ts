/**
 * Tests of the generated WASM glue used directly, without the VtEngine wrapper. Every test
 * gets a fresh module instance, so a trap in one test cannot reach another.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { deflateSync } from "node:zlib";
import { describe, expect, test, vi } from "vitest";

const glueDirectory = resolve("lib/generated");
const wasmBytes = readFileSync(resolve(glueDirectory, "termsplit_vt_wasm_bg.wasm"));
const MiB = 1024 * 1024;
const NO_COLOR = 0xffffffff;

/** What `WasmTerminalView.pack` takes for a screen of `rows` rows with nothing over it. */
const viewPicture = (rows: number) =>
  new Uint32Array([rows, 0, 1, 1, 0, 0x40200000, 0, NO_COLOR, 0, 0, 0]);

/** A copy of a snapshot whose header names another size: "TSVT", version, columns, rows. */
function withHeaderSize(snapshot: Uint8Array, columns: number, rows: number): Uint8Array {
  const leb = (value: number) => {
    const out: number[] = [];
    let rest = value;
    do {
      out.push((rest & 0x7f) | (rest >= 0x80 ? 0x80 : 0));
      rest = Math.floor(rest / 128);
    } while (rest > 0);
    return out;
  };
  let at = 4;
  const skip = () => {
    while (snapshot[at++] >= 0x80);
  };
  skip();
  const versionEnd = at;
  skip();
  skip();
  return new Uint8Array([
    ...snapshot.subarray(0, versionEnd),
    ...leb(columns),
    ...leb(rows),
    ...snapshot.subarray(at),
  ]);
}

async function fresh() {
  vi.resetModules();
  const glue = await import("./generated/termsplit_vt_wasm");
  const exports = await glue.default({ module_or_path: wasmBytes });
  return { glue, exports };
}

describe("generated WASM glue", () => {
  test("concurrent init calls share one instance", async () => {
    vi.resetModules();
    const { default: init } = await import("./generated/termsplit_vt_wasm");
    const [first, second] = await Promise.all([
      init({ module_or_path: wasmBytes }),
      init({ module_or_path: wasmBytes }),
    ]);
    expect(second).toBe(first);
  });

  test("a synchronous start during a load keeps its terminals", async () => {
    vi.resetModules();
    const glue = await import("./generated/termsplit_vt_wasm");
    const loading = glue.default({ module_or_path: wasmBytes });
    const first = glue.initSync({ module: wasmBytes });
    const terminal = new glue.WasmTerminal(4, 2, 10, NO_COLOR, NO_COLOR, NO_COLOR, []);
    expect(await loading).toBe(first);
    terminal.write(new TextEncoder().encode("ab"));
    expect(terminal.cursorX()).toBe(2);
  });

  test.each([1.5, Number.NaN, "red", 0x1000000, -5])("rejects the color %s", async (color) => {
    const { glue } = await fresh();
    expect(() => new glue.WasmTerminal(4, 2, 10, color, NO_COLOR, NO_COLOR, [])).toThrow(/color/);
  });

  test("rejects a palette entry that is not a packed color", async () => {
    const { glue } = await fresh();
    expect(() => new glue.WasmTerminal(4, 2, 10, NO_COLOR, NO_COLOR, NO_COLOR, [1.5])).toThrow(
      /color/,
    );
  });

  test("refuses a palette entry that is null instead of reading it as black", async () => {
    const { glue } = await fresh();
    expect(() => new glue.WasmTerminal(4, 2, 10, NO_COLOR, NO_COLOR, NO_COLOR, [null])).toThrow(
      /color/,
    );
  });

  test("names the palette limit in its error", async () => {
    const { glue } = await fresh();
    const palette = new Uint32Array(17);
    expect(() => new glue.WasmTerminal(4, 2, 10, NO_COLOR, NO_COLOR, NO_COLOR, palette)).toThrow(
      /palette/,
    );
  });

  test("refuses text that is not bytes", async () => {
    const { glue } = await fresh();
    const terminal = new glue.WasmTerminal(4, 2, 10, NO_COLOR, NO_COLOR, NO_COLOR, []);
    expect(() => terminal.write("hello")).toThrow(TypeError);
    expect(() => terminal.write(new Float64Array(2))).toThrow(TypeError);
    expect(terminal.cursorX()).toBe(0);
  });

  test("names the key text limit", async () => {
    const { glue } = await fresh();
    const encoder = new glue.WasmKeyEncoder();
    expect(() => encoder.encode(1, 0, 0, 0, false, "a".repeat(4097), 0)).toThrow(/key text/);
  });

  test("refuses key option values outside the option's range", async () => {
    const { glue } = await fresh();
    const encoder = new glue.WasmKeyEncoder();
    expect(() => encoder.setOption(0, 2)).toThrow(/option/);
    expect(() => encoder.setOption(5, 32)).toThrow(/option/);
  });

  test("refuses an offsets array that is not a Uint32Array before writing", async () => {
    const { glue, exports } = await fresh();
    const group = new glue.WasmTerminalGroup(
      1,
      4,
      2,
      10,
      NO_COLOR,
      NO_COLOR,
      NO_COLOR,
      new Uint32Array(0),
    );
    const before = new Uint8Array(exports.memory.buffer, 0, 16).slice();
    expect(() => group.write(new Uint8Array(6).fill(0x61), [0, 6])).toThrow(TypeError);
    expect(new Uint8Array(exports.memory.buffer, 0, 16)).toEqual(before);
    group.free();
  });

  test("a freed group refuses ids", async () => {
    const { glue } = await fresh();
    const group = new glue.WasmTerminalGroup(
      1,
      4,
      2,
      10,
      NO_COLOR,
      NO_COLOR,
      NO_COLOR,
      new Uint32Array(0),
    );
    group.read();
    group.free();
    expect(() => group.ids()).toThrow(/freed/);
  });

  test("refuses a second 10,000,000-row terminal while the first holds its scrollback budget", async () => {
    const { glue } = await fresh();
    const first = new glue.WasmTerminal(80, 24, 10_000_000, NO_COLOR, NO_COLOR, NO_COLOR, []);
    expect(
      () => new glue.WasmTerminal(80, 24, 10_000_000, NO_COLOR, NO_COLOR, NO_COLOR, []),
    ).toThrow(/scrollback budget/);
    first.free();
    const again = new glue.WasmTerminal(80, 24, 10_000_000, NO_COLOR, NO_COLOR, NO_COLOR, []);
    again.free();
  });

  test("refuses scrollback over the module's budget", async () => {
    const { glue } = await fresh();
    expect(
      () => new glue.WasmTerminal(4096, 24, 10_000_000, NO_COLOR, NO_COLOR, NO_COLOR, []),
    ).toThrow(/scrollback budget/);
  });

  test("refuses a group of more terminals than the module allows", async () => {
    const { glue, exports } = await fresh();
    const before = exports.memory.buffer.byteLength;
    expect(
      () =>
        new glue.WasmTerminalGroup(
          16_385,
          1,
          1,
          0,
          NO_COLOR,
          NO_COLOR,
          NO_COLOR,
          new Uint32Array(0),
        ),
    ).toThrow(/group size/);
    expect(exports.memory.buffer.byteLength).toBe(before);
  });

  test("refuses output and new terminals once the module's memory passes its soft limit", async () => {
    const { glue, exports } = await fresh();
    const terminal = new glue.WasmTerminal(4, 2, 10, NO_COLOR, NO_COLOR, NO_COLOR, []);
    const softLimit = 3 * 1024 * MiB;
    exports.memory.grow(
      Math.ceil((softLimit - exports.memory.buffer.byteLength) / (64 * 1024)) + 1,
    );
    expect(() => terminal.write(new Uint8Array([0x61]))).toThrow(/memory budget/);
    expect(() => new glue.WasmTerminal(4, 2, 10, NO_COLOR, NO_COLOR, NO_COLOR, [])).toThrow(
      /memory budget/,
    );
    terminal.free();
  });

  test("refuses a restore above the snapshot limit before copying it", async () => {
    const { glue, exports } = await fresh();
    const terminal = new glue.WasmTerminal(4, 2, 10, NO_COLOR, NO_COLOR, NO_COLOR, []);
    const before = exports.memory.buffer.byteLength;
    expect(() => terminal.restoreSnapshot(new Uint8Array(128 * MiB + 1))).toThrow(/limit/);
    expect(exports.memory.buffer.byteLength).toBe(before);
  });

  test("freeing a dropped surface releases its cells", () => {
    // Finalizers run only under a collector that is exposed to the process, so the check
    // runs in a child process started with --expose-gc.
    const script = `
      const glue = await import(process.argv[1] + "/termsplit_vt_wasm.js");
      const { readFileSync } = await import("node:fs");
      const exports = await glue.default({ module_or_path: readFileSync(process.argv[1] + "/termsplit_vt_wasm_bg.wasm") });
      const none = 0xffffffff;
      const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
      const cycle = () => {
        const terminal = new glue.WasmTerminal(64, 64, 0, none, none, none, new Uint32Array(0));
        const surface = new glue.WasmSurface();
        surface.set(0, terminal.number(), 1, 8, false);
        surface.pack();
        terminal.free();
      };
      for (let i = 0; i < 20; i++) cycle();
      globalThis.gc();
      await tick();
      const before = exports.memory.buffer.byteLength;
      for (let i = 0; i < 200; i++) {
        cycle();
        if (i % 50 === 49) { globalThis.gc(); await tick(); }
      }
      globalThis.gc();
      await tick();
      console.log(exports.memory.buffer.byteLength - before);
    `;
    const output = execFileSync(
      process.execPath,
      ["--expose-gc", "--input-type=module", "-e", script, glueDirectory],
      { encoding: "utf8" },
    );
    expect(Number(output)).toBeLessThan(4 * MiB);
  });

  test("an image takes no more memory than its pixels", async () => {
    const { glue, exports } = await fresh();
    const terminal = new glue.WasmTerminal(80, 24, 0, NO_COLOR, NO_COLOR, NO_COLOR, [], 64 * MiB);
    const send = (text: string) => terminal.write(new TextEncoder().encode(text));
    const before = exports.memory.buffer.byteLength;
    // Both take more room while they arrive: white space in the data, and the parts after a short first one.
    for (let id = 1; id <= 64; id++) {
      send(`\x1b_Ga=t,i=${id},f=24,s=1,v=1;AAAA${" ".repeat(MiB)}\x1b\\`);
    }
    for (let id = 65; id <= 4096; id++) {
      send(`\x1b_Ga=t,i=${id},f=24,s=103,v=10,m=1;AAAA\x1b\\`);
      send(`\x1b_Gm=1;${"A".repeat(4096)}\x1b\\\x1b_Gm=0;${"A".repeat(20)}\x1b\\`);
    }
    expect(terminal.imageInfo(4096)).toBeDefined();
    expect(exports.memory.buffer.byteLength - before).toBeLessThan(16 * MiB);
    terminal.free();
  });

  // One write of repeats fills a terminal of 2^30 scrollback cells, which a module of over 2 GiB can
  // no longer hold under 3 GiB.
  const nearLimit = async () => {
    const { glue, exports } = await fresh();
    const allocate = exports.blood_alloc as (bytes: number, align: number) => number;
    for (let i = 0; i < 2; i++) expect(allocate(1100 * MiB, 16)).not.toBe(0);
    return { glue, exports };
  };
  // Each unit prints 65,535 cells, from nine bytes.
  const repeats = new TextEncoder().encode("x\x1b[65535b".repeat(16_384));

  test("one write cannot take the module past its memory limit", async () => {
    const { glue, exports } = await nearLimit();
    const terminal = new glue.WasmTerminal(4096, 24, 262_144, NO_COLOR, NO_COLOR, NO_COLOR, []);
    let refusal = "";
    try {
      terminal.write(repeats);
    } catch (error) {
      refusal = String(error);
    }
    expect(refusal).toMatch(/memory budget/);
    expect(exports.memory.buffer.byteLength).toBeLessThan(3.5 * 1024 * MiB);
    terminal.free();
  }, 120_000);

  // Unpacking this image takes over 400 MiB, once its last part is there.
  const pixels = deflateSync(new Uint8Array(6324 * 6324 * 4)).toString("base64");
  // One call into the module takes 64 KiB of output below 1 GiB, which holds 32,700 rows and the end of the image,
  // and 4 KiB above it.
  test.each([
    [1024, 32_700, true],
    [1024, 65_500, false],
    [2048, 32_700, false],
  ])("from just below %i MiB, %i rows and an image cannot pass the memory limit", async (start, count, complete) => {
    const { glue, exports } = await fresh();
    const allocate = exports.blood_alloc as (bytes: number, align: number) => number;
    expect(allocate((start - 73) * MiB, 16)).not.toBe(0);
    const none = NO_COLOR;
    const terminal = new glue.WasmTerminal(4096, 24, 262_144, none, none, none, [], 160_000_000);
    const send = (text: string) => terminal.write(new TextEncoder().encode(text));
    send(`\x1b_Ga=t,i=1,f=32,s=6324,v=6324,o=z,m=1;${pixels}\x1b\\`);
    expect(exports.memory.buffer.byteLength).toBeLessThan(start * MiB);
    // Rows that end in a line drawing character take the most memory for the fewest bytes.
    const rows = (lines: number) => "q\n".repeat(lines);
    const output = `\x1b(0\x1b[?7l\x1b[4096C${rows(count)}\x1b_Gm=0;\x1b\\${rows(65_000)}`;
    expect(() => send(output)).toThrow(/memory budget/);
    expect(exports.memory.buffer.byteLength).toBeLessThan(3.25 * 1024 * MiB);
    expect(terminal.imageInfo(1) !== undefined).toBe(complete);
    terminal.free();
  }, 120_000);

  test("a group write cannot take the module past its memory limit", async () => {
    const { glue, exports } = await nearLimit();
    const group = new glue.WasmTerminalGroup(
      1,
      4096,
      24,
      262_144,
      NO_COLOR,
      NO_COLOR,
      NO_COLOR,
      new Uint32Array(0),
    );
    let refusal = "";
    try {
      group.write(repeats, new Uint32Array([0, repeats.length]));
    } catch (error) {
      refusal = String(error);
    }
    expect(refusal).toMatch(/memory budget/);
    expect(exports.memory.buffer.byteLength).toBeLessThan(3.5 * 1024 * MiB);
    group.free();
  }, 120_000);

  test("a resize moves points, and a click gives the keys for the shell", async () => {
    const { glue } = await fresh();
    const terminal = new glue.WasmTerminal(8, 3, 2, NO_COLOR, NO_COLOR, NO_COLOR, []);
    const text = "abcdefg\r\n\x1b]133;A;cl=line\x07> \x1b]133;B\x07xyz";
    terminal.write(new TextEncoder().encode(text));
    expect(new TextDecoder().decode(terminal.promptClick(1, 3))).toBe("\x1b[D\x1b[D");
    expect(terminal.promptClick(0, 3)).toHaveLength(0);
    for (const row of [-1, 0.5, Number.NaN]) expect(() => terminal.promptClick(row, 0)).toThrow();

    const points = Float64Array.of(0, 5, 1, 4);
    terminal.resize(4, 3, points);
    expect([...points]).toEqual([1, 1, 3, 0]);
    terminal.resize(2, 1, points);
    expect(points[0]).toBeLessThan(terminal.firstRow());
    expect(() => terminal.resize(4, 3, [0, 0] as never)).toThrow();
    expect(() => terminal.resize(4, 3, Float64Array.of(1))).toThrow();
    terminal.free();
  });

  test("resize and restore charge the scrollback budget", async () => {
    const { glue } = await fresh();
    const wide = new glue.WasmTerminal(4096, 2, 0, NO_COLOR, NO_COLOR, NO_COLOR, []);
    const snapshot = wide.snapshot();
    wide.free();
    const terminal = new glue.WasmTerminal(80, 24, 10_000_000, NO_COLOR, NO_COLOR, NO_COLOR, []);
    expect(() => terminal.resize(4096, 24)).toThrow(/scrollback budget/);
    expect(terminal.columns()).toBe(80);
    terminal.resize(100, 24);
    expect(terminal.columns()).toBe(100);
    const small = new glue.WasmTerminal(1, 1, 10_000_000, NO_COLOR, NO_COLOR, NO_COLOR, []);
    expect(() => small.restoreSnapshot(snapshot)).toThrow(/scrollback budget/);
    expect(small.columns()).toBe(1);
    small.free();
    const narrow = new glue.WasmTerminal(1, 1, 0, NO_COLOR, NO_COLOR, NO_COLOR, []);
    narrow.restoreSnapshot(snapshot);
    expect(narrow.columns()).toBe(4096);
    narrow.free();
    terminal.free();
  });

  test("a restore refuses a snapshot header that is outside the terminal limits", async () => {
    const { glue } = await fresh();
    const source = new glue.WasmTerminal(4, 1, 0, NO_COLOR, NO_COLOR, NO_COLOR, []);
    source.write(new TextEncoder().encode("abcd"));
    const snapshot = source.snapshot();
    source.free();
    const terminal = new glue.WasmTerminal(10, 3, 0, NO_COLOR, NO_COLOR, NO_COLOR, []);
    for (const [columns, rows] of [
      [4097, 1],
      [5000, 1],
      [4, 2049],
      [4096, 2048],
    ]) {
      expect(() => terminal.restoreSnapshot(withHeaderSize(snapshot, columns, rows))).toThrow(
        /dimensions/,
      );
      expect(terminal.columns()).toBe(10);
      expect(terminal.rows()).toBe(3);
    }
    // The engine accepts numbers that take more bytes than they need, so the check must read them too.
    const wide = withHeaderSize(snapshot, 65_535, 1);
    const padded = new Uint8Array([
      ...wide.subarray(0, 4),
      ...[0x81, 0x80, 0x80, 0x80, 0x80, 0x00],
      ...wide.subarray(5),
    ]);
    expect(() => terminal.restoreSnapshot(padded)).toThrow(/dimensions/);
    expect(terminal.columns()).toBe(10);
    terminal.restoreSnapshot(withHeaderSize(snapshot, 4096, 1));
    expect(terminal.columns()).toBe(4096);
    terminal.free();
  });

  test("a mouse mode counts only while it is in effect", async () => {
    const { glue } = await fresh();
    const terminal = new glue.WasmTerminal(4, 1, 0, NO_COLOR, NO_COLOR, NO_COLOR, []);
    const on = (input: string) => {
      terminal.write(new TextEncoder().encode(`\x1bc${input}`));
      return [9, 1000, 1002, 1003, 1005, 1006, 1015, 1016].filter((n) => terminal.mode(n, false));
    };
    expect(on("\x1b[?1003h\x1b[?1006h")).toEqual([1003, 1006]);
    expect(on("\x1b[?1003h\x1b[?1000l")).toEqual([]);
    expect(on("\x1b[?1003h\x1b[?1000h")).toEqual([1000]);
    expect(on("\x1b[?1003h\x1b[?9h")).toEqual([9]);
    expect(on("\x1b[?1016h\x1b[?1006h")).toEqual([1006]);
    expect(on("\x1b[?1006h\x1b[?1016l")).toEqual([]);
    expect(on("\x1b[?1002h\x1b[?1015h\x1b[?1005h")).toEqual([1002, 1005]);
    terminal.free();
  });

  test("the cells of a surface count against the module's memory limit before they are allocated", async () => {
    const { glue, exports } = await fresh();
    const terminal = new glue.WasmTerminal(1024, 1024, 0, NO_COLOR, NO_COLOR, NO_COLOR, []);
    const surface = new glue.WasmSurface();
    surface.set(0, terminal.number(), 1, 8, false);
    exports.memory.grow(Math.ceil((2.99 * 1024 * MiB - exports.memory.buffer.byteLength) / 65536));
    expect(() => surface.pack()).toThrow(/memory budget/);
    surface.free();
    terminal.free();
  });

  test("groups reuse the slots of freed groups", async () => {
    const { glue, exports } = await fresh();
    const none = new Uint32Array(0);
    const cycle = () =>
      new glue.WasmTerminalGroup(2, 1, 1, 0, NO_COLOR, NO_COLOR, NO_COLOR, none).free();
    for (let i = 0; i < 1000; i++) cycle();
    const before = exports.memory.buffer.byteLength;
    for (let i = 0; i < 50_000; i++) cycle();
    expect(exports.memory.buffer.byteLength - before).toBeLessThan(MiB);
  });

  test("ids of a group stay those of its last read after another call", async () => {
    const { glue } = await fresh();
    const group = new glue.WasmTerminalGroup(
      1,
      4,
      2,
      10,
      NO_COLOR,
      NO_COLOR,
      NO_COLOR,
      new Uint32Array(0),
    );
    group.read();
    const before = group.ids();
    const other = new glue.WasmTerminal(4, 2, 10, NO_COLOR, NO_COLOR, NO_COLOR, []);
    other.write(new Uint8Array(600).fill(0x41));
    expect(group.ids()).toEqual(before);
    other.free();
    group.free();
  });

  test("numbers that are not integers are refused, and integers outside every row answer as nothing", async () => {
    const { glue } = await fresh();
    const terminal = new glue.WasmTerminal(4, 2, 10, NO_COLOR, NO_COLOR, NO_COLOR, []);
    terminal.write(new TextEncoder().encode("x"));
    terminal.update();
    expect(terminal.rowDirty(0)).toBe(true);
    expect(() => terminal.packRow(Number.NaN)).toThrow(RangeError);
    expect(() => terminal.rowRevision(1.5)).toThrow(RangeError);
    expect(() => terminal.rowSemantic(Number.NaN)).toThrow(RangeError);
    expect(() => terminal.grapheme(Number.NaN, 0)).toThrow(RangeError);
    expect(terminal.rowDirty(2 ** 32)).toBe(false);
    expect(terminal.rowDirty(-1)).toBe(false);
    expect(terminal.rowRevision(2 ** 32)).toBe(0);
    expect(terminal.rowWrapped(2 ** 32)).toBe(false);
    expect(terminal.rowSemantic(2 ** 32)).toBe(0);
    expect(terminal.scrollbackRowSemantic(-1)).toBe(0);
    expect(terminal.packRow(2 ** 32)).toBe(0);
    expect(terminal.packScrollbackRow(-1)).toBe(0);
    expect(terminal.grapheme(0, 2 ** 32).length).toBe(0);
    expect(terminal.scrollbackGrapheme(0, -1).length).toBe(0);
    expect(terminal.hyperlinkUri(-1)).toBeUndefined();
    expect(terminal.mode(2 ** 32, false)).toBe(false);
    terminal.free();
  });

  test("a view refuses pictures that do not fit, and calls after it or its terminal was freed", async () => {
    const { glue } = await fresh();
    const terminal = new glue.WasmTerminal(4, 2, 10, NO_COLOR, NO_COLOR, NO_COLOR, []);
    const view = terminal.view();
    expect(view.pack(viewPicture(2)).places.length).toBe(2);
    for (const rows of [0, 3, Number.NaN]) expect(() => view.pack(viewPicture(rows))).toThrow();
    expect(() => view.pack(viewPicture(2).subarray(0, 10))).toThrow(/refused/);
    view.free();
    view.free();
    expect(() => view.pack(viewPicture(2))).toThrow(/freed/);
    const other = terminal.view();
    terminal.free();
    expect(() => other.pack(viewPicture(2))).toThrow(/free/);
    other.free();
  });

  test("a trap restarts the module: old terminals refuse calls and new ones work", async () => {
    const Original = WebAssembly.Instance;
    let trapNext = false;
    class TrappingInstance extends Original {
      constructor(module: WebAssembly.Module, imports: WebAssembly.Imports) {
        super(module, imports);
        const exports: Record<string, unknown> = { ...this.exports };
        const cursor = exports.tsvt_cursor as (...args: unknown[]) => unknown;
        exports.tsvt_cursor = (...args: unknown[]) => {
          if (trapNext) {
            trapNext = false;
            throw new WebAssembly.RuntimeError("unreachable");
          }
          return cursor(...args);
        };
        Object.defineProperty(this, "exports", { value: exports });
      }
    }
    WebAssembly.Instance = TrappingInstance as typeof WebAssembly.Instance;
    try {
      vi.resetModules();
      const glue = await import("./generated/termsplit_vt_wasm");
      await glue.default({ module_or_path: wasmBytes });
      const old = new glue.WasmTerminal(4, 2, 10, NO_COLOR, NO_COLOR, NO_COLOR, []);
      const oldView = old.view();
      trapNext = true;
      expect(() => old.cursorX()).toThrow(WebAssembly.RuntimeError);
      expect(() => old.cursorX()).toThrow(/terminal was lost/);
      const next = new glue.WasmTerminal(10, 3, 10, NO_COLOR, NO_COLOR, NO_COLOR, []);
      next.write(new TextEncoder().encode("ab"));
      expect(next.cursorX()).toBe(2);
      const view = next.view();
      expect(() => oldView.pack(viewPicture(2))).toThrow(/terminal was lost/);
      oldView.free();
      // Both have the same number, each in its instance.
      expect(view.pack(viewPicture(3)).requests).toBeGreaterThan(0);
      view.free();
      old.free();
      next.free();

      const { VtEngine } = await import("./vt-engine");
      const engine = await VtEngine.load(wasmBytes);
      const lost = engine.createTerminal(4, 2);
      lost.write("Z");
      expect(lost.getLine(0)![0].codepoint).toBe(0x5a);
      trapNext = true;
      expect(() => lost.getCursor()).toThrow(WebAssembly.RuntimeError);
      const restarted = engine.createTerminal(4, 2);
      restarted.write("A");
      expect(restarted.getLine(0)![0].codepoint).toBe(0x41);
      restarted.write("\rB");
      expect(restarted.getLine(0)![0].codepoint).toBe(0x42);
      restarted.free();
    } finally {
      WebAssembly.Instance = Original;
    }
  });

  test("a response with an invalid status is refused before loading", async () => {
    vi.resetModules();
    const glue = await import("./generated/termsplit_vt_wasm");
    const missing = new Response("<html>not found</html>", { status: 404 });
    await expect(glue.default({ module_or_path: missing })).rejects.toThrow(/404/);
  });
});
