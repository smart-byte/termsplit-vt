/**
 * Unit tests for WasmKeyEncoder, the WASM-backed key-encode path: the sequences of a legacy
 * terminal, and the options that a program sets, directly and without going through DOM events.
 */

import { beforeEach, describe, expect, test } from "vitest";
import { VtEngine, KeyEncoder } from "./vt-engine";
import { Key, KeyAction, KeyEncoderOption, Mods } from "./types";
import { WasmKeyEncoder } from "./wasm-key-encoder";

describe("WasmKeyEncoder", () => {
  let engine: VtEngine;

  beforeEach(async () => {
    engine = await VtEngine.load();
  });

  const enc = (...options: KeyEncoderOption[]): WasmKeyEncoder =>
    engine.createWasmKeyEncoder(() => options.reduce((bits, option) => bits | (1 << option), 0));
  const press = (encoder: WasmKeyEncoder, key: Key, mods = Mods.NONE, utf8?: string) =>
    encoder.encodeKeyInput({ action: KeyAction.PRESS, key, mods, utf8 });

  describe("special keys with no modifier", () => {
    test.each<[string, Key, string]>([
      ["Enter", Key.ENTER, "\r"],
      ["Tab", Key.TAB, "\t"],
      ["Backspace", Key.BACKSPACE, "\x7f"],
      ["Escape", Key.ESCAPE, "\x1b"],
      ["Home", Key.HOME, "\x1b[H"],
      ["End", Key.END, "\x1b[F"],
      ["Insert", Key.INSERT, "\x1b[2~"],
      ["Delete", Key.DELETE, "\x1b[3~"],
      ["PageUp", Key.PAGE_UP, "\x1b[5~"],
      ["PageDown", Key.PAGE_DOWN, "\x1b[6~"],
      ["F1", Key.F1, "\x1bOP"],
      ["F5", Key.F5, "\x1b[15~"],
      ["F12", Key.F12, "\x1b[24~"],
    ])("%s with no modifier emits its fixed sequence", (_name, key, expected) => {
      expect(press(enc(), key)).toBe(expected);
    });
  });

  describe("control characters via the VtEngine encoder", () => {
    test("Ctrl+A produces 0x01", () => {
      expect(press(enc(), Key.A, Mods.CTRL, "a")).toBe("\x01");
    });

    test("Ctrl+C produces 0x03", () => {
      expect(press(enc(), Key.C, Mods.CTRL, "c")).toBe("\x03");
    });

    test("Ctrl+Z produces 0x1a", () => {
      expect(press(enc(), Key.Z, Mods.CTRL, "z")).toBe("\x1a");
    });
  });

  describe("arrow keys respect application cursor mode (DECCKM, mode 1)", () => {
    test("normal mode emits CSI sequences", () => {
      const e = enc();
      expect(press(e, Key.UP)).toBe("\x1b[A");
      expect(press(e, Key.DOWN)).toBe("\x1b[B");
      expect(press(e, Key.LEFT)).toBe("\x1b[D");
      expect(press(e, Key.RIGHT)).toBe("\x1b[C");
    });

    test("application mode emits SS3 sequences, also for Home and End", () => {
      const e = enc(KeyEncoderOption.CURSOR_KEY_APPLICATION);
      expect(press(e, Key.UP)).toBe("\x1bOA");
      expect(press(e, Key.DOWN)).toBe("\x1bOB");
      expect(press(e, Key.LEFT)).toBe("\x1bOD");
      expect(press(e, Key.RIGHT)).toBe("\x1bOC");
      expect(press(e, Key.HOME)).toBe("\x1bOH");
      expect(press(e, Key.END)).toBe("\x1bOF");
    });
  });

  describe("modifier-aware special keys (Shift)", () => {
    test("Shift+Tab emits CSI Z back-tab", () => {
      expect(press(enc(), Key.TAB, Mods.SHIFT)).toBe("\x1b[Z");
    });

    test.each<[string, Key, string]>([
      ["Home", Key.HOME, "\x1b[1;2H"],
      ["End", Key.END, "\x1b[1;2F"],
      ["PageUp", Key.PAGE_UP, "\x1b[5;2~"],
      ["PageDown", Key.PAGE_DOWN, "\x1b[6;2~"],
      ["Delete", Key.DELETE, "\x1b[3;2~"],
      ["Insert", Key.INSERT, "\x1b[2;2~"],
      ["F1", Key.F1, "\x1b[1;2P"],
    ])("Shift+%s carries the modifier into the CSI sequence", (_name, key, expected) => {
      expect(press(enc(), key, Mods.SHIFT)).toBe(expected);
    });

    test.each<[string, Key, string]>([
      ["Enter", Key.ENTER, "\r"],
      ["Backspace", Key.BACKSPACE, "\x7f"],
      ["Escape", Key.ESCAPE, "\x1b"],
    ])("Shift+%s stays flattened to its bare form", (_name, key, expected) => {
      expect(press(enc(), key, Mods.SHIFT)).toBe(expected);
    });
  });

  describe("options of the program", () => {
    const terminal = (output: string) => {
      const term = engine.createTerminal(20, 4);
      term.write(output);
      return { term, keys: engine.createWasmKeyEncoder(() => term.getKeyOptions()) };
    };

    test.each<[string, string, KeyEncoderOption]>([
      ["DECCKM", "\x1b[?1h", KeyEncoderOption.CURSOR_KEY_APPLICATION],
      ["DECKPAM", "\x1b=", KeyEncoderOption.KEYPAD_KEY_APPLICATION],
      ["mode 1035", "\x1b[?1035h", KeyEncoderOption.IGNORE_KEYPAD_WITH_NUMLOCK],
      ["mode 1036", "\x1b[?1036h", KeyEncoderOption.ALT_ESC_PREFIX],
      ["modifyOtherKeys 2", "\x1b[>4;2m", KeyEncoderOption.MODIFY_OTHER_KEYS_STATE_2],
      ["DECBKM", "\x1b[?67h", KeyEncoderOption.BACKARROW_KEY_MODE],
    ])("%s sets its option and no other", (_name, output, option) => {
      const { term } = terminal("\x1b[?1035l\x1b[?1036l");
      expect(term.getKeyOptions()).toBe(0);
      term.write(output);
      expect(term.getKeyOptions()).toBe(1 << option);
      term.free();
    });

    test("mode 9001 sets its option for a pseudoconsole of Windows only", () => {
      const { term, keys } = terminal("\x1b[?1035l\x1b[?1036l\x1b[?9001h");
      expect(term.getKeyOptions()).toBe(0);
      term.setWindowsPty(true);
      expect(term.getKeyOptions()).toBe(1 << KeyEncoderOption.WIN32_INPUT);
      expect(press(keys, Key.BACKSPACE, Mods.SHIFT)).toBe("\x1b[8;14;8;1;16;1_");
      term.write("\x1b[?9001l");
      expect(term.getKeyOptions()).toBe(0);
      term.free();
    });

    test("the Kitty keyboard flags begin at bit 8", () => {
      const { term } = terminal("\x1b[?1035l\x1b[?1036l\x1b[>31u");
      expect(term.getKeyOptions()).toBe(31 << 8);
      term.free();
    });

    test("each key is encoded as the program wants it at that moment", () => {
      const { term, keys } = terminal("");
      const up = () => press(keys, Key.UP);
      expect(up()).toBe("\x1b[A");
      term.write("\x1b[?1h");
      expect(up()).toBe("\x1bOA");
      term.write("\x1b[?1l");
      expect(up()).toBe("\x1b[A");
      term.free();
    });

    test("Alt+letter is prefixed with ESC only while mode 1036 is set", () => {
      const on = enc(KeyEncoderOption.ALT_ESC_PREFIX);
      expect(press(on, Key.B, Mods.ALT, "b")).toBe("\x1bb");
      expect(press(enc(), Key.B, Mods.ALT, "b")).toBe("b");
    });

    test("Backspace sends BS in backarrow key mode", () => {
      const { term, keys } = terminal("\x1b[?67h");
      expect(press(keys, Key.BACKSPACE)).toBe("\b");
      term.free();
    });

    test("with modifyOtherKeys 2 a program hears of Shift+Enter", () => {
      const { term, keys } = terminal("\x1b[>4;2m");
      expect(press(keys, Key.ENTER, Mods.SHIFT)).toBe("\x1b[27;2;13~");
      expect(press(keys, Key.ENTER)).toBe("\r");
      term.free();
    });

    test("an encoder without a terminal keeps the options that were set", () => {
      const raw = engine.createKeyEncoder();
      raw.setOption(KeyEncoderOption.CURSOR_KEY_APPLICATION, true);
      const e = new WasmKeyEncoder(raw);
      expect(press(e, Key.UP)).toBe("\x1bOA");
    });
  });

  test("constructor accepts a raw KeyEncoder for dependency injection", () => {
    const raw = engine.createKeyEncoder();
    expect(raw).toBeInstanceOf(KeyEncoder);
    const e = new WasmKeyEncoder(raw);
    expect(press(e, Key.ENTER)).toBe("\r");
  });
});
