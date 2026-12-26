/**
 * Font identity verification.
 *
 * When we source exact metrics for a font family (from the font's tables, via
 * the bundled-font table or the native backend), the engine that resolved the
 * family there may not be the one the browser renders with — WebKit can fall
 * back to a different installed font. Before trusting external metrics we
 * cross-check a small fingerprint of what the browser ACTUALLY rendered
 * (measured on a canvas) against the same values derived from the metrics.
 */

/** Measured glyph dimensions in CSS pixels, taken from the rendering engine. */
export interface FontFingerprint {
  /** Advance width of a representative glyph. */
  advance: number;
  /** Cap height (e.g. actualBoundingBoxAscent of 'H'). */
  capHeight: number;
  /** x-height (e.g. actualBoundingBoxAscent of 'x'). */
  xHeight: number;
}

/** The same dimensions in font design units, plus the em size to scale by. */
export interface FingerprintMetrics {
  /** Design units per em. */
  unitsPerEm: number;
  /** Advance width of the reference glyph, in design units. */
  advance: number;
  /** Cap height, in design units. */
  capHeight: number;
  /** x-height, in design units. */
  xHeight: number;
}

/**
 * Return true when the measured fingerprint matches the metrics within
 * `tolerance` (relative) on every comparable dimension. A field whose expected
 * value is non-positive is skipped (can't be verified), not failed.
 */
export function fontMetricsMatch(
  measured: FontFingerprint,
  metrics: FingerprintMetrics,
  fontSize: number,
  tolerance = 0.05,
): boolean {
  const scale = fontSize / metrics.unitsPerEm;
  const pairs: Array<[number, number]> = [
    [measured.advance, metrics.advance * scale],
    [measured.capHeight, metrics.capHeight * scale],
    [measured.xHeight, metrics.xHeight * scale],
  ];

  for (const [actual, expected] of pairs) {
    if (expected <= 0) continue;
    if (Math.abs(actual - expected) / expected > tolerance) return false;
  }
  return true;
}
