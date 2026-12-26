import { describe, expect, test } from "vitest";
import { encodeMouseReport, MouseButton, MouseEventKind } from "./mouse";

const noMods = { shift: false, alt: false, ctrl: false };

describe("encodeMouseReport", () => {
  describe("SGR (1006)", () => {
    test("left button press at cell (0,0) -> CSI<0;1;1M", () => {
      const out = encodeMouseReport({
        kind: MouseEventKind.Press,
        button: MouseButton.Left,
        col: 0,
        row: 0,
        mods: noMods,
        sgr: true,
      });
      expect(out).toBe("\x1b[<0;1;1M");
    });

    test("left button release uses lowercase final 'm'", () => {
      const out = encodeMouseReport({
        kind: MouseEventKind.Release,
        button: MouseButton.Left,
        col: 4,
        row: 2,
        mods: noMods,
        sgr: true,
      });
      expect(out).toBe("\x1b[<0;5;3m");
    });

    test("right button press -> button code 2", () => {
      const out = encodeMouseReport({
        kind: MouseEventKind.Press,
        button: MouseButton.Right,
        col: 0,
        row: 0,
        mods: noMods,
        sgr: true,
      });
      expect(out).toBe("\x1b[<2;1;1M");
    });

    test("drag sets the motion bit (32) on top of the button", () => {
      const out = encodeMouseReport({
        kind: MouseEventKind.Drag,
        button: MouseButton.Left,
        col: 9,
        row: 0,
        mods: noMods,
        sgr: true,
      });
      // 0 (left) + 32 (motion) = 32, col 10, row 1
      expect(out).toBe("\x1b[<32;10;1M");
    });

    test("bare move (no button) sets motion bit + button 3 -> 35", () => {
      const out = encodeMouseReport({
        kind: MouseEventKind.Move,
        button: MouseButton.None,
        col: 0,
        row: 0,
        mods: noMods,
        sgr: true,
      });
      // 3 (no button) + 32 (motion) = 35
      expect(out).toBe("\x1b[<35;1;1M");
    });

    test("wheel up -> button 64, wheel down -> button 65 (press final 'M')", () => {
      expect(
        encodeMouseReport({
          kind: MouseEventKind.Wheel,
          button: MouseButton.WheelUp,
          col: 0,
          row: 0,
          mods: noMods,
          sgr: true,
        }),
      ).toBe("\x1b[<64;1;1M");
      expect(
        encodeMouseReport({
          kind: MouseEventKind.Wheel,
          button: MouseButton.WheelDown,
          col: 0,
          row: 0,
          mods: noMods,
          sgr: true,
        }),
      ).toBe("\x1b[<65;1;1M");
    });

    test("modifiers add shift(4)/alt(8)/ctrl(16) to the button byte", () => {
      const out = encodeMouseReport({
        kind: MouseEventKind.Press,
        button: MouseButton.Left,
        col: 0,
        row: 0,
        mods: { shift: true, alt: true, ctrl: true },
        sgr: true,
      });
      // 0 + 4 + 8 + 16 = 28
      expect(out).toBe("\x1b[<28;1;1M");
    });

    test("wheel left -> button 66, wheel right -> button 67", () => {
      expect(
        encodeMouseReport({
          kind: MouseEventKind.Wheel,
          button: MouseButton.WheelLeft,
          col: 0,
          row: 0,
          mods: noMods,
          sgr: true,
        }),
      ).toBe("\x1b[<66;1;1M");
      expect(
        encodeMouseReport({
          kind: MouseEventKind.Wheel,
          button: MouseButton.WheelRight,
          col: 0,
          row: 0,
          mods: noMods,
          sgr: true,
        }),
      ).toBe("\x1b[<67;1;1M");
    });
  });

  describe("SGR-Pixels (1016)", () => {
    test("press reports raw pixel coords with no +1 offset", () => {
      const out = encodeMouseReport({
        kind: MouseEventKind.Press,
        button: MouseButton.Left,
        col: 100,
        row: 50,
        mods: noMods,
        sgr: true,
        pixel: true,
      });
      expect(out).toBe("\x1b[<0;100;50M");
    });

    test("release uses lowercase final 'm'", () => {
      const out = encodeMouseReport({
        kind: MouseEventKind.Release,
        button: MouseButton.Left,
        col: 12,
        row: 8,
        mods: noMods,
        sgr: true,
        pixel: true,
      });
      expect(out).toBe("\x1b[<0;12;8m");
    });

    test("drag sets the motion bit on top of the button", () => {
      const out = encodeMouseReport({
        kind: MouseEventKind.Drag,
        button: MouseButton.Left,
        col: 200,
        row: 120,
        mods: noMods,
        sgr: true,
        pixel: true,
      });
      // 0 (left) + 32 (motion) = 32
      expect(out).toBe("\x1b[<32;200;120M");
    });

    test("pixel coords are never clamped to the 223 legacy limit", () => {
      const out = encodeMouseReport({
        kind: MouseEventKind.Press,
        button: MouseButton.Left,
        col: 1920,
        row: 1080,
        mods: noMods,
        sgr: true,
        pixel: true,
      });
      expect(out).toBe("\x1b[<0;1920;1080M");
    });
  });

  describe("legacy X10", () => {
    test("left press -> CSI M space + (col+33) + (row+33)", () => {
      const out = encodeMouseReport({
        kind: MouseEventKind.Press,
        button: MouseButton.Left,
        col: 0,
        row: 0,
        mods: noMods,
        sgr: false,
      });
      // button byte 0 + 32 = 32 (space), col 1 -> 32+1=33 '!', row 1 -> '!'
      expect(out).toBe("\x1b[M" + String.fromCharCode(32, 33, 33));
    });

    test("release encodes button 3 (0b11) in legacy mode", () => {
      const out = encodeMouseReport({
        kind: MouseEventKind.Release,
        button: MouseButton.Left,
        col: 0,
        row: 0,
        mods: noMods,
        sgr: false,
      });
      // 3 + 32 = 35 '#'
      expect(out).toBe("\x1b[M" + String.fromCharCode(35, 33, 33));
    });

    test("returns null when a coordinate exceeds the 223-cell legacy limit", () => {
      const out = encodeMouseReport({
        kind: MouseEventKind.Press,
        button: MouseButton.Left,
        col: 250,
        row: 0,
        mods: noMods,
        sgr: false,
      });
      expect(out).toBeNull();
    });
  });
});
