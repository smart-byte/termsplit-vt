/**
 * BufferCell underline-style / underline-color accessors.
 *
 * Pure-TS: constructs BufferCell directly from a TerminalCell (no WASM), the
 * same way the buffer wraps frame-source cells.
 */

import { describe, expect, test } from "vitest";
import { BufferCell } from "../lib/buffer";
import { CellFlags, type TerminalCell, UL_STYLE_SHIFT, UlStyle } from "../lib/types";

function makeCell(overrides: Partial<TerminalCell> = {}): TerminalCell {
  return {
    codepoint: 0x41,
    fg_r: 10,
    fg_g: 20,
    fg_b: 30,
    bg_r: 0,
    bg_g: 0,
    bg_b: 0,
    flags: 0,
    width: 1,
    hyperlink_id: 0,
    grapheme_len: 0,
    ...overrides,
  };
}

describe("BufferCell underline accessors", () => {
  test("getUnderlineStyle decodes the packed style value from flags bits 8-10", () => {
    for (const style of [
      UlStyle.NONE,
      UlStyle.SINGLE,
      UlStyle.DOUBLE,
      UlStyle.CURLY,
      UlStyle.DOTTED,
      UlStyle.DASHED,
    ]) {
      const flags = style === UlStyle.NONE ? 0 : CellFlags.UNDERLINE | (style << UL_STYLE_SHIFT);
      const cell = new BufferCell(makeCell({ flags }), 0);
      expect(cell.getUnderlineStyle()).toBe(style);
    }
  });

  test("isUnderline still reflects the plain UNDERLINE bit", () => {
    const curly = CellFlags.UNDERLINE | (UlStyle.CURLY << UL_STYLE_SHIFT);
    expect(new BufferCell(makeCell({ flags: curly }), 0).isUnderline()).toBe(1);
    expect(new BufferCell(makeCell({ flags: 0 }), 0).isUnderline()).toBe(0);
  });

  test("isUnderlineColored / getUnderlineColor expose an explicit SGR 58 color", () => {
    const cell = new BufferCell(
      makeCell({
        flags: CellFlags.UNDERLINE | (UlStyle.SINGLE << UL_STYLE_SHIFT),
        ul_r: 0x12,
        ul_g: 0x34,
        ul_b: 0x56,
        ul_colored: true,
      }),
      0,
    );
    expect(cell.isUnderlineColored()).toBe(1);
    expect(cell.getUnderlineColor()).toBe(0x123456);
  });

  test("getUnderlineColor falls back to the fg color when not colored", () => {
    const cell = new BufferCell(makeCell({ flags: CellFlags.UNDERLINE }), 0);
    expect(cell.isUnderlineColored()).toBe(0);
    expect(cell.getUnderlineColor()).toBe(cell.getFgColor());
  });
});
