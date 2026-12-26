import { describe, expect, it, vi } from "vitest";
import { CoverageClasses } from "../lib/renderers/coverage-classes";

const channels = (rgb: number) => [rgb >> 16, (rgb >> 8) & 255, rgb & 255];
const luminance = (rgb: number) => {
  const [r, g, b] = channels(rgb).map((v) =>
    v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
/** How a browser classes colours. The number stands for the coverage that text of this colour gets. */
const browsers = {
  // Chrome and Firefox: brightness of the colour after each channel lost its lower six bits.
  Skia: (rgb: number) => {
    const [r, g, b] = channels(rgb).map((v) => (v >> 6) * 85);
    return 100 + ((r * 54 + g * 183 + b * 19) >> 14);
  },
  // Safari: quarters of the linear luminance.
  "Core Graphics": (rgb: number) => 200 + Math.round(4 * luminance(rgb)),
  // Any other rule.
  unknown: (rgb: number) => 300 + (channels(rgb)[0] >> 5),
};
let seed = 5;
const color = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 8;
const grey = (v: number) => (v << 16) | (v << 8) | v;

describe("coverage classes of text colours", () => {
  for (const [name, coverage] of Object.entries(browsers))
    it(`answers with a grey of the same coverage: ${name}`, () => {
      const classes = new CoverageClasses();
      const greys = Array.from({ length: 256 }, (_, v) => coverage(grey(v)));
      for (let i = 0; i < 6000; i++) {
        const rgb = color();
        const answer = classes.greyOf(rgb, coverage);
        if (answer < 0) expect(greys.includes(coverage(rgb))).toBe(false);
        else expect(coverage(grey(answer))).toBe(coverage(rgb));
      }
    });

  it("stops drawing probes once it knows the rule of the browser", () => {
    for (const name of ["Skia", "Core Graphics"] as const) {
      const probe = vi.fn(browsers[name]);
      const classes = new CoverageClasses();
      for (let i = 0; i < 20_000; i++) classes.greyOf(color(), probe);
      expect(probe.mock.calls.length).toBeLessThan(700);
    }
  });

  it("probes each of a few colours once and nothing else", () => {
    const probe = vi.fn(browsers.Skia);
    const classes = new CoverageClasses();
    classes.greyOf(0x102030, probe); // the first one also finds the classes of the greys
    const before = probe.mock.calls.length;
    for (let i = 0; i < 1000; i++) classes.greyOf(0x102030 + (i % 16), probe);
    expect(probe.mock.calls.length - before).toBe(15);
  });

  it("keeps a bounded number of colours without a rule", () => {
    const probe = vi.fn(browsers.unknown);
    const classes = new CoverageClasses();
    for (let i = 0; i < 10_000; i++) classes.greyOf(i * 7, probe);
    const calls = probe.mock.calls.length;
    classes.greyOf(9_999 * 7, probe);
    expect(probe.mock.calls.length).toBe(calls);
    classes.greyOf(0, probe);
    expect(probe.mock.calls.length).toBe(calls + 1);
  });
});
