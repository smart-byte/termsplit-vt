/**
 * Terminal cell metrics, ported from Ghostty's `src/font/Metrics.zig`.
 *
 * Ghostty derives the cell box from the font's vertical metrics rather than
 * from the bounding box of a single measured glyph: the cell spans
 * `ascent + descent + line_gap`, the glyph is centered in the cell, and the
 * line gap is split evenly above and below. Reproducing that here is what
 * gives our canvas renderer the same line spacing and baseline as Ghostty.
 */

/**
 * Font vertical metrics in design units (read straight from the font's head/
 * hhea/OS-2 tables). Scale by `fontSize / unitsPerEm` to get CSS pixels. Used
 * to reproduce Ghostty's exact line metrics, which canvas measurement can't
 * provide (no line-gap, fontBoundingBox runs short).
 */
export interface FontUnitMetrics {
  /** Design units per em. */
  unitsPerEm: number;
  /** Baseline to top, design units (positive). */
  ascent: number;
  /** Baseline to bottom, design units (positive magnitude). */
  descent: number;
  /** Extra leading, design units (>= 0). */
  lineGap: number;
}

/** Font vertical/horizontal metrics in CSS pixels (already scaled to font size). */
interface RawFontMetrics {
  /** Distance from baseline to top of the glyphs (positive). */
  ascent: number;
  /** Distance from baseline to bottom of the glyphs (positive magnitude). */
  descent: number;
  /** Extra leading distributed half above / half below the glyph (>= 0). */
  lineGap: number;
  /** Advance width of a monospace cell. */
  advance: number;
}

export interface CellMetrics {
  /** Cell width in CSS pixels. */
  width: number;
  /** Cell height in CSS pixels. */
  height: number;
  /** Distance from the top of the cell to the text baseline. */
  baseline: number;
}

/**
 * Compute the terminal cell box for the given font metrics.
 *
 * Mirrors Ghostty: cell dimensions are rounded to the pixel grid and the glyph
 * is centered vertically so it never bumps either edge of the cell.
 */
export function computeCellMetrics(
  { ascent, descent, lineGap, advance }: RawFontMetrics,
  lineHeight = 1,
): CellMetrics {
  const width = Math.round(advance);

  const faceHeight = ascent + descent + lineGap;
  const baseHeight = Math.round(faceHeight);

  // Baseline measured from the bottom of the cell, then centered when the
  // rounded cell height differs from the exact face height (Ghostty Metrics.zig).
  const faceBaseline = lineGap / 2 + descent;
  const baseBaselineFromBottom = Math.round(faceBaseline - (baseHeight - faceHeight) / 2);
  const baseBaseline = baseHeight - baseBaselineFromBottom;

  // lineHeight scales the cell; the added space is symmetric leading, so shift
  // the baseline down by half of it to keep the glyph vertically centered.
  // Canvas can't read the font's hhea line-gap (which is larger than the
  // fontBoundingBox we measure), so this knob recovers Ghostty-like spacing.
  const height = Math.round(baseHeight * lineHeight);
  const baseline = baseBaseline + Math.round((height - baseHeight) / 2);

  return { width, height, baseline };
}
