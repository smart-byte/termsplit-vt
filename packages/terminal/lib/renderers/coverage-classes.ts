const linear = Float64Array.from({ length: 256 }, (_, i) =>
  i / 255 <= 0.04045 ? i / 255 / 12.92 : ((i / 255 + 0.055) / 1.055) ** 2.4,
);

/** What browsers look at. Colours with the same key are in the same class. */
const rules: ((rgb: number) => number)[] = [
  // Skia, in Chrome and Firefox: the upper two bits of each channel.
  (rgb) => ((rgb >> 18) & 0x30) | ((rgb >> 12) & 0x0c) | ((rgb >> 6) & 0x03),
  // Core Graphics, in Safari: quarters of the linear luminance.
  (rgb) =>
    Math.round(
      4 *
        (0.2126 * linear[(rgb >> 16) & 255] +
          0.7152 * linear[(rgb >> 8) & 255] +
          0.0722 * linear[rgb & 255]),
    ),
];
/** A rule has to hold for every mixture of these and for all colours probed before. */
const levels = [0, 63, 100, 180, 255];
const coloursBeforeRule = 256;
const maxColours = 4096;

/**
 * Finds a grey whose text coverage equals that of a colour. Browsers adjust the coverage to the paint
 * colour, but only in 3 to 5 classes. Telling the class takes a probe that draws and reads back text.
 * Once many colours are in use, this looks for the rule of the browser and stops probing.
 */
export class CoverageClasses {
  /** Result of the probe -> first grey of the class. */
  private readonly classes = new Map<number, number>();
  /** Colour, or its key under `rule` -> grey of its class, or -1. */
  private greys = new Map<number, number>();
  private rule?: (rgb: number) => number;
  /** One more than the index of the rule in `rules`, or 0 while there is none. */
  ruleNumber = 0;
  private searched = false;

  /** The grey, or -1. `probe` returns a number that stands for the coverage of text in a colour. */
  greyOf(rgb: number, probe: (rgb: number) => number): number {
    const key = this.rule ? this.rule(rgb) : rgb;
    let grey = this.greys.get(key);
    if (grey !== undefined) return grey;
    if (!this.classes.size)
      for (let v = 0; v < 256; v += 3) {
        const result = probe(v * 0x010101);
        if (!this.classes.has(result)) this.classes.set(result, v);
      }
    if (!this.searched && this.greys.size >= coloursBeforeRule) {
      this.findRule(probe);
      return this.greyOf(rgb, probe);
    }
    if (this.greys.size >= maxColours) this.greys.clear();
    grey = this.classes.get(probe(rgb)) ?? -1;
    this.greys.set(key, grey);
    return grey;
  }

  private findRule(probe: (rgb: number) => number): void {
    this.searched = true;
    const seen = new Map(this.greys);
    for (const r of levels)
      for (const g of levels)
        for (const b of levels) {
          const rgb = (r << 16) | (g << 8) | b;
          seen.set(rgb, this.classes.get(probe(rgb)) ?? -1);
        }
    for (const rule of rules) {
      const byKey = new Map<number, number>();
      let holds = true;
      for (const [rgb, grey] of seen) {
        const key = rule(rgb);
        if ((byKey.get(key) ?? grey) !== grey) holds = false;
        byKey.set(key, grey);
      }
      if (!holds) continue;
      this.rule = rule;
      this.ruleNumber = rules.indexOf(rule) + 1;
      this.greys = byKey;
      return;
    }
  }
}
