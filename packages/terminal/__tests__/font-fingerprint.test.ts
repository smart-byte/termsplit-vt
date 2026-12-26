import { describe, expect, it } from "vitest";
import { fontMetricsMatch } from "../lib/font-fingerprint";

// JetBrains Mono v2.304 @ 15px: advance 600->9, cap 730->10.95, x 550->8.25.
const jetBrains = { unitsPerEm: 1000, advance: 600, capHeight: 730, xHeight: 550 };

describe("fontMetricsMatch", () => {
  it("accepts a font whose measured fingerprint matches the metrics", () => {
    expect(fontMetricsMatch({ advance: 9, capHeight: 10.95, xHeight: 8.25 }, jetBrains, 15)).toBe(
      true,
    );
  });

  it("tolerates small sub-pixel measurement noise", () => {
    expect(fontMetricsMatch({ advance: 9.1, capHeight: 11.0, xHeight: 8.3 }, jetBrains, 15)).toBe(
      true,
    );
  });

  it("rejects a font with a clearly different advance width", () => {
    expect(fontMetricsMatch({ advance: 10, capHeight: 10.95, xHeight: 8.25 }, jetBrains, 15)).toBe(
      false,
    );
  });

  it("rejects a same-width fallback font by cap-height (why 3 points matter)", () => {
    expect(fontMetricsMatch({ advance: 9, capHeight: 9.5, xHeight: 8.25 }, jetBrains, 15)).toBe(
      false,
    );
  });
});
