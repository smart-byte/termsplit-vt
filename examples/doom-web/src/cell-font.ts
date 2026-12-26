import type { RendererOptions } from "@termsplit/terminal/wasm";

/**
 * The font of a cell `cell` device pixels wide, with the options of the renderer that draws it.
 */
export function cellFont(cell: number): {
  fontSize: number;
  cellHeight: number;
  options: RendererOptions;
} {
  // Menlo's advance is 0.602 em. The height makes Doom's pixels as high as on its own screen.
  const fontSize = cell / 0.602;
  const cellHeight = Math.round(cell * 1.2);
  return {
    fontSize,
    cellHeight,
    options: {
      fontSize,
      fontMetrics: {
        unitsPerEm: fontSize,
        // Capital letters are as high as the cell, and what is outside of its terminal is cut off.
        ascent: cellHeight,
        descent: 0,
        lineGap: 0,
      },
      fontFamily: "Menlo, monospace",
      cursorBlink: false,
      devicePixelRatio: 1,
      theme: { background: "#000000" },
    },
  };
}
