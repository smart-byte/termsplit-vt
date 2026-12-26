/**
 * Tests for WasmStateSource and the VtEngine.wrapStateSource() seam.
 *
 * WasmStateSource lives in engine.ts (co-located with VtTerminal) and is
 * re-exported from here for back-compat. terminal.ts wraps a VT via
 * `engine.wrapStateSource(term)` so it never has to value-import WasmStateSource
 * (which would pull the inlined WASM into the producer bundle).
 */

import { beforeEach, describe, expect, test } from "vitest";
import { VtEngine } from "../vt-engine";
import { Key, KeyAction, KeyEncoderOption, Mods } from "../types";
import { WasmStateSource } from "./wasm-source";

describe("VtEngine.wrapStateSource", () => {
  let engine: VtEngine;

  beforeEach(async () => {
    engine = await VtEngine.load();
  });

  test("wraps a VtTerminal as an IStateSource reporting its dimensions", () => {
    const term = engine.createTerminal(40, 12);
    const source = engine.wrapStateSource(term);

    expect(source).toBeInstanceOf(WasmStateSource);
    expect(source.getDimensions()).toEqual({ cols: 40, rows: 12 });
    term.free();
  });

  test("reads written content back through the wrapped source", () => {
    const term = engine.createTerminal(20, 4);
    const source = engine.wrapStateSource(term);

    term.write("hi");
    term.update();

    const line = source.getLine(0);
    expect(line).not.toBeNull();
    expect(String.fromCodePoint(line![0].codepoint)).toBe("h");
    expect(String.fromCodePoint(line![1].codepoint)).toBe("i");
    term.free();
  });

  test("normalizes i32 WASM flags to public booleans", () => {
    const term = engine.createTerminal(2, 1);
    const source = engine.wrapStateSource(term);

    expect(source.getCursor().visible).toBe(true);
    expect(typeof source.getCursor().visible).toBe("boolean");
    expect(typeof source.isRowDirty(0)).toBe("boolean");
    term.free();
  });

  test("terminal free is idempotent", () => {
    const term = engine.createTerminal(2, 1);
    term.free();
    expect(() => term.free()).not.toThrow();
  });

  test("rejects terminal operations after free", () => {
    const term = engine.createTerminal(2, 1);
    const source = engine.wrapStateSource(term);
    term.free();

    expect(() => term.write("x")).toThrow(/after free/);
    expect(() => term.update()).toThrow(/after free/);
    expect(() => term.getDimensions()).toThrow(/after free/);
    expect(() => source.getLine(0)).toThrow(/after free/);
  });

  test("key encoder disposal is idempotent and terminal", () => {
    const encoder = engine.createKeyEncoder();
    encoder.dispose();

    expect(() => encoder.dispose()).not.toThrow();
    expect(() => encoder.setOption(KeyEncoderOption.CURSOR_KEY_APPLICATION, true)).toThrow(
      /after dispose/,
    );
    expect(() =>
      encoder.encode({ action: KeyAction.PRESS, key: Key.A, mods: Mods.NONE, utf8: "a" }),
    ).toThrow(/after dispose/);
  });
});
